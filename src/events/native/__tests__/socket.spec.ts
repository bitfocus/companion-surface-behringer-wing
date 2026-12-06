import net from 'node:net'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { NativeEventSource } from '../index.js'
import { AUDIO_ENGINE_CHANNEL, NativeFrameDecoder, encodeFrame } from '../framing.js'
import { ROOT_ID, parseTokens, type NodeDefinition } from '../tokens.js'

const PATH = '/$ctl/user/U1/1/bu/val'
const BU_ID = 0x70f71b21
/** Made up; holds 0xdf bytes so the escapes get exercised in both directions. */
const VAL_ID = 0xdfd1dfde

function def(parentId: number, id: number, name: string, index = 0): NodeDefinition {
	return { parentId, id, index, name, longName: '', type: 'node', unit: 0, readOnly: false }
}

function encodeDefinition(d: NodeDefinition): Buffer {
	const name = Buffer.from(d.name)
	const record = Buffer.alloc(4 + 4 + 2 + 1 + name.length + 1 + 2)
	record.writeUInt32BE(d.parentId, 0)
	record.writeUInt32BE(d.id, 4)
	record.writeUInt16BE(d.index, 8)
	record[10] = name.length
	name.copy(record, 11)
	const head = Buffer.alloc(3)
	head[0] = 0xdf
	head.writeUInt16BE(record.length, 1)
	return Buffer.concat([head, record])
}

class FakeConsole {
	readonly server = net.createServer((s) => this.#onConnection(s))
	readonly sockets: net.Socket[] = []
	readonly rawByConnection: Buffer[] = []
	/** Ids whose children were requested, in order, across all connections. */
	readonly requests: number[] = []
	readonly channels = new Set<number>()
	valPresent = true
	/** Like a WING that already has all its clients, or is still booting. */
	dropAtOnce = false
	connections = 0
	closes = 0

	children(id: number): NodeDefinition[] {
		switch (id) {
			case ROOT_ID:
				return [def(0, 0x70b10139, 'ch'), def(0, 0xcbb95143, '$ctl')]
			case 0xcbb95143:
				return [def(0xcbb95143, 0xeb7f7670, 'user')]
			case 0xeb7f7670:
				return [def(0xeb7f7670, 0x69ed8cb2, 'U1')]
			case 0x69ed8cb2:
				return [def(0x69ed8cb2, 0x7d571f48, '', 1)]
			case 0x7d571f48:
				return [def(0x7d571f48, BU_ID, 'bu')]
			case BU_ID:
				return [def(BU_ID, 0x11, 'mode'), ...(this.valPresent ? [def(BU_ID, VAL_ID, 'val')] : [])]
			default:
				return []
		}
	}

	async listen(): Promise<number> {
		return new Promise((resolve) => {
			this.server.listen(0, '127.0.0.1', () => resolve((this.server.address() as net.AddressInfo).port))
		})
	}

	async close(): Promise<void> {
		for (const s of this.sockets) s.destroy()
		return new Promise((resolve) => this.server.close(() => resolve()))
	}

	get current(): net.Socket | undefined {
		return this.sockets.at(-1)
	}

	push(tokens: Buffer): void {
		this.current?.write(encodeFrame(AUDIO_ENGINE_CHANNEL, tokens))
	}

	#onConnection(socket: net.Socket): void {
		this.connections++
		if (this.dropAtOnce) {
			socket.destroy()
			return
		}
		this.sockets.push(socket)
		const index = this.rawByConnection.push(Buffer.alloc(0)) - 1
		const decoder = new NativeFrameDecoder()
		let pending = Buffer.alloc(0)
		let node = ROOT_ID
		socket.on('close', () => this.closes++)
		socket.on('error', () => undefined)
		socket.on('data', (chunk) => {
			this.rawByConnection[index] = Buffer.concat([this.rawByConnection[index], chunk])
			for (const { channel, data } of decoder.push(chunk)) {
				this.channels.add(channel)
				pending = Buffer.concat([pending, data])
				const { tokens, consumed } = parseTokens(pending)
				pending = pending.subarray(consumed)
				for (const token of tokens) {
					if (token.kind === 'root') node = ROOT_ID
					else if (token.kind === 'node-hash') node = token.id
					else if (token.kind === 'definition-request') {
						this.requests.push(node)
						const reply = Buffer.concat([...this.children(node).map(encodeDefinition), Buffer.from([0xde])])
						socket.write(encodeFrame(AUDIO_ENGINE_CHANNEL, reply))
					} else throw new Error(`unexpected token from client: ${token.kind}`)
				}
			}
		})
	}
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
	const end = Date.now() + ms
	while (!check()) {
		if (Date.now() > end) throw new Error('timed out waiting')
		await new Promise((r) => setTimeout(r, 5))
	}
}

const valueEvent = (value: number): Buffer => {
	const b = Buffer.alloc(8)
	b[0] = 0xd7
	b.writeUInt32BE(VAL_ID, 1)
	b[5] = 0xd3
	b.writeInt16BE(value, 6)
	return b
}

/** Counts `0xdf 0xd1` channel switches. The client never sends a doubled 0xdf, so a plain scan is exact. */
function channelSwitches(raw: Buffer): number {
	let n = 0
	for (let i = 0; i + 1 < raw.length; i++) if (raw[i] === 0xdf && raw[i + 1] === 0xd1) n++
	return n
}

describe('NativeEventSource against a fake console', () => {
	let fake: FakeConsole
	let source: NativeEventSource | undefined

	beforeAll(() => {
		globalThis.SURFACE_LOGGER = () => undefined
	})

	afterEach(async () => {
		source?.stop()
		source = undefined
		await fake.close()
	})

	async function setup(valPresent = true): Promise<{ values: [string, number][] }> {
		fake = new FakeConsole()
		fake.valPresent = valPresent
		const port = await fake.listen()
		source = new NativeEventSource({
			host: '127.0.0.1',
			port,
			keepAliveIntervalMs: 20,
			resolveRetryMs: 30,
			reconnectMinMs: 10,
			reconnectMaxMs: 20,
			requestTimeoutMs: 500,
		})
		const values: [string, number][] = []
		source.on('value', (path, value) => values.push([path, value]))
		source.setWatchedPaths([PATH, '/$ctl/user/U9/1/bu/val'])
		source.start()
		return { values }
	}

	it('handshakes, resolves a path, and emits a pushed value', async () => {
		const { values } = await setup()
		await waitFor(() => source?.resolvedIds.get(PATH) === VAL_ID)

		// Handshake: the first bytes select the Audio Engine channel; nothing else is ever sent but requests
		expect(fake.rawByConnection[0].subarray(0, 2).toString('hex')).toBe('dfd1')
		expect([...fake.channels]).toEqual([AUDIO_ENGINE_CHANNEL])
		expect(fake.rawByConnection[0].includes(Buffer.from('/*S'))).toBe(false)
		expect(fake.requests.slice(0, 6)).toEqual([ROOT_ID, 0xcbb95143, 0xeb7f7670, 0x69ed8cb2, 0x7d571f48, BU_ID])

		fake.push(Buffer.concat([valueEvent(127), Buffer.from([0xd7, 0, 0, 0, 0x11, 0x05]), valueEvent(0)]))
		await waitFor(() => values.length >= 2)
		expect(values).toEqual([
			[PATH, 127],
			[PATH, 0],
		])
	})

	it('reports a text change (a new mode or name) as NaN, so the caller knows it changed', async () => {
		const { values } = await setup()
		const modePath = '/$ctl/user/U1/1/bu/mode'
		source?.setWatchedPaths([PATH, modePath])
		await waitFor(() => source?.resolvedIds.get(modePath) === 0x11)
		// The mode node, then the string "TAP" (0x80 + length - 1)
		fake.push(Buffer.concat([Buffer.from([0xd7, 0, 0, 0, 0x11, 0x82]), Buffer.from('TAP')]))
		await waitFor(() => values.length === 1)
		expect(values[0][0]).toBe(modePath)
		expect(values[0][1]).toBeNaN()
	})

	it('keeps the connection alive with 0xdf 0xd1', async () => {
		await setup()
		await waitFor(() => source?.isConnected === true)
		const before = channelSwitches(fake.rawByConnection[0])
		await waitFor(() => channelSwitches(fake.rawByConnection[0]) >= before + 3)
	})

	it('retries a path whose node appears later', async () => {
		const { values } = await setup(false)
		await waitFor(() => fake.requests.filter((id) => id === BU_ID).length >= 2)
		expect(source?.resolvedIds.has(PATH)).toBe(false)
		fake.valPresent = true
		await waitFor(() => source?.resolvedIds.get(PATH) === VAL_ID)
		fake.push(valueEvent(64))
		await waitFor(() => values.length === 1)
		expect(values).toEqual([[PATH, 64]])
	})

	it('reconnects and resolves again', async () => {
		const { values } = await setup()
		await waitFor(() => source?.resolvedIds.get(PATH) === VAL_ID)
		fake.current?.destroy()
		await waitFor(() => fake.connections === 2)
		await waitFor(() => source?.resolvedIds.get(PATH) === VAL_ID && fake.requests.at(-1) !== undefined)
		await waitFor(() => fake.requests.filter((id) => id === BU_ID).length >= 2)
		expect(fake.rawByConnection[1].subarray(0, 2).toString('hex')).toBe('dfd1')
		fake.push(valueEvent(1))
		await waitFor(() => values.length === 1)
		expect(values).toEqual([[PATH, 1]])
	})

	it('stops idempotently, closes the socket and does not reconnect', async () => {
		await setup(false)
		await waitFor(() => source?.isConnected === true)
		source?.stop()
		source?.stop()
		await waitFor(() => fake.closes === 1)
		const requests = fake.requests.length
		await new Promise((r) => setTimeout(r, 100))
		expect(fake.connections).toBe(1)
		expect(fake.requests.length).toBe(requests)
		expect(source?.isConnected).toBe(false)
	})

	it('backs off when the console accepts the connection and drops it at once', async () => {
		fake = new FakeConsole()
		fake.dropAtOnce = true
		const port = await fake.listen()
		source = new NativeEventSource({ host: '127.0.0.1', port, reconnectMinMs: 50, reconnectMaxMs: 2000 })
		source.start()
		await new Promise((r) => setTimeout(r, 2000))
		expect(fake.connections).toBeLessThanOrEqual(8)
	}, 10000)
})
