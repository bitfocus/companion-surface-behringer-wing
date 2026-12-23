import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONNECTION_CONFIG } from '../config.js'
import { WingConsole } from '../console.js'
import type { ControlInput } from '../events/decoder.js'
import { NativeEventSource } from '../events/native/index.js'
import { WingLink } from '../wing/link.js'
import { OscAdapter } from '../wing/osc-adapter.js'
import { compactBankValues, FakeWing } from './fake-wing.js'
import { FakeNativeWing } from './fake-native-wing.js'
import { passTime, useSocketTime } from './socket-time.js'

const BUTTON = '/$ctl/user/U1/1/bu'
const VAL = `${BUTTON}/val`
const REQUESTS_TO_RESOLVE = VAL.split('/').length - 1
const realTimeout = globalThis.setTimeout

async function waitFor(check: () => boolean, timeout = 3000): Promise<void> {
	const start = performance.now()
	while (!check()) {
		if (performance.now() - start > timeout) throw new Error('Timed out')
		await new Promise((r) => realTimeout(r, 5))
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

describe('the native source once the console answers again', () => {
	const MIN_DELAY_MS = 1000
	let native: FakeNativeWing
	let source: NativeEventSource
	let values: number[]
	let drops: number

	async function expectReports(): Promise<void> {
		await waitFor(() => source.resolvedIds.has(VAL))
		values.length = 0
		native.report(VAL, 127)
		await waitFor(() => values.length > 0)
		expect(values).toEqual([127])
	}

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
		native = new FakeNativeWing([VAL])
		await native.start()
		source = new NativeEventSource({ host: '127.0.0.1', port: native.port, reconnectMinMs: MIN_DELAY_MS })
		values = []
		drops = 0
		source.on('value', (_path, value) => values.push(value))
		source.start()
		source.setWatchedPaths([VAL])
		await expectReports()
		source.on('interrupted', () => drops++)
	})

	afterEach(async () => {
		vi.useRealTimers()
		source.stop()
		await native.stop()
	})

	it('connects without waiting for the delay', async () => {
		const port = native.port
		await native.stop()
		await waitFor(() => drops === 1)
		await native.start(port)
		source.recover()
		await expectReports()
		expect(native.connections).toBe(2)
	})

	it('replaces a connection that the console does not know any more', async () => {
		native.losePower()
		source.recover()
		await vi.advanceTimersByTimeAsync(3000)
		await waitFor(() => drops === 1)
		await vi.advanceTimersByTimeAsync(MIN_DELAY_MS)
		await expectReports()
		expect(native.connections).toBe(2)
	})

	it('keeps a connection on which the console still answers', async () => {
		source.recover()
		await waitFor(() => native.requests > REQUESTS_TO_RESOLVE)
		// Arrives after the answer
		await expectReports()
		await vi.advanceTimersByTimeAsync(20000)
		await expectReports()
		expect(drops).toBe(0)
		expect(native.connections).toBe(1)
	})

	it('waits longer after each try while the console closes every connection at once', async () => {
		native.closesAtOnce = true
		native.dropConnections()
		await waitFor(() => drops === 1)
		source.recover()
		await waitFor(() => drops === 2)
		for (const [i, delay] of [1, 2, 4].map((factor) => factor * MIN_DELAY_MS).entries()) {
			await vi.advanceTimersByTimeAsync(delay - 1)
			expect(native.connections).toBe(2 + i)
			await vi.advanceTimersByTimeAsync(1)
			await waitFor(() => drops === 3 + i)
			expect(native.connections).toBe(3 + i)
		}
	})
})

describe('OscAdapter when the console answers again', () => {
	it.each([
		['a short drop', 4000, 0],
		['a long drop', 12000, 1],
	])('lets the source recover once after the console was lost: %s', async (_name, ms, recoveries) => {
		useSocketTime()
		const wing = new FakeWing('wing-compact')
		await wing.start()
		const source = new NativeEventSource({ host: '127.0.0.1' })
		vi.spyOn(source, 'start').mockReturnValue(undefined)
		const recover = vi.spyOn(source, 'recover').mockReturnValue(undefined)
		const adapter = new OscAdapter({ host: '127.0.0.1', port: wing.port }, () => source)
		adapter.start()
		await passTime(500)
		adapter.listen([VAL])
		wing.deaf = true
		await passTime(ms)
		wing.deaf = false
		await passTime(3000)
		adapter.stop()
		vi.useRealTimers()
		wing.stop()
		expect(recover).toHaveBeenCalledTimes(recoveries)
	})
})
