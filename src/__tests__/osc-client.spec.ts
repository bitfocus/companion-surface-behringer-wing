import dgram from 'node:dgram'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { WingOscClient } from '../wing/osc-client.js'
import { OscSubscriptionSource } from '../events/osc-subscription.js'
import { ControlInputDecoder, ENCODER_CENTRE } from '../events/decoder.js'
import { FakeWing } from './fake-wing.js'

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
