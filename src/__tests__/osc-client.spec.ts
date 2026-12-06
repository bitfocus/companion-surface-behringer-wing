import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { WingOscClient } from '../wing/osc-client.js'
import { FakeWing } from './fake-wing.js'

async function waitFor(check: () => boolean, timeout = 3000): Promise<void> {
	const start = performance.now()
	while (!check()) {
		if (performance.now() - start > timeout) throw new Error('Timed out')
		await new Promise((r) => setTimeout(r, 10))
	}
}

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

	it('resolves a Get with the ascii text even when a change of the same path arrives first', async () => {
		const SEL = '/$ctl/user/sel'
		const { wing, client } = await connect({ [SEL]: '3' })
		wing.beforeGetReply = (path) => wing.sendEvent(path, { type: 'i', value: 2 })
		expect(await client.get(SEL)).toBe('3')
	})
})
