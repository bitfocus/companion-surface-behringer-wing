import EventEmitter from 'node:events'
import { vi } from 'vitest'
import {
	GET_TIMEOUT_MS,
	LOST_AFTER_MS,
	WingLink,
	type WingAdapter,
	type WingAdapterEvents,
	type WingValue,
} from '../wing/link.js'
import type { WingInfo } from '../wing/info.js'
import { WingConsole } from '../console.js'
import type { ConnectionConfig } from '../config.js'
import type { ChangeSource, Report, SimulatedWing } from './simulated-wing.js'

export type EventSemantics = 'native' | 'subscription'

export interface SimulatedAdapterOptions {
	semantics?: EventSemantics
	address?: string
}

const LATENCY_MS = 1
const IDENTIFY_INTERVAL_MS = 1000
const RESOLVE_RETRY_MS = 5000
// Real Compact, FW 3.1.1: the native stream repeats a written `val` while the console rebuilds the control
const ECHO_DELAYS_MS = [10]
const VAL_ECHO_DELAYS_MS = [10, 31, 44]

/**
 * Carries the link's reads, writes and listens to a simulated WING over fake timers, with the OSC client's timing:
 * `/?` every second, a Get unanswered after a second, the console lost after 10 s of silence.
 */
export class SimulatedAdapter extends EventEmitter<WingAdapterEvents> implements WingAdapter {
	info: WingInfo | null = null
	readonly #semantics: EventSemantics
	readonly #address: string
	#wing: SimulatedWing
	#started = false
	#stopReports: (() => void) | undefined
	#identifyTimer: NodeJS.Timeout | undefined
	#retryTimer: NodeJS.Timeout | undefined
	readonly #timers = new Set<NodeJS.Timeout>()
	readonly #pendingGets = new Set<() => void>()
	#lastHeard = 0
	#silenceNoticed = false
	readonly #sentDuringSilence = new Map<string, WingValue>()
	readonly #unconfirmed = new Map<string, WingValue>()
	#watched: ReadonlySet<string> | null = null
	/** Native ids, per `val` path: the generation of the `val` they were resolved for */
	readonly #resolved = new Map<string, number>()

	constructor(wing: SimulatedWing, options: SimulatedAdapterOptions = {}) {
		super()
		this.#wing = wing
		this.#semantics = options.semantics ?? 'native'
		this.#address = options.address ?? '127.0.0.1'
	}

	get wing(): SimulatedWing {
		return this.#wing
	}

	/** Another console answers at the same address. */
	set wing(wing: SimulatedWing) {
		this.#wing = wing
		this.#resolved.clear()
		if (this.#started) this.#followReports()
	}

	get reportsEveryWrite(): boolean {
		return this.#semantics === 'native' && this.#watched !== null
	}

	get isListening(): boolean {
		return this.#watched !== null
	}

	start(): void {
		if (this.#started) return
		this.#started = true
		this.#followReports()
		this.#later(() => this.#identify(), LATENCY_MS)
		this.#identifyTimer = setInterval(() => this.#identify(), IDENTIFY_INTERVAL_MS)
	}

	stop(): void {
		this.listen([])
		this.#started = false
		this.#stopReports?.()
		this.#stopReports = undefined
		clearInterval(this.#identifyTimer)
		this.#identifyTimer = undefined
		for (const timer of this.#timers) clearTimeout(timer)
		this.#timers.clear()
		this.#failPendingGets()
		this.#sentDuringSilence.clear()
		this.#unconfirmed.clear()
		if (this.info) {
			this.info = null
			this.emit('lost')
		}
	}

	async get(path: string): Promise<string | undefined> {
		return this.#ask(() => this.#wing.get(path))
	}

	async children(path: string): Promise<string[] | undefined> {
		return this.#ask(() => this.#wing.children(path))
	}

	async #ask<T>(question: () => T | undefined): Promise<T | undefined> {
		if (!this.#started) return undefined
		return new Promise((resolve) => {
			const answer = (value: T | undefined) => {
				this.#pendingGets.delete(fail)
				resolve(value)
			}
			const fail = () => answer(undefined)
			this.#pendingGets.add(fail)
			if (this.#wing.silent) {
				this.#later(fail, GET_TIMEOUT_MS)
				return
			}
			this.#later(() => {
				const value = this.#wing.silent ? undefined : question()
				if (value === undefined) this.#later(fail, GET_TIMEOUT_MS - LATENCY_MS)
				else answer(value)
			}, LATENCY_MS)
		})
	}

	set(path: string, value: WingValue): void {
		if (!this.#started) return
		this.#unconfirmed.delete(path)
		this.#sentDuringSilence.delete(path)
		if (!this.info) this.#unconfirmed.set(path, value)
		else if (this.#wing.silent) this.#sentDuringSilence.set(path, value)
		this.emit('sent', path, String(value))
		if (!this.#wing.silent) this.#wing.set(path, value)
	}

	listen(paths: readonly string[]): void {
		if (paths.length === 0) {
			this.#watched = null
			this.#resolved.clear()
			clearInterval(this.#retryTimer)
			this.#retryTimer = undefined
			return
		}
		this.#watched = new Set(paths)
		this.#resolved.clear()
		this.#resolve()
		this.#retryTimer ??= setInterval(() => this.#resolve(), RESOLVE_RETRY_MS)
	}

	takeUnconfirmed(): Array<[string, WingValue]> {
		const unconfirmed = [...this.#unconfirmed]
		this.#unconfirmed.clear()
		return unconfirmed
	}

	#identify(): void {
		const now = Date.now()
		if (this.#wing.silent) {
			if (this.info && now - this.#lastHeard > LOST_AFTER_MS) this.#lose()
			else if (this.info) this.#silenceNoticed = true
			return
		}
		this.#lastHeard = now
		const answering = this.#wing.identify(this.#address)
		if (this.info && (answering.serial !== this.info.serial || answering.modelString !== this.info.modelString)) {
			this.info = null
			this.#unconfirmed.clear()
			this.#failPendingGets()
			this.emit('lost')
		}
		if (!this.info) {
			this.#silenceNoticed = false
			this.#sentDuringSilence.clear()
			this.info = answering
			this.emit('connected', answering)
			return
		}
		if (this.#silenceNoticed) {
			this.#silenceNoticed = false
			this.emit('interrupted')
			const lost = [...this.#sentDuringSilence]
			this.#sentDuringSilence.clear()
			for (const [path, value] of lost) this.set(path, value)
		} else {
			// Shorter than the time between two `/?`: what was lost stays lost, as with the OSC client
			this.#sentDuringSilence.clear()
		}
	}

	#lose(): void {
		for (const [path, value] of this.#sentDuringSilence) this.#unconfirmed.set(path, value)
		this.#sentDuringSilence.clear()
		this.#silenceNoticed = false
		this.emit('interrupted')
		this.info = null
		this.#failPendingGets()
		this.emit('lost')
	}

	/** A `val` exists only while its control is in a MIDI mode, so it may resolve only on a later try. */
	#resolve(): void {
		for (const path of this.#watched ?? []) {
			if (!path.endsWith('/val') || this.#isResolved(path)) continue
			if (this.#wing.isMidiMode(path.replace(/\/val$/, ''))) this.#resolved.set(path, this.#wing.valGeneration(path))
		}
	}

	#isResolved(path: string): boolean {
		return this.#resolved.get(path) === this.#wing.valGeneration(path)
	}

	#followReports(): void {
		this.#stopReports?.()
		this.#stopReports = this.#wing.onReport((report) => this.#onReport(report))
	}

	#onReport({ path, value, source }: Report): void {
		if (this.#semantics === 'subscription') {
			if (path.startsWith('/$ctl/')) this.#later(() => this.#deliver(path, value, source), LATENCY_MS)
			return
		}
		// Sent before a mode change that follows at once, so it still arrives
		if (source === 'console' && path.endsWith('/val') && !this.#isResolved(path)) return
		const delays = source === 'console' ? [0] : path.endsWith('/val') ? VAL_ECHO_DELAYS_MS : ECHO_DELAYS_MS
		for (const ms of delays) this.#later(() => this.#deliver(path, value, source), ms)
	}

	#deliver(path: string, value: string, source: ChangeSource): void {
		if (!this.info || this.#watched === null) return
		const number = value.trim() === '' ? NaN : Number(value)
		if (this.#semantics === 'subscription') {
			this.emit('value', path, number, Number.isNaN(number) ? value : undefined)
			return
		}
		if (!this.#watched.has(path)) return
		if (source === 'remote' && path.endsWith('/val') && !this.#isResolved(path)) return
		this.emit('value', path, number)
	}

	#later(fn: () => void, ms: number): void {
		const timer = setTimeout(() => {
			this.#timers.delete(timer)
			fn()
		}, ms)
		this.#timers.add(timer)
	}

	#failPendingGets(): void {
		for (const fail of [...this.#pendingGets]) fail()
	}
}

export function useSimulatedTime(): void {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
}

export async function elapse(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms)
}

/** Runs time until `promise` settles, as something that itself waits on timers needs. */
export async function during<T>(promise: Promise<T>, maxMs = 60000): Promise<T> {
	let done = false
	const settled = promise.finally(() => (done = true))
	for (let ms = 0; !done && ms < maxMs; ms += 10) await vi.advanceTimersByTimeAsync(10)
	return settled
}

export function simulatedConsole(
	wing: SimulatedWing,
	config: ConnectionConfig,
	options: SimulatedAdapterOptions = {},
): { console_: WingConsole; adapter: SimulatedAdapter } {
	const adapter = new SimulatedAdapter(wing, options)
	return { console_: new WingConsole(config, new WingLink(adapter)), adapter }
}
