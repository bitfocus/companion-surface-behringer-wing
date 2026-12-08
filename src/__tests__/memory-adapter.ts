import EventEmitter from 'node:events'
import type { WingAdapter, WingAdapterEvents, WingValue } from '../wing/link.js'
import type { WingInfo } from '../wing/info.js'

export const MEMORY_COMPACT: WingInfo = {
	address: 'memory',
	name: 'Memory',
	modelString: 'wing-compact',
	model: 'compact',
	serial: 'M0001',
	firmware: '3.1.1',
}

/**
 * A console in memory behind the link, for tests. It reports changes as the native stream does: text as NaN, and
 * every write of ours back when `echo` is on.
 */
export class MemoryAdapter extends EventEmitter<WingAdapterEvents> implements WingAdapter {
	readonly values = new Map<string, string>()
	readonly applied: Array<[path: string, value: string]> = []
	readonly listened: string[][] = []
	readonly reportsEveryWrite = true
	info: WingInfo | null = null
	echo = false
	/** Writes are lost on the way, as in a network drop the link has not noticed yet */
	losing = false
	readonly #unconfirmed = new Map<string, WingValue>()

	constructor(initial: Record<string, string> = {}) {
		super()
		for (const [path, value] of Object.entries(initial)) this.values.set(path, value)
	}

	start(): void {}

	stop(): void {
		this.drop()
	}

	async get(path: string): Promise<string | undefined> {
		return this.info ? this.values.get(path) : undefined
	}

	set(path: string, value: WingValue): void {
		if (!this.info || this.losing) {
			this.#unconfirmed.set(path, value)
			return
		}
		this.#unconfirmed.delete(path)
		this.values.set(path, String(value))
		this.applied.push([path, String(value)])
		this.emit('sent', path, String(value))
		if (this.echo) this.#report(path, String(value))
	}

	listen(paths: readonly string[]): void {
		this.listened.push([...paths])
	}

	takeUnconfirmed(): Array<[string, WingValue]> {
		const unconfirmed = [...this.#unconfirmed]
		this.#unconfirmed.clear()
		return unconfirmed
	}

	connect(info: WingInfo = MEMORY_COMPACT): void {
		this.info = info
		this.emit('connected', info)
	}

	drop(): void {
		if (!this.info) return
		this.emit('interrupted')
		this.info = null
		this.emit('lost')
	}

	consoleSet(path: string, value: string): void {
		this.values.set(path, value)
		this.#report(path, value)
	}

	#report(path: string, value: string): void {
		this.emit('value', path, value.trim() === '' ? NaN : Number(value))
	}
}
