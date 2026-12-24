import EventEmitter from 'node:events'
import osc from 'osc'
import { createModuleLogger, type ModuleLogger } from '@companion-surface/base'
import { parseInfoReply, WING_OSC_PORT, type WingInfo } from './info.js'

/** `/?` is both the keep-alive and how we notice the console (WRP p.14), and a short network drop (`#identify`). */
const IDENTIFY_INTERVAL_MS = 1000
/** The console drops idle clients after 10 s. */
export const LOST_AFTER_MS = 10000
export const GET_TIMEOUT_MS = 1000
/** Bursts with a pause between them, so a full redraw cannot flood the console. */
const SEND_BURST_SIZE = 20
const SEND_BURST_INTERVAL_MS = 5

export interface WingOscClientEvents {
	/** The console answered `/?` for the first time, or again after it was lost, or a different console answered */
	connected: [info: WingInfo]
	lost: []
	/** A network drop was noticed, short or long: Sets and reports, a release too, may have been lost */
	interrupted: []
	/** Any message other than the `/?` reply */
	message: [address: string, args: osc.MetaArgument[]]
	/** A Set left the queue for the console */
	sent: [path: string, value: string]
}

export interface WingOscClientOptions {
	host: string
	port?: number
}

interface PendingGet {
	resolve: (args: osc.MetaArgument[] | undefined) => void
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
	#identifiesSent = 0
	#identifyReplies = 0
	#repliedSinceTick = false
	#gapSeen = false
	#lastIdentifyAt: number | undefined
	/** The latest Set of each path since the last `/?` known to be answered was sent; older ones reached the console */
	readonly #sent = new Map<string, { value: string | number; at: number }>()
	/** Since the console was lost, the latest Set of each path, to send again once it is set up again */
	readonly #unconfirmed = new Map<string, string | number>()
	#identifyTimer: NodeJS.Timeout | undefined

	#queue: osc.OscMessage[] = []
	#flushTimer: NodeJS.Timeout | undefined
	readonly #pendingGets = new Map<string, PendingGet[]>()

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
			// A send still under way, such as one that waits for a host name lookup, may yet fail
			this.#udp.on('error', () => undefined)
			this.#udp = null
		}
		this.#ready = false
		this.#identifiesSent = 0
		this.#identifyReplies = 0
		this.#gapSeen = false
		this.#lastIdentifyAt = undefined
		this.#sent.clear()
		this.#unconfirmed.clear()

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
		// The order they are sent again in: a mode decides which settings exist, so it must stay before them
		this.#sent.delete(path)
		this.#sent.set(path, { value, at: performance.now() })
		this.#unconfirmed.delete(path)
		if (!this.#info) this.#unconfirmed.set(path, value)
	}

	/**
	 * The Sets that may not have reached the console: those sent since it was lost, and those sent shortly before.
	 * Each path's latest. Clears them.
	 */
	takeUnconfirmed(): Array<[path: string, value: string | number]> {
		const unconfirmed = [...this.#unconfirmed]
		this.#unconfirmed.clear()
		return unconfirmed
	}

	#noteSent(msg: osc.OscMessage): void {
		const [arg] = msg.args as osc.MetaArgument[]
		if (arg && 'value' in arg) this.emit('sent', msg.address, String(arg.value))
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
		const args = await this.#request(path)
		return args && asciiValue(args)
	}

	/** The names of a node's children, or `undefined` if the console does not answer in time. */
	async children(path: string): Promise<string[] | undefined> {
		const args = await this.#request(path)
		return args?.map((arg) => String(arg.value))
	}

	async #request(path: string): Promise<osc.MetaArgument[] | undefined> {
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
				this.#noteSent(msg)
			} catch (e) {
				this.#logger.warn(`Failed to send ${msg.address}: ${e}`)
			}
		}
		if (this.#queue.length > 0) this.#flushTimer = setTimeout(() => this.#flush(), SEND_BURST_INTERVAL_MS)
	}

	/**
	 * A `/?` still unanswered over two ticks in which later ones were answered was lost: so may be the Sets sent
	 * since the last `/?` answered before it. A reply more than two ticks late counts as lost too; sending the
	 * latest values again then does no harm.
	 */
	#identify(): void {
		if (!this.#udp || !this.#ready) return
		const unanswered = this.#identifiesSent - this.#identifyReplies
		const gap = this.#info !== null && unanswered > 0 && this.#repliedSinceTick
		const lost = gap && this.#gapSeen
		this.#gapSeen = gap && !lost
		if (lost) {
			this.#identifyReplies = this.#identifiesSent
			this.emit('interrupted')
			for (const [path, { value }] of [...this.#sent]) this.set(path, value)
		} else if (unanswered <= 0 && this.#lastIdentifyAt !== undefined) {
			for (const [path, { at }] of this.#sent) if (at < this.#lastIdentifyAt) this.#sent.delete(path)
		}
		this.#repliedSinceTick = false
		this.#lastIdentifyAt = performance.now()
		this.#identifiesSent++
		this.sendRaw('/?')
	}

	#checkLost(): void {
		if (this.#info && performance.now() - this.#lastReceived > LOST_AFTER_MS) {
			this.#logger.info('Console stopped responding')
			for (const [path, { value }] of this.#sent) this.#unconfirmed.set(path, value)
			this.emit('interrupted')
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
		this.#lastReceived = performance.now()
		const args = toMetaArgs(msg.args)

		if (
			msg.address === '/?' ||
			(msg.address === '/*' && typeof args[0]?.value === 'string' && args[0].value.startsWith('WING,'))
		) {
			const reply = args[0]?.type === 's' ? parseInfoReply(args[0].value, this.host) : null
			this.#identifyReplies = Math.min(this.#identifyReplies + 1, this.#identifiesSent)
			this.#repliedSinceTick = true
			if (reply && this.#info && (reply.serial !== this.#info.serial || reply.modelString !== this.#info.modelString)) {
				this.#logger.info(`A different console answers: ${reply.modelString} ${reply.serial}`)
				this.#info = null
				this.#unconfirmed.clear()
				this.#failPendingGets()
				this.emit('lost')
			}
			if (reply && !this.#info) {
				this.#identifyReplies = this.#identifiesSent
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
			entry.resolve(args)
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
