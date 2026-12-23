/**
 * Console change events over the WING native protocol (TCP 2222), without an OSC Subscription.
 *
 * Built from the documentation and from libwing. Console check C2 (2026-12-07, WING Compact FW 3.1.1, see
 * docs/console-session-runbook.md) confirmed on a real console, with the Behringer Wing module connected and holding
 * the OSC Subscription: the connection opens (1, 3), custom control presses arrive as events without a subscription
 * (5), the connection stays up after a minute with no input (4), and the Wing module keeps following the faders.
 * The other assumptions were not checked one by one.
 *
 * Sources: WRP = "WING Remote Protocols" V3.0.5-1 (P.-G. Maillot), as bundled in the libwing 1.0.6 crate
 * (https://docs.rs/crate/libwing/latest/source/Wing-Remote-Protocols.pdf), cited by the page number printed on the
 * page. libwing = the libwing 1.0.6 crate (Rust).
 *
 * What this code assumes, and where each assumption comes from:
 * 1. Transport: TCP port 2222, at most 16 clients, and the console closes a connection after 10 s with nothing
 *    received from the client (WRP p.82).
 * 2. Framing: `0xdf` escape, `0xdf 0xd<ChID>` selects a channel, `0xdf 0xde` is a literal `0xdf`, and `0xdf 0xdf`
 *    behaves as the sample routines show (WRP p.83 receive and transmit routines). Bytes before the first channel
 *    switch are dropped (WRP p.83 receive routine). See `framing.ts`.
 * 3. "Handshake": there is none beyond selecting ChID 1, "Audio Engine & Control requests" (WRP p.82, Table 1),
 *    with `0xdf 0xd1`. libwing sends exactly that on connect and nothing else (libwing `src/console.rs`,
 *    `WingConsole::connect`).
 * 4. Keep-alive: re-sending `0xdf 0xd1` every 7 s keeps the connection open (libwing `src/console.rs`,
 *    `DATA_KEEP_ALIVE_SECONDS = 7` and `_keep_alive`; `SPEC.md` "Transport"). WRP does not say that a bare channel
 *    switch counts as activity: p.14 suggests requesting "some data" every < 10 s, and p.91 (wOpen/wKeepAlive)
 *    does not give wKeepAlive's bytes.
 * 5. Events without a subscription: "if a connection is kept active, changes made directly at the console ... will
 *    generate data the application will continuously receive" (WRP p.91). libwing `tools/wingmon.rs` relies on this:
 *    it connects and only reads. No `/*S` and no OSC is sent here.
 * 6. Event format: `0xd7 <hash.l>` selects the node, then one value token follows (WRP p.84 Table 2; WRP p.28
 *    `/*b` example `d738ae75c2d5c3100000`, "formatted exactly as the binary/native interface"; libwing
 *    `src/console.rs` `read()` keeps `current_node_id` from `0xd7` and attaches each later value to it).
 *    Value tokens: 0x00…0x3f int, 0xd3 int16, 0xd4 int32, 0xd5 float32, 0xd6 raw float32 (0…1), 0x80…0xbf/0xd0/0xd1
 *    strings (WRP p.84). A 0xd6 raw value is emitted unscaled. After any other navigation token (root, up, node
 *    index, node name) the current node is treated as unknown and values are dropped until the next `0xd7`; libwing
 *    ignores those tokens instead. 0xc0…0xcf is a node name (WRP p.84), although libwing reads it as a string value.
 * 7. Resolving ids: `0xda 0xdd` (root) or `0xd7 <hash.l> 0xdd` returns one `0xdf len.w [len.l] <record>` per child of
 *    that node, then `0xde` (WRP p.84 "Definitions of all subnodes within the current node can be requested with
 *    the request node definition token"; WRP p.25–27 examples; libwing `request_node_definition` and
 *    `tools/wingschema.rs`). The record is `parent.l hash.l index.w name longname flags.w ...` (WRP p.84–85).
 *    Children of the root report parent 0 (WRP p.25 example). A child with an empty name is addressed by its index
 *    (`/$ctl/user/1`, libwing `propmap.jsonl`). Replies come in request order; only one request is in flight.
 * 8. Node ids (hashes) are stable for a path while the console runs, and `…/val` appears among the children of
 *    `…/bu|bd|enc` only while that control's mode is a MIDI mode (research doc §2.3; WRP p.89 on dynamic subtrees).
 *    So paths that do not resolve are retried, and all ids are resolved again after every reconnect.
 *
 * See docs/research-custom-control-surface.md §2.5–2.6 and Q1 for why this source exists.
 */
import EventEmitter from 'node:events'
import net from 'node:net'
import { createModuleLogger, type ModuleLogger } from '@companion-surface/base'
import type { ControlEventSource, ControlEventSourceEvents } from '../source.js'
import { AUDIO_ENGINE_CHANNEL, NativeFrameDecoder, encodeFrame } from './framing.js'
import {
	encodeChildDefinitionsRequest,
	parseTokens,
	ROOT_ID,
	tokenValue,
	type NodeDefinition,
	type Token,
} from './tokens.js'
import { resolvePath } from './resolver.js'

export { NativeFrameDecoder, encodeFrame, AUDIO_ENGINE_CHANNEL } from './framing.js'
export * from './tokens.js'
export * from './resolver.js'

/** WRP p.82 */
export const NATIVE_PORT = 2222
/** libwing's keep-alive period; the console drops a connection after 10 s without input (WRP p.82). */
export const KEEP_ALIVE_INTERVAL = 7000

export interface NativeEventSourceOptions {
	host: string
	port?: number
	/** The timing options are mainly for tests. */
	keepAliveIntervalMs?: number
	requestTimeoutMs?: number
	resolveRetryMs?: number
	connectTimeoutMs?: number
	reconnectMinMs?: number
	reconnectMaxMs?: number
}

/** Drop the receive buffer if a single token claims more than this (garbage or a desynced stream). */
const MAX_PENDING_BYTES = 1 << 20

interface InflightRequest {
	parentId: number
	children: NodeDefinition[]
	resolve: (children: NodeDefinition[]) => void
	reject: (err: Error) => void
	timer: NodeJS.Timeout
}

export class NativeEventSource extends EventEmitter<ControlEventSourceEvents> implements ControlEventSource {
	readonly kind = 'native' as const

	readonly #host: string
	readonly #port: number
	readonly #keepAliveMs: number
	readonly #requestTimeoutMs: number
	readonly #resolveRetryMs: number
	readonly #connectTimeoutMs: number
	readonly #reconnectMinMs: number
	readonly #reconnectMaxMs: number
	readonly #logger: ModuleLogger

	#started = false
	#stopped = false
	#socket: net.Socket | undefined
	#connected = false
	/** Increments on every connect, so work started on an old connection can tell it is stale. */
	#generation = 0
	#decoder = new NativeFrameDecoder()
	#pending: Buffer = Buffer.alloc(0)
	#currentId: number | undefined

	#keepAliveTimer: NodeJS.Timeout | undefined
	#reconnectTimer: NodeJS.Timeout | undefined
	#retryTimer: NodeJS.Timeout | undefined
	/** Runs until any data shows that the console still knows the connection */
	#silenceTimer: NodeJS.Timeout | undefined
	#reconnectDelay: number
	#failuresLogged = 0

	#watched: string[] = []
	readonly #resolved = new Map<string, number>()
	/** Heard before the connection dropped, and not since */
	readonly #missed = new Set<string>()
	readonly #pathsById = new Map<number, string[]>()
	readonly #childrenCache = new Map<number, Promise<NodeDefinition[]>>()
	#inflight: InflightRequest | undefined
	#resolving = false
	#resolveAgain = false

	constructor(options: NativeEventSourceOptions) {
		super()
		this.#host = options.host
		this.#port = options.port ?? NATIVE_PORT
		this.#keepAliveMs = options.keepAliveIntervalMs ?? KEEP_ALIVE_INTERVAL
		this.#requestTimeoutMs = options.requestTimeoutMs ?? 3000
		this.#resolveRetryMs = options.resolveRetryMs ?? 5000
		this.#connectTimeoutMs = options.connectTimeoutMs ?? 5000
		this.#reconnectMinMs = options.reconnectMinMs ?? 1000
		this.#reconnectMaxMs = options.reconnectMaxMs ?? 30000
		this.#reconnectDelay = this.#reconnectMinMs
		this.#logger = createModuleLogger(`Native/${this.#host}:${this.#port}`)
	}

	get isConnected(): boolean {
		return this.#connected
	}

	/** For diagnostics. */
	get resolvedIds(): ReadonlyMap<string, number> {
		return this.#resolved
	}

	start(): void {
		if (this.#started || this.#stopped) return
		this.#started = true
		this.#logger.info('Starting native event source')
		this.#connect()
	}

	stop(): void {
		if (this.#stopped) return
		this.#stopped = true
		clearTimeout(this.#reconnectTimer)
		this.#reconnectTimer = undefined
		this.#teardownConnection()
		this.#watched = []
	}

	/** Connects without waiting for the delay. An open connection is kept if the console still answers on it. */
	recover(): void {
		this.#reconnectDelay = this.#reconnectMinMs
		if (this.#reconnectTimer) {
			clearTimeout(this.#reconnectTimer)
			this.#reconnectTimer = undefined
			this.#connect()
			return
		}
		const socket = this.#socket
		if (!socket || !this.#connected || this.#silenceTimer) return
		this.#silenceTimer = setTimeout(() => socket.destroy(), this.#requestTimeoutMs)
		void this.#resolveAll()
	}

	setWatchedPaths(paths: readonly string[]): void {
		this.#watched = [...new Set(paths)]
		const watched = new Set(this.#watched)
		for (const path of [...this.#resolved.keys()]) {
			if (!watched.has(path)) this.#unmap(path)
		}
		void this.#resolveAll()
	}

	#connect(): void {
		if (this.#stopped) return
		const socket = net.createConnection({ host: this.#host, port: this.#port })
		this.#socket = socket
		socket.setNoDelay(true)
		socket.setTimeout(this.#connectTimeoutMs)

		socket.on('timeout', () => {
			if (this.#socket !== socket || this.#connected) return
			socket.destroy(new Error(`connect timed out after ${this.#connectTimeoutMs} ms`))
		})
		socket.on('connect', () => {
			if (this.#socket !== socket) return
			socket.setTimeout(0)
			// Detects a console that vanished without closing; the console itself sends nothing while idle
			socket.setKeepAlive(true, 5000)
			this.#onConnected(socket)
		})
		socket.on('data', (chunk: Buffer) => {
			if (this.#socket !== socket) return
			this.#onData(chunk)
		})
		socket.on('error', (err) => {
			if (this.#socket !== socket) return
			if (this.#failuresLogged++ === 0) this.#logger.warn(`Connection error: ${err.message}`)
			else this.#logger.debug(`Connection error: ${err.message}`)
		})
		socket.on('close', () => {
			if (this.#socket !== socket) return
			const wasConnected = this.#connected
			this.#teardownConnection()
			if (wasConnected) this.#logger.info('Disconnected')
			this.#scheduleReconnect()
			this.emit('interrupted')
		})
	}

	#onConnected(socket: net.Socket): void {
		this.#connected = true
		this.#generation++
		this.#logger.info('Connected')

		// This is libwing's whole handshake, and its keep-alive
		this.#write(encodeFrame(AUDIO_ENGINE_CHANNEL, new Uint8Array()))
		this.#keepAliveTimer = setInterval(() => {
			if (this.#socket === socket) this.#write(encodeFrame(AUDIO_ENGINE_CHANNEL, new Uint8Array()))
		}, this.#keepAliveMs)

		void this.#resolveAll()
	}

	#teardownConnection(): void {
		this.#connected = false
		this.#generation++
		clearInterval(this.#keepAliveTimer)
		this.#keepAliveTimer = undefined
		clearTimeout(this.#retryTimer)
		this.#retryTimer = undefined
		clearTimeout(this.#silenceTimer)
		this.#silenceTimer = undefined
		this.#failInflight(new Error('connection closed'))

		const socket = this.#socket
		this.#socket = undefined
		if (socket) {
			socket.removeAllListeners()
			// Swallow late errors from the destroyed socket
			socket.on('error', () => undefined)
			socket.destroy()
		}

		this.#decoder = new NativeFrameDecoder()
		this.#pending = Buffer.alloc(0)
		this.#currentId = undefined
		this.#childrenCache.clear()
		for (const path of this.#resolved.keys()) this.#missed.add(path)
		this.#resolved.clear()
		this.#pathsById.clear()
	}

	#scheduleReconnect(): void {
		if (this.#stopped || this.#reconnectTimer) return
		const delay = this.#reconnectDelay
		this.#reconnectDelay = Math.min(this.#reconnectDelay * 2, this.#reconnectMaxMs)
		this.#logger.debug(`Reconnecting in ${delay} ms`)
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = undefined
			this.#connect()
		}, delay)
	}

	#write(data: Buffer): void {
		if (!this.#socket || !this.#connected) return
		this.#socket.write(data)
	}

	#onData(chunk: Buffer): void {
		// Only data proves the console took us: a WING with all its clients, or one still booting, accepts and drops
		this.#failuresLogged = 0
		clearTimeout(this.#silenceTimer)
		this.#silenceTimer = undefined
		this.#reconnectDelay = this.#reconnectMinMs
		for (const { channel, data } of this.#decoder.push(chunk)) {
			if (channel !== AUDIO_ENGINE_CHANNEL) continue
			this.#pending = this.#pending.length === 0 ? data : Buffer.concat([this.#pending, data])
			const { tokens, consumed } = parseTokens(this.#pending)
			this.#pending = this.#pending.subarray(consumed)
			if (this.#pending.length > MAX_PENDING_BYTES) {
				this.#logger.warn('Dropping an oversized incomplete native token; the stream may be out of sync')
				this.#pending = Buffer.alloc(0)
			}
			for (const token of tokens) this.#onToken(token)
		}
	}

	#onToken(token: Token): void {
		switch (token.kind) {
			case 'node-hash':
				this.#currentId = token.id
				return
			case 'root':
			case 'up':
			case 'node-index':
			case 'node-name':
				// Relative navigation we do not track: do not attach later values to the wrong node
				this.#currentId = undefined
				return
			case 'definition':
				if (this.#inflight && token.definition) this.#inflight.children.push(token.definition)
				return
			case 'end':
				this.#finishInflight()
				return
			default:
				break
		}

		const value = tokenValue(token)
		if (value === undefined || this.#currentId === undefined) return
		const paths = this.#pathsById.get(this.#currentId)
		// A text value (a mode or a name) is NaN: it only says that the parameter changed
		if (!paths) return
		for (const path of paths) this.emit('value', path, value)
	}

	async #requestChildren(parentId: number): Promise<NodeDefinition[]> {
		return new Promise((resolve, reject) => {
			if (!this.#connected) {
				reject(new Error('not connected'))
				return
			}
			if (this.#inflight) {
				reject(new Error('a request is already in flight'))
				return
			}
			const timer = setTimeout(() => {
				if (this.#inflight?.timer !== timer) return
				this.#inflight = undefined
				reject(new Error(`no reply to the definition request for ${hex(parentId)}`))
			}, this.#requestTimeoutMs)
			this.#inflight = { parentId, children: [], resolve, reject, timer }
			this.#write(encodeFrame(AUDIO_ENGINE_CHANNEL, encodeChildDefinitionsRequest(parentId)))
		})
	}

	#finishInflight(): void {
		const req = this.#inflight
		if (!req) return
		this.#inflight = undefined
		clearTimeout(req.timer)
		// A leaf answers with its own definition (WRP p.27); keep only real children of the requested node
		req.resolve(req.children.filter((c) => c.parentId === req.parentId))
	}

	#failInflight(err: Error): void {
		const req = this.#inflight
		if (!req) return
		this.#inflight = undefined
		clearTimeout(req.timer)
		req.reject(err)
	}

	readonly #lookupChildren = async (parentId: number): Promise<NodeDefinition[]> => {
		let cached = this.#childrenCache.get(parentId)
		if (!cached) {
			cached = this.#requestChildren(parentId)
			this.#childrenCache.set(parentId, cached)
			// Do not cache failures
			cached.catch(() => {
				if (this.#childrenCache.get(parentId) === cached) this.#childrenCache.delete(parentId)
			})
		}
		return cached
	}

	async #resolveAll(): Promise<void> {
		if (this.#resolving) {
			this.#resolveAgain = true
			return
		}
		if (!this.#connected) return
		this.#resolving = true
		const generation = this.#generation
		try {
			do {
				this.#resolveAgain = false
				let heardAgain = false
				// The console sends nothing while idle, so ask it something
				if (this.#silenceTimer) await this.#requestChildren(ROOT_ID).catch(() => undefined)
				for (const path of this.#watched) {
					if (this.#generation !== generation) return
					if (this.#resolved.has(path)) continue
					let result
					try {
						result = await resolvePath(path, this.#lookupChildren)
					} catch (err) {
						if (this.#generation !== generation) return
						this.#logger.debug(`Cannot resolve ${path}: ${(err as Error).message}`)
						continue
					}
					if (this.#generation !== generation || !this.#watched.includes(path)) continue
					if (result.ok) {
						this.#map(path, result.id)
						if (this.#missed.delete(path)) heardAgain = true
						this.#logger.debug(`Resolved ${path} to ${hex(result.id)}`)
					} else {
						// The child may appear later (e.g. `val` once a MIDI mode is set): ask again next time
						this.#childrenCache.delete(result.parentId)
						this.#logger.debug(
							`Cannot resolve ${path}: no "${result.segment}" under ${hex(result.parentId)}; will retry`,
						)
					}
				}
				if (heardAgain) this.emit('interrupted')
			} while (this.#resolveAgain && this.#generation === generation)
		} finally {
			this.#resolving = false
			if (this.#generation === generation) this.#scheduleRetry()
		}
	}

	#scheduleRetry(): void {
		if (this.#retryTimer || !this.#connected || this.#stopped) return
		if (this.#watched.every((p) => this.#resolved.has(p))) return
		this.#retryTimer = setTimeout(() => {
			this.#retryTimer = undefined
			void this.#resolveAll()
		}, this.#resolveRetryMs)
	}

	#map(path: string, id: number): void {
		this.#unmap(path)
		this.#resolved.set(path, id)
		const paths = this.#pathsById.get(id)
		if (paths) paths.push(path)
		else this.#pathsById.set(id, [path])
	}

	#unmap(path: string): void {
		const id = this.#resolved.get(path)
		if (id === undefined) return
		this.#resolved.delete(path)
		const rest = (this.#pathsById.get(id) ?? []).filter((p) => p !== path)
		if (rest.length > 0) this.#pathsById.set(id, rest)
		else this.#pathsById.delete(id)
	}
}

function hex(id: number): string {
	return `0x${(id >>> 0).toString(16).padStart(8, '0')}`
}
