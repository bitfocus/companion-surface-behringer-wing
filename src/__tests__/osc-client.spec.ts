import dgram from 'node:dgram'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { WingOscClient } from '../wing/osc-client.js'
import { OscSubscriptionSource } from '../events/osc-subscription.js'
import { ControlInputDecoder, ENCODER_CENTRE } from '../events/decoder.js'
import { FakeWing } from './fake-wing.js'
import { passTime, useSocketTime } from './socket-time.js'

async function waitFor(check: () => boolean, timeout = 3000): Promise<void> {
	const start = performance.now()
	while (!check()) {
		if (performance.now() - start > timeout) throw new Error('Timed out')
		await new Promise((r) => setTimeout(r, 10))
	}
}

const sleep = async (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('WingOscClient', () => {
	let wing: FakeWing | undefined
	let client: WingOscClient | undefined

	beforeAll(() => {
		globalThis.SURFACE_LOGGER = () => undefined
	})

	afterEach(() => {
		vi.useRealTimers()
		client?.stop()
		wing?.stop()
		client = undefined
		wing = undefined
	})

	async function connect(initial: Record<string, string>): Promise<{ wing: FakeWing; client: WingOscClient }> {
		wing = new FakeWing('ngc-full', initial)
		await wing.start()
		client = new WingOscClient({ host: '127.0.0.1', port: wing.port })
		client.start()
		await waitFor(() => client?.isConnected === true)
		client.sendRaw('/*S')
		await waitFor(() => wing?.holder !== null)
		return { wing, client }
	}

	it('turns an encoder once when a change overtakes the Get reply of the same path', async () => {
		const VAL = '/$ctl/user/1/1/enc/val'
		const { wing, client } = await connect({ [VAL]: '70' })
		const source = new OscSubscriptionSource(client)
		source.start()
		const decoder = new ControlInputDecoder(() => undefined)
		decoder.setEncoderValue(VAL, ENCODER_CENTRE)
		const deltas: number[] = []
		source.on('value', (path, value) => {
			const input = decoder.decode(path, value)
			if (input?.type === 'rotate') deltas.push(input.delta)
		})
		wing.beforeGetReply = (path) => wing.sendEvent(path, { type: 'i', value: 70 })

		await client.get(VAL)
		await sleep(100)
		source.stop()
		expect(deltas).toEqual([6])
	})

	it('does not take a doubled Get reply for an encoder turn', async () => {
		const VAL = '/$ctl/user/1/1/enc/val'
		const { wing, client } = await connect({ [VAL]: '70' })
		const values: number[] = []
		const source = new OscSubscriptionSource(client)
		source.start()
		source.on('value', (_path, value) => values.push(value))
		wing.beforeGetReply = (path) =>
			wing.sendEvent(path, { type: 's', value: '70' }, { type: 'f', value: 70 / 127 }, { type: 'i', value: 70 })

		expect(await client.get(VAL)).toBe('70')
		await sleep(100)
		source.stop()
		expect(values).toEqual([])
	})

	it('resolves a Get with the ascii text even when a change of the same path arrives first', async () => {
		const SEL = '/$ctl/user/sel'
		const { wing, client } = await connect({ [SEL]: '3' })
		wing.beforeGetReply = (path) => wing.sendEvent(path, { type: 'i', value: 2 })
		expect(await client.get(SEL)).toBe('3')
	})

	it('reads the names of the children of a control, which depend on its mode', async () => {
		const BU = '/$ctl/user/1/1/bu'
		const { client } = await connect({ [`${BU}/mode`]: 'CHPAGE' })
		expect(await client.children(BU)).toEqual(['mode', 'name', '$fname', 'ch', 'pg'])
		client.set(`${BU}/mode`, 'SHOWCTL')
		expect(await client.children(BU)).toEqual(['mode', 'name', '$fname', 'action'])
	})

	it('sends the Sets lost in a short drop again in the order they were last sent', async () => {
		const BU = '/$ctl/user/1/1/bu'
		useSocketTime()
		wing = new FakeWing('ngc-full', { [`${BU}/mode`]: 'MIDICCT' })
		await wing.start()
		client = new WingOscClient({ host: '127.0.0.1', port: wing.port })
		client.start()
		await passTime(1500)
		wing.deaf = true
		client.set(`${BU}/val`, 126)
		client.set(`${BU}/mode`, 'MIDINT')
		client.set(`${BU}/val`, '9')
		await passTime(1000)
		wing.deaf = false
		await passTime(3000)
		const sets = wing.received.filter((m) => m.args.length > 0 && m.address.startsWith(BU))
		expect(sets.map((m) => m.address.slice(BU.length + 1))).toEqual(['mode', 'val'])
	})

	it('sends a Set lost in a short drop again, even if the network once delivered a reply twice', async () => {
		const NAME = '/$ctl/user/1/1/bu/name'
		useSocketTime()
		wing = new FakeWing('ngc-full')
		await wing.start()
		client = new WingOscClient({ host: '127.0.0.1', port: wing.port })
		client.start()
		await passTime(500)
		wing.identifyReplies = 2
		await passTime(1000)
		wing.identifyReplies = 1
		wing.deaf = true
		client.set(NAME, 'Go')
		await passTime(1000)
		wing.deaf = false
		await passTime(3000)
		expect(wing.setsTo(NAME)).toEqual(['Go'])
	})

	it('renews the Subscription at once after a short drop, which may have lost the renewal', async () => {
		useSocketTime()
		wing = new FakeWing('ngc-full')
		await wing.start()
		let renewals = 0
		wing.onSubscribe = () => renewals++
		client = new WingOscClient({ host: '127.0.0.1', port: wing.port })
		client.start()
		await passTime(500)
		const source = new OscSubscriptionSource(client)
		source.start()
		await passTime(6000)
		wing.deaf = true
		await passTime(3000)
		expect(renewals).toBe(1)
		wing.deaf = false
		await passTime(3500)
		source.stop()
		expect(renewals).toBe(2)
	})

	it('does not count a computer clock set forward as a lost console', async () => {
		useSocketTime()
		wing = new FakeWing('ngc-full')
		await wing.start()
		client = new WingOscClient({ host: '127.0.0.1', port: wing.port })
		let lost = false
		client.on('lost', () => (lost = true))
		client.start()
		await passTime(1500)
		expect(client.isConnected).toBe(true)
		vi.setSystemTime(Date.now() + 3600_000)
		await passTime(2000)
		expect(lost).toBe(false)
		wing.deaf = true
		await passTime(12000)
		expect(lost).toBe(true)
	})

	it('does not throw when a send fails after stop', async () => {
		const send = vi.spyOn(dgram.Socket.prototype, 'send').mockReturnValue(undefined)
		client = new WingOscClient({ host: '127.0.0.1' })
		client.start()
		await waitFor(() => send.mock.calls.length > 0)
		const sent = send.mock.calls[0].at(-1) as unknown as (error: Error) => void
		send.mockRestore()
		client.stop()
		expect(() => sent(new Error('getaddrinfo ENOTFOUND'))).not.toThrow()
	})

	it('reconnects when a different console answers at the same address', async () => {
		wing = new FakeWing('wing-compact', {}, 'S1')
		await wing.start()
		const port = wing.port
		client = new WingOscClient({ host: '127.0.0.1', port })
		const events: string[] = []
		client.on('connected', (info) => events.push(`connected ${info.model}/${info.serial}`))
		client.on('lost', () => events.push('lost'))
		client.start()
		await waitFor(() => client?.isConnected === true)

		wing.stop()
		wing = new FakeWing('ngc-full', {}, 'S2')
		await wing.start(port)
		await waitFor(() => client?.info?.serial === 'S2', 5000)
		expect(events).toEqual(['connected compact/S1', 'lost', 'connected full/S2'])
	}, 10000)
})
