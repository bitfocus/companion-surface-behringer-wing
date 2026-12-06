import EventEmitter from 'node:events'
import osc from 'osc'
import { createModuleLogger, type ModuleLogger } from '@companion-surface/base'
import { parseInfoReply, WING_OSC_PORT, type WingInfo } from './info.js'

/**
 * `/?` is both the keep-alive and how we notice the console (WRP p.14). Often, so an unanswered one shows a short
 * network drop, whose Sets may be lost.
 */
const IDENTIFY_INTERVAL_MS = 1000
/** The console drops idle clients after 10 s. */
const LOST_AFTER_MS = 10000
const GET_TIMEOUT_MS = 1000
/** Bursts with a pause between them, so a full redraw cannot flood the console. */
const SEND_BURST_SIZE = 20
const SEND_BURST_INTERVAL_MS = 5
/** Long enough for a late report of our own Set to be known as ours. */
const RECENT_SET_WINDOW_MS = 3000

export interface WingOscClientEvents {
	/** The console answered `/?` for the first time, or again after it was lost, or a different console answered */
	connected: [info: WingInfo]
	lost: []
	/** A `/?` went unanswered: Sets sent from shortly before may be lost. Once until the console answers again. */
	interrupted: []
	/** Any message other than the `/?` reply */
	message: [address: string, args: osc.MetaArgument[]]
}

export interface WingOscClientOptions {
	host: string
	port?: number
}

interface PendingGet {
	resolve: (value: string | undefined) => void
	timer: NodeJS.Timeout
}

/** Never subscribes: that is the job of the OSC subscription event source. */
export class WingOscClient extends EventEmitter<WingOscClientEvents> {
	readonly host: string
	readonly port: number
	readonly #logger: ModuleLogger

	#udp: osc.UDPPort | null = null
	#ready = false
	#info: WingInfo | null = null
	#lastReceived = 0
	#identifyPendingSince: number | undefined
	#interrupted = false
	#identifyTimer: NodeJS.Timeout | undefined

	#queue: osc.OscMessage[] = []
	#flushTimer: NodeJS.Timeout | undefined
	readonly #pendingGets = new Map<string, PendingGet[]>()
	/** Per path: ascii value -> when it was set */
	readonly #recentSets = new Map<string, Map<string, number>>()

	constructor(options: WingOscClientOptions) {
		super()
		this.host = options.host
		this.port = options.port ?? WING_OSC_PORT
		this.#logger = createModuleLogger(`Osc/${this.host}:${this.port}`)
	}

	get info(): WingInfo | null {
		return this.#info
	}

	get isConnected(): boolean {
		return this.#info !== null
	}

	start(): void {
		if (this.#udp) return

		const udp = new osc.UDPPort({
			localAddress: '0.0.0.0',
			localPort: 0,
			remoteAddress: this.host,
			remotePort: this.port,
			metadata: true,
		})
		this.#udp = udp

		udp.on('ready', () => {
			this.#ready = true
			this.#identify()
		})
		udp.on('error', (err) => this.#logger.warn(`OSC error: ${err?.message ?? err}`))
		udp.on('message', (msg, _timeTag, sender) => {
			if (sender && sender.port !== this.port) return
			this.#handle(msg)
		})
		udp.open()

		this.#identifyTimer = setInterval(() => {
			this.#identify()
			this.#checkLost()
		}, IDENTIFY_INTERVAL_MS)
	}

	stop(): void {
		clearInterval(this.#identifyTimer)
		clearTimeout(this.#flushTimer)
		this.#identifyTimer = undefined
		this.#flushTimer = undefined
		this.#queue = []
		this.#failPendingGets()

		if (this.#udp) {
			try {
				this.#udp.close()
			} catch {
				// Already closed
			}
			this.#udp.removeAllListeners()
			this.#udp = null
		}
		this.#ready = false
		this.#identifyPendingSince = undefined
		this.#interrupted = false

		if (this.#info) {
			this.#info = null
			this.emit('lost')
		}
	}

	/**
	 * Strings go as `,s`, which the console also accepts for numeric parameters as their
	 * ascii form (probe item 4). Messages are sent in order.
	 */
	set(path: string, value: string | number): void {
		const arg: osc.MetaArgument =
			typeof value === 'string'
				? { type: 's', value }
				: Number.isInteger(value)
					? { type: 'i', value }
					: { type: 'f', value }
		this.#enqueue({ address: path, args: [arg] })
		const now = Date.now()
		const recent = this.#recentSets.get(path) ?? new Map<string, number>()
		for (const [v, at] of recent) if (now - at > RECENT_SET_WINDOW_MS) recent.delete(v)
		recent.set(String(value), now)
		this.#recentSets.set(path, recent)
	}

	/**
	 * `value` is ascii. The console reports changes on the
	 * same socket and address as Get replies, so a value read may be our own earlier Set, reported late.
	 */
	setRecently(path: string, value: string): boolean {
		const at = this.#recentSets.get(path)?.get(value)
		return at !== undefined && Date.now() - at <= RECENT_SET_WINDOW_MS
	}

	/** Bypasses the queue. */
	sendRaw(path: string): void {
		if (!this.#udp || !this.#ready) return
		try {
			this.#udp.send({ address: path, args: [] })
		} catch (e) {
			this.#logger.debug(`Failed to send ${path}: ${e}`)
		}
	}

	/**
	 * Resolves the ascii value, or `undefined` if the console does not answer in time (for example because the path
	 * does not exist).
	 */
	async get(path: string): Promise<string | undefined> {
		if (!this.#udp || !this.#ready) return undefined
		return new Promise((resolve) => {
			const entry: PendingGet = {
				resolve,
				timer: setTimeout(() => {
					const list = this.#pendingGets.get(path)
					const i = list?.indexOf(entry) ?? -1
					if (list && i >= 0) list.splice(i, 1)
					if (list?.length === 0) this.#pendingGets.delete(path)
					resolve(undefined)
				}, GET_TIMEOUT_MS),
			}
			const list = this.#pendingGets.get(path) ?? []
			list.push(entry)
			this.#pendingGets.set(path, list)
			this.#enqueue({ address: path, args: [] })
		})
	}

	#enqueue(msg: osc.OscMessage): void {
		if (!this.#udp || !this.#ready) return
		this.#queue.push(msg)
		if (!this.#flushTimer) this.#flush()
	}

	#flush(): void {
		this.#flushTimer = undefined
		const udp = this.#udp
		if (!udp || !this.#ready) {
			this.#queue = []
			return
		}
		for (const msg of this.#queue.splice(0, SEND_BURST_SIZE)) {
			try {
				udp.send(msg)
			} catch (e) {
				this.#logger.warn(`Failed to send ${msg.address}: ${e}`)
			}
		}
		if (this.#queue.length > 0) this.#flushTimer = setTimeout(() => this.#flush(), SEND_BURST_INTERVAL_MS)
	}

	#identify(): void {
		if (this.#identifyPendingSince !== undefined && this.#info && !this.#interrupted) {
			this.#interrupted = true
			this.emit('interrupted')
		}
		this.#identifyPendingSince ??= Date.now()
		this.sendRaw('/?')
	}

	#checkLost(): void {
		if (this.#info && Date.now() - this.#lastReceived > LOST_AFTER_MS) {
			this.#logger.info('Console stopped responding')
			this.#info = null
			this.#failPendingGets()
			this.emit('lost')
		}
	}

	#failPendingGets(): void {
		for (const list of this.#pendingGets.values()) {
			for (const entry of list) {
				clearTimeout(entry.timer)
				entry.resolve(undefined)
			}
		}
		this.#pendingGets.clear()
	}

	#handle(msg: osc.OscMessage): void {
		this.#lastReceived = Date.now()
		const args = toMetaArgs(msg.args)

		if (
			msg.address === '/?' ||
			(msg.address === '/*' && typeof args[0]?.value === 'string' && args[0].value.startsWith('WING,'))
		) {
			const reply = args[0]?.type === 's' ? parseInfoReply(args[0].value, this.host) : null
			this.#identifyPendingSince = undefined
			this.#interrupted = false
			if (reply && this.#info && (reply.serial !== this.#info.serial || reply.modelString !== this.#info.modelString)) {
				this.#logger.info(`A different console answers: ${reply.modelString} ${reply.serial}`)
				this.#info = null
				this.#failPendingGets()
				this.emit('lost')
			}
			if (reply && !this.#info) {
				this.#info = reply
				this.#logger.info(`Connected to ${reply.name} (${reply.modelString}, firmware ${reply.firmware})`)
				this.emit('connected', reply)
			}
			return
		}

		const pending = this.#pendingGets.get(msg.address)
		// A Get reply starts with the ascii text; a change of the same path that overtakes it carries the typed value
		if (pending && pending.length > 0 && args[0]?.type === 's') {
			const entry = pending.shift()!
			if (pending.length === 0) this.#pendingGets.delete(msg.address)
			clearTimeout(entry.timer)
			entry.resolve(asciiValue(args))
			// The answer to our Get, not a change at the console. Passing it on would make a listener that reads on
			// a change ask again, without end.
			return
		}
		// Changes are single-typed (`/*S`, WRP p.28), so this is a Get reply that came late or twice
		if (args.length > 1) return

		this.emit('message', msg.address, args)
	}
}

export function toMetaArgs(args: osc.OscMessage['args']): osc.MetaArgument[] {
	if (args === undefined || args === null) return []
	return (Array.isArray(args) ? args : [args]) as osc.MetaArgument[]
}

/** The console replies to a Get with `,sfi`/`,sff`/`,s`: the first argument is always the ascii value. */
export function asciiValue(args: osc.MetaArgument[]): string | undefined {
	const first = args[0]
	if (!first) return undefined
	return typeof first.value === 'string' ? first.value : String(first.value)
}

/**
 * The numeric value of an event. Subscription events are single-typed (`/*S`, WRP p.28), so take the first
 * numeric argument, or parse the ascii text.
 */
export function numericValue(args: osc.MetaArgument[]): number {
	const numeric = args.find((a) => a.type === 'i' || a.type === 'f')
	if (numeric) return numeric.value as number
	const first = args[0]
	if (first?.type === 's') return Number(first.value)
	return NaN
}
