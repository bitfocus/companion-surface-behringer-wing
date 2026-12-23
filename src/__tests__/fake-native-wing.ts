import net from 'node:net'
import { AUDIO_ENGINE_CHANNEL, encodeFrame, NativeFrameDecoder, parseTokens, TOKEN } from '../events/native/index.js'

interface Node {
	parent: number
	index: number
	name: string
	children: number[]
}

const FIRST_ID = 0x1000

/** The native TCP side of a console: answers definition requests for `paths` and reports values. */
export class FakeNativeWing {
	readonly #nodes = new Map<number, Node>([[0, { parent: 0, index: 0, name: '', children: [] }]])
	readonly #ids = new Map<string, number>()
	readonly #sockets = new Set<net.Socket>()
	/** Sockets of a console that lost power: open for the client, but nobody is there */
	readonly #dead = new Set<net.Socket>()
	readonly #held: Array<() => void> = []
	#server: net.Server | undefined
	connections = 0
	requests = 0
	port = 0
	holdsReplies = false
	closesAtOnce = false

	constructor(paths: Iterable<string>) {
		for (const path of paths) this.#add(path)
	}

	async start(port = 0): Promise<void> {
		const server = net.createServer((socket) => this.#onConnection(socket))
		this.#server = server
		await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
		this.port = (server.address() as net.AddressInfo).port
	}

	async stop(): Promise<void> {
		const server = this.#server
		this.#server = undefined
		if (!server) return
		const closed = new Promise<void>((resolve) => server.close(() => resolve()))
		this.dropConnections()
		await closed
	}

	dropConnections(): void {
		for (const socket of this.#sockets) socket.destroy()
	}

	losePower(): void {
		for (const socket of this.#sockets) this.#dead.add(socket)
	}

	releaseReplies(): void {
		this.holdsReplies = false
		for (const reply of this.#held.splice(0)) reply()
	}

	report(path: string, value: number): void {
		const event = Buffer.alloc(8)
		event.writeUInt8(TOKEN.NODE_HASH, 0)
		event.writeUInt32BE(this.#ids.get(path)!, 1)
		event.writeUInt8(TOKEN.INT16, 5)
		event.writeInt16BE(value, 6)
		for (const socket of this.#sockets) {
			if (!this.#dead.has(socket)) socket.write(encodeFrame(AUDIO_ENGINE_CHANNEL, event))
		}
	}

	#add(path: string): void {
		let parent = 0
		let full = ''
		for (const name of path.split('/').filter(Boolean)) {
			full += `/${name}`
			let id = this.#ids.get(full)
			if (id === undefined) {
				id = FIRST_ID + this.#ids.size
				this.#ids.set(full, id)
				const siblings = this.#nodes.get(parent)!.children
				siblings.push(id)
				this.#nodes.set(id, { parent, index: siblings.length, name, children: [] })
			}
			parent = id
		}
	}

	#onConnection(socket: net.Socket): void {
		this.connections++
		socket.on('error', () => undefined)
		if (this.closesAtOnce) {
			socket.destroy()
			return
		}
		this.#sockets.add(socket)
		socket.on('close', () => this.#sockets.delete(socket))
		const decoder = new NativeFrameDecoder()
		socket.on('data', (chunk) => {
			if (this.#dead.has(socket)) return
			for (const { data } of decoder.push(chunk)) this.#answer(socket, data)
		})
	}

	#answer(socket: net.Socket, request: Buffer): void {
		let id = 0
		for (const token of parseTokens(request).tokens) {
			if (token.kind === 'root') id = 0
			else if (token.kind === 'node-hash') id = token.id
			else if (token.kind === 'definition-request') {
				this.requests++
				const definitions = this.#childDefinitions(id)
				const reply = () => socket.write(encodeFrame(AUDIO_ENGINE_CHANNEL, definitions))
				if (this.holdsReplies) this.#held.push(reply)
				else reply()
			}
		}
	}

	#childDefinitions(parent: number): Buffer {
		const records = this.#nodes.get(parent)!.children.map((id) => {
			const { index, name } = this.#nodes.get(id)!
			const record = Buffer.alloc(14 + name.length)
			record.writeUInt32BE(parent, 0)
			record.writeUInt32BE(id, 4)
			record.writeUInt16BE(index, 8)
			record.writeUInt8(name.length, 10)
			record.write(name, 11, 'latin1')
			return Buffer.concat([Buffer.from([TOKEN.DEFINITION, 0, record.length]), record])
		})
		return Buffer.concat([...records, Buffer.from([TOKEN.END])])
	}
}
