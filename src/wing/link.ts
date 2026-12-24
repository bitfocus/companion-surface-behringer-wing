import EventEmitter from 'node:events'
import type { WingInfo } from './info.js'
import { sameValue } from './column.js'
import { defaultSetTimer, type SetTimer } from '../navigator/pages.js'
import { BUTTON_LIT_VALUE, BUTTON_UNLIT_VALUE } from '../events/decoder.js'
import { LOST_AFTER_MS } from './osc-client.js'

export { GET_TIMEOUT_MS, LOST_AFTER_MS } from './osc-client.js'

export type WingValue = string | number

/**
 * `in-flight`: a write of ours may still be on its way, so the value says nothing yet. `lost`: the console shows an
 * earlier write of ours; `resendLatest` sends the latest again.
 */
export type Whose = 'ours' | 'in-flight' | 'lost' | 'not-ours' | 'unreachable'

export interface Reading {
	/** As ascii; undefined only when unreachable */
	value: string | undefined
	whose: Whose
}

export interface WingAdapterEvents {
	connected: [info: WingInfo]
	lost: []
	/** Writes or reports, a release too, may have been lost */
	interrupted: []
	sent: [path: string, value: string]
	/** Text the adapter does not have as `text` is NaN, or a number if it reads as one */
	value: [path: string, value: number, text?: string]
}

/** How the link reaches one console: the native TCP events or the OSC Subscription, or a console in memory. */
export interface WingAdapter extends EventEmitter<WingAdapterEvents> {
	readonly info: WingInfo | null
	/** Every write of ours comes back as a report, repeats included */
	readonly reportsEveryWrite: boolean
	start(): void
	stop(): void
	/** Resolves undefined when unanswered */
	get(path: string): Promise<string | undefined>
	/** The names of a node's children; resolves undefined when unanswered */
	children(path: string): Promise<string[] | undefined>
	set(path: string, value: WingValue): void
	/** Nothing to listen to frees the console's events, such as the single OSC Subscription. */
	listen(paths: readonly string[]): void
	/** The writes that may not have reached the console before it was lost, each path's latest. Clears them. */
	takeUnconfirmed(): Array<[path: string, value: WingValue]>
}

export interface WingLinkEvents {
	/** The writes left over from a drop wait for `resendUnconfirmed` or `dropUnconfirmed` */
	reachable: [info: WingInfo]
	unreachable: []
	/** A network drop, short or long: changes, a release too, may have been missed */
	'may-have-missed': []
	/** Made at the console, never ours. Text as a string. */
	change: [path: string, value: WingValue]
}

export interface WingLinkOptions {
	now?: () => number
	setTimer?: SetTimer
}

const OWN_VALUES_KEPT = 4
/** A label that changes every second, such as a clock, changes often before a drop is noticed. */
const OWN_VALUES_KEPT_MS = LOST_AFTER_MS + 5000
/** Long enough for a late report of our own write to be known as ours. */
const IN_FLIGHT_MS = 3000
/** Short, because a real input with the same value may follow soon after our write. */
const ECHO_WINDOW_MS = 250
/**
 * We never write a held button's `val`, so while it is held a report of our unlit value is the release, unless it is
 * the echo of a write sent just before the press (real Compact: within 50 ms).
 */
const HELD_ECHO_WINDOW_MS = 100
const READ_AGAIN_MS = 100

/**
 * Only a control's settings: the console also changes a button's `val` and the layer by itself, so an earlier value
 * of ours there is not a lost write.
 */
const SETTING_PATH = /^\/\$ctl\/user\/.+\/(mode|name|col|led)$/
const TEXT_PATH = /\/(mode|name)$/
const BUTTON_VAL_PATH = /\/(bu|bd)\/val$/

/**
 * The one connection to a console: every read, write and console change goes through it, and only it knows which of
 * them are ours. See docs/adr/0001-one-wing-link.md.
 */
export class WingLink extends EventEmitter<WingLinkEvents> {
	readonly #adapter: WingAdapter
	readonly #now: () => number
	readonly #setTimer: SetTimer
	#reachable = false
	#console: WingInfo | null = null
	readonly #unconfirmed = new Map<string, WingValue>()
	#watched: readonly string[] = []
	#cancelRelisten: (() => void) | undefined
	/** Per path, as ascii: the value last read back and the values written since, oldest first */
	readonly #ownValues = new Map<string, Array<{ value: string; at: number }>>()
	/** Per path: ascii value -> when it was written */
	readonly #writtenAt = new Map<string, Map<string, number>>()
	/** Per path: ascii value -> when it left for the console */
	readonly #sentAt = new Map<string, Map<string, number>>()
	#reportsOwnWrites = false
	readonly #held = new Set<string>()
	/** Paths whose latest write was not read back since the console was last lost */
	readonly #unreadSinceDrop = new Set<string>()

	constructor(adapter: WingAdapter, options: WingLinkOptions = {}) {
		super()
		this.#adapter = adapter
		this.#now = options.now ?? Date.now
		this.#setTimer = options.setTimer ?? defaultSetTimer
		adapter.on('connected', (info) => this.#onConnected(info))
		adapter.on('lost', () => this.#onLost())
		adapter.on('interrupted', () => this.emit('may-have-missed'))
		adapter.on('sent', (path, value) => this.#noteSent(path, value))
		adapter.on('value', (path, value, text) => this.#onReport(path, value, text))
	}

	get info(): WingInfo | null {
		return this.#adapter.info
	}

	get isReachable(): boolean {
		return this.#reachable
	}

	start(): void {
		this.#adapter.start()
	}

	stop(): void {
		this.#cancelRelisten?.()
		this.#cancelRelisten = undefined
		this.#adapter.stop()
		this.#sentAt.clear()
		this.#unconfirmed.clear()
		this.#reportsOwnWrites = false
		this.#held.clear()
	}

	async read(path: string): Promise<Reading> {
		const value = await this.#adapter.get(path)
		if (value === undefined) return { value, whose: 'unreachable' }
		const whose = this.#whose(path, value)
		if (whose !== 'in-flight') return this.#readBack(path, { value, whose })
		await new Promise<void>((resolve) => this.#setTimer(resolve, READ_AGAIN_MS))
		const again = await this.#adapter.get(path)
		if (again === undefined) return { value: again, whose: 'unreachable' }
		if (again !== value) {
			return this.#readBack(path, { value: again, whose: this.#isLatest(path, again) ? 'ours' : 'in-flight' })
		}
		return this.#readBack(path, { value, whose: this.#whose(path, value, false) })
	}

	/** The names of a node's children, which for a control depend on its mode; undefined when unanswered */
	async children(path: string): Promise<string[] | undefined> {
		return this.#adapter.children(path)
	}

	resendLatest(path: string): void {
		const latest = this.#ownValues.get(path)?.at(-1)
		if (latest !== undefined) this.write(path, latest.value)
	}

	/** What `resendUnconfirmed` would write, as ascii */
	unconfirmed(path: string): string | undefined {
		const value = this.#unconfirmed.get(path)
		return value === undefined ? undefined : String(value)
	}

	resendUnconfirmed(): void {
		const unconfirmed = [...this.#unconfirmed]
		this.#unconfirmed.clear()
		this.write(unconfirmed)
	}

	dropUnconfirmed(): void {
		this.#unconfirmed.clear()
	}

	/** Within the last 3 s; `value` as ascii */
	wroteRecently(path: string, value: string): boolean {
		const at = this.#writtenAt.get(path)?.get(value)
		return at !== undefined && this.#now() - at <= IN_FLIGHT_MS
	}

	write(path: string, value: WingValue): void
	write(batch: ReadonlyArray<readonly [path: string, value: WingValue]>): void
	write(pathOrBatch: string | ReadonlyArray<readonly [string, WingValue]>, value?: WingValue): void {
		const batch = typeof pathOrBatch === 'string' ? [[pathOrBatch, value!] as const] : pathOrBatch
		for (const [path, v] of batch) {
			this.#unconfirmed.delete(path)
			this.#adapter.set(path, v)
			this.#noteWritten(path, String(v))
			if (path.endsWith('/mode')) this.#relisten()
		}
	}

	/** Nothing to watch stops listening. */
	watch(paths: readonly string[]): void {
		this.#watched = [...paths]
		if (paths.length === 0) {
			this.#cancelRelisten?.()
			this.#cancelRelisten = undefined
		}
		this.#adapter.listen(this.#watched)
	}

	#onConnected(info: WingInfo): void {
		const previous = this.#console
		this.#console = info
		const pending = this.#adapter.takeUnconfirmed()
		const sameConsole = previous?.serial === info.serial && previous.modelString === info.modelString
		if (!sameConsole) this.#unconfirmed.clear()
		else {
			for (const [path, value] of pending) {
				this.#unconfirmed.delete(path)
				this.#unconfirmed.set(path, value)
			}
		}
		this.#held.clear()
		this.#reachable = true
		this.emit('reachable', info)
	}

	#onLost(): void {
		this.#held.clear()
		for (const path of this.#ownValues.keys()) this.#unreadSinceDrop.add(path)
		if (!this.#reachable) return
		this.#reachable = false
		this.emit('unreachable')
	}

	#readBack(path: string, reading: Reading): Reading {
		if (reading.whose === 'ours') {
			this.#ownValues.set(path, this.#ownValues.get(path)!.slice(-1))
			this.#unreadSinceDrop.delete(path)
		}
		return reading
	}

	#whose(path: string, value: string, inFlight = true): Whose {
		if (this.#isLatest(path, value)) return 'ours'
		if (!SETTING_PATH.test(path)) return 'not-ours'
		if (inFlight && this.wroteRecently(path, value)) return 'in-flight'
		if (!this.#isEarlierOwn(path, value)) return 'not-ours'
		// A lost mode takes ch, cc and val with it, which only a take-back writes again
		if (path.endsWith('/mode')) return 'not-ours'
		// The LED has two values, both ours once it blinked, so only a drop shows that an earlier one is a lost write
		if (path.endsWith('/led') && !this.#unreadSinceDrop.has(path)) return 'not-ours'
		return 'lost'
	}

	#isLatest(path: string, value: string): boolean {
		const latest = this.#ownValues.get(path)?.at(-1)
		return latest !== undefined && sameAs(path, value, latest.value)
	}

	#isEarlierOwn(path: string, value: string): boolean {
		return (this.#ownValues.get(path) ?? []).slice(0, -1).some((own) => sameAs(path, value, own.value))
	}

	#noteWritten(path: string, value: string): void {
		const now = this.#now()
		const written = this.#writtenAt.get(path) ?? new Map<string, number>()
		for (const [v, at] of written) if (now - at > IN_FLIGHT_MS) written.delete(v)
		written.set(value, now)
		this.#writtenAt.set(path, written)
		const own = this.#ownValues.get(path) ?? []
		own.push({ value, at: now })
		// The console may show a value until its successor arrives, so the successor's age counts
		const kept = own.filter((_, i) => i >= own.length - OWN_VALUES_KEPT || now - own[i + 1].at <= OWN_VALUES_KEPT_MS)
		this.#ownValues.set(path, kept)
	}

	#noteSent(path: string, value: string): void {
		const now = this.#now()
		const sent = this.#sentAt.get(path) ?? new Map<string, number>()
		for (const [v, at] of sent) if (now - at > ECHO_WINDOW_MS) sent.delete(v)
		sent.set(value, now)
		this.#sentAt.set(path, sent)
	}

	#sentWithin(path: string, value: string, ms: number): boolean {
		const at = this.#sentAt.get(path)?.get(value)
		return at !== undefined && this.#now() - at <= ms
	}

	/**
	 * Counts each write once, so the next report of the same value is an input again. Only once the console has
	 * reported a text write of ours back: a console that does not, reports only inputs, even one that follows our
	 * write at once.
	 */
	#isEchoOfOwnWrite(path: string, value: string): boolean {
		const sent = this.#sentAt.get(path)
		const at = sent?.get(value)
		if (at === undefined) return false
		sent!.delete(value)
		if (this.#now() - at > ECHO_WINDOW_MS) return false
		return this.#reportsOwnWrites
	}

	#onReport(path: string, value: number, text?: string): void {
		if (text !== undefined) {
			this.#onChange(path, text)
			return
		}
		if (!Number.isNaN(value) && !TEXT_PATH.test(path)) {
			this.#onChange(path, value)
			return
		}
		this.#adapter
			.get(path)
			.then((filled) => {
				if (filled !== undefined) this.#onChange(path, filled)
			})
			.catch(() => undefined)
	}

	#onChange(path: string, value: WingValue): void {
		const ascii = String(value)
		// Text, such as a mode or a name: unlike an input's `val`, never the console's own change at the same moment
		if (typeof value === 'string' && this.#sentWithin(path, ascii, ECHO_WINDOW_MS)) this.#reportsOwnWrites = true
		if (this.#isOwnReport(path, value)) return
		if (BUTTON_VAL_PATH.test(path)) {
			const number = Number(value)
			if (number === BUTTON_UNLIT_VALUE) this.#held.delete(path)
			else if (number > 0 && number !== BUTTON_LIT_VALUE) this.#held.add(path)
		}
		if (path.endsWith('/mode')) this.#relisten()
		this.emit('change', path, value)
	}

	#isOwnReport(path: string, value: WingValue): boolean {
		const ascii = String(value)
		const held = Number(value) === BUTTON_UNLIT_VALUE && this.#held.has(path)
		const window = held ? HELD_ECHO_WINDOW_MS : undefined
		// The native stream reports every write of ours, and repeats the `val` while the console rebuilds the control
		// (real Compact, FW 3.1.1: +10, +31, +44 ms)
		if (this.#adapter.reportsEveryWrite) return this.#sentWithin(path, ascii, window ?? ECHO_WINDOW_MS)
		return (window === undefined || this.#sentWithin(path, ascii, window)) && this.#isEchoOfOwnWrite(path, ascii)
	}

	/** A mode change recreates a control's `val`: native ids are resolved again. */
	#relisten(): void {
		if (this.#cancelRelisten || this.#watched.length === 0) return
		this.#cancelRelisten = this.#setTimer(() => {
			this.#cancelRelisten = undefined
			if (this.#watched.length > 0) this.#adapter.listen(this.#watched)
		}, 0)
	}
}

function sameAs(path: string, actual: string, expected: string): boolean {
	const setting = path.endsWith('/col') ? 'col' : path.endsWith('/led') ? 'led' : undefined
	return setting ? sameValue(setting, actual, expected) : actual === expected
}
