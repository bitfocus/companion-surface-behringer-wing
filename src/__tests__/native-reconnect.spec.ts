import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_CONNECTION_CONFIG } from '../config.js'
import { WingConsole } from '../console.js'
import type { ControlInput } from '../events/decoder.js'
import { NativeEventSource } from '../events/native/index.js'
import { WingLink } from '../wing/link.js'
import { OscAdapter } from '../wing/osc-adapter.js'
import { compactBankValues, FakeWing } from './fake-wing.js'
import { FakeNativeWing } from './fake-native-wing.js'

const BUTTON = '/$ctl/user/U1/1/bu'
const VAL = `${BUTTON}/val`

async function waitFor(check: () => boolean, timeout = 3000): Promise<void> {
	const start = performance.now()
	while (!check()) {
		if (performance.now() - start > timeout) throw new Error('Timed out')
		await new Promise((r) => setTimeout(r, 5))
	}
}

const sleep = async (ms: number) => new Promise((r) => setTimeout(r, ms))

function compactValues(): Record<string, string> {
	const values = { '/$ctl/cfg/cscmode': 'USER' }
	for (const bank of ['U1', 'U2', 'U3', 'U4']) Object.assign(values, compactBankValues(bank))
	return values
}

beforeAll(() => {
	globalThis.SURFACE_LOGGER = () => undefined
})

describe('a button held while the native connection drops', () => {
	let wing: FakeWing
	let native: FakeNativeWing
	let source: NativeEventSource
	let console_: WingConsole
	let inputs: string[]

	function setVal(value: number): void {
		wing.values.set(VAL, String(value))
		native.report(VAL, value)
	}

	beforeEach(async () => {
		wing = new FakeWing('wing-compact', compactValues())
		await wing.start()
		const vals = [...wing.values.keys()].filter((p) => p.endsWith('/mode')).map((p) => p.replace(/mode$/, 'val'))
		native = new FakeNativeWing([...wing.values.keys(), ...vals])
		await native.start()
		const adapter = new OscAdapter({ host: '127.0.0.1', port: wing.port }, () => {
			source = new NativeEventSource({ host: '127.0.0.1', port: native.port, reconnectMinMs: 50 })
			return source
		})
		console_ = new WingConsole(
			{ ...DEFAULT_CONNECTION_CONFIG, model: 'compact', views: ['U'], compactWingPage: false },
			new WingLink(adapter),
		)
		inputs = []
		console_.attach({ onInput: (input: ControlInput) => inputs.push(input.type) })
		console_.start()
		await waitFor(() => source?.resolvedIds.has(VAL))
		setVal(127)
		await waitFor(() => inputs.length === 1)
	})

	afterEach(async () => {
		await console_.stop()
		await native.stop()
		wing.stop()
	})

	it('is released once when let go before the reports come again, and its next press counts', async () => {
		native.holdsReplies = true
		native.dropConnections()
		await waitFor(() => native.connections === 2)
		await sleep(50)
		expect(inputs).toEqual(['down'])
		setVal(0)
		native.releaseReplies()
		await waitFor(() => inputs.length === 2)
		await waitFor(() => source.resolvedIds.has(VAL))
		await sleep(50)
		expect(inputs).toEqual(['down', 'up'])
		setVal(127)
		setVal(0)
		await waitFor(() => inputs.length === 4)
		expect(inputs).toEqual(['down', 'up', 'down', 'up'])
	})

	it('stays down when still held, and is released once when let go', async () => {
		native.dropConnections()
		await waitFor(() => native.connections === 2)
		await waitFor(() => source.resolvedIds.has(VAL))
		await sleep(50)
		expect(inputs).toEqual(['down'])
		setVal(0)
		await waitFor(() => inputs.length === 2)
		await sleep(50)
		expect(inputs).toEqual(['down', 'up'])
	})

	it('is released even while the console refuses the native connection', async () => {
		await native.stop()
		await sleep(20)
		setVal(0)
		await waitFor(() => inputs.length === 2)
		expect(inputs).toEqual(['down', 'up'])
	})
})
