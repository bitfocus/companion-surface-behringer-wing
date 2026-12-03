import EventEmitter from 'node:events'
import dgram from 'node:dgram'
import { createModuleLogger } from '@companion-surface/base'
import { parseInfoReply, WING_NATIVE_PORT, type WingInfo } from './info.js'

const QUERY_INTERVAL = 10000
/** Consoles not seen for this long are forgotten */
const FORGET_AFTER = 35000

export interface WingDiscoveryEvents {
	found: [info: WingInfo]
	forgotten: [address: string]
}

/**
 * Finds WING consoles on the local network: a `WING?` broadcast to UDP 2222 is answered with the same
 * `WING,<ip>,<name>,<model>,<serial>,<fw>` text as `/?` (WRP p.14).
 */
export class WingDiscovery extends EventEmitter<WingDiscoveryEvents> {
	readonly #logger = createModuleLogger('Discovery')
	#socket: dgram.Socket | null = null
	#timer: NodeJS.Timeout | undefined
	readonly #known = new Map<string, { info: WingInfo; lastSeen: number }>()

	start(): void {
		if (this.#socket) return

		const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
		this.#socket = socket
		socket.on('error', (err) => this.#logger.debug(`Discovery error: ${err.message}`))
		socket.on('message', (data, rinfo) => {
			const info = parseInfoReply(data.toString('utf8').replace(/\0+$/, ''), rinfo.address)
			if (!info) return
			const isNew = !this.#known.has(info.address)
			this.#known.set(info.address, { info, lastSeen: Date.now() })
			if (isNew) {
				this.#logger.info(`Found ${info.name} (${info.modelString}) at ${info.address}`)
				this.emit('found', info)
			}
		})
		socket.bind(0, () => {
			socket.setBroadcast(true)
			this.#query()
		})

		this.#timer = setInterval(() => {
			this.#forgetStale()
			this.#query()
		}, QUERY_INTERVAL)
	}

	stop(): void {
		clearInterval(this.#timer)
		this.#timer = undefined
		try {
			this.#socket?.close()
		} catch {
			// Already closed
		}
		this.#socket = null
		this.#known.clear()
	}

	#query(): void {
		this.#socket?.send('WING?', WING_NATIVE_PORT, '255.255.255.255', (err) => {
			if (err) this.#logger.debug(`Failed to send discovery query: ${err.message}`)
		})
	}

	#forgetStale(): void {
		const cutoff = Date.now() - FORGET_AFTER
		for (const [address, entry] of this.#known) {
			if (entry.lastSeen < cutoff) {
				this.#known.delete(address)
				this.emit('forgotten', address)
			}
		}
	}
}
