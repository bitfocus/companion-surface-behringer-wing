import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WingConsole } from '../console.js'
import type { TakeBack } from '../takeback.js'
import { DEFAULT_CONNECTION_CONFIG } from '../config.js'
import { OscSubscriptionSource } from '../events/osc-subscription.js'
import type { View } from '../wing/banks.js'
import { compactBankValues, fakeInitialValues, FakeWing } from './fake-wing.js'

async function waitFor(check: () => boolean, timeout = 3000): Promise<void> {
	const start = performance.now()
	while (!check()) {
		if (performance.now() - start > timeout) throw new Error('Timed out')
		await new Promise((r) => setTimeout(r, 10))
	}
}

const opts = { names: true, colors: true }
const go = { text: 'Go', color: '#ff0000' }
const empty = { text: '', color: '#000000' }

describe('WingConsole on a fake full WING: takes over and gives back', () => {
	let wing: FakeWing
	let console_: WingConsole
	let views: View[]

	async function connect(extra: Record<string, string> = {}, config: Partial<typeof DEFAULT_CONNECTION_CONFIG> = {}) {
		wing = new FakeWing('ngc-full', { ...fakeInitialValues('ngc-full'), ...extra })
		await wing.start()
		let ready: View[] | null = null
		console_ = new WingConsole(
			{ ...DEFAULT_CONNECTION_CONFIG, address: '127.0.0.1', oscPort: wing.port, views: ['1'], ...config },
			(_config, client) => new OscSubscriptionSource(client),
		)
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await waitFor(() => ready !== null && wing.holder !== null)
		views = ready!
	}

	afterEach(async () => {
		vi.useRealTimers()
		await console_.stop()
		wing.stop()
	})

	it('gives back a control whose original was itself MIDI CC push (its channel, CC and name)', async () => {
		await connect({
			'/$ctl/user/1/1/bu/mode': 'MIDICCP',
			'/$ctl/user/1/1/bu/ch': '3',
			'/$ctl/user/1/1/bu/cc': '40',
			'/$ctl/user/1/1/bu/val': '100',
			'/$ctl/user/1/1/bu/name': 'Fog',
		})
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		console_.draw(layer1, 1, 'bu', empty, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/col') === '3')
		await new Promise((r) => setTimeout(r, 100))
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Fog')
		expect(wing.values.get('/$ctl/user/1/1/bu/ch')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/bu/cc')).toBe('40')
		expect(wing.values.get('/$ctl/user/1/1/bu/val')).toBe('100')
	})

	it('reads an original mode again when the reply to its Get is lost', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		// The fake does not answer a path it does not know: the first reply is lost, the next one comes
		wing.values.delete('/$ctl/user/1/1/bu/mode')
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.received.some((m) => m.address === '/$ctl/user/1/1/bu/mode' && m.args.length === 0))
		wing.values.set('/$ctl/user/1/1/bu/mode', 'MUTE')
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go', 4000)
		console_.draw(layer1, 1, 'bu', empty, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/mode') === 'MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
	})

	it('leaves a control to the engineer while its original mode cannot be read, and tries again on the next draw', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		wing.values.delete('/$ctl/user/1/1/bu/mode')
		console_.draw(layer1, 1, 'bu', go, opts)
		await new Promise((r) => setTimeout(r, 2500))
		console_.draw(layer1, 1, 'bu', go, opts)
		await new Promise((r) => setTimeout(r, 2500))
		expect(wing.setsTo('/$ctl/user/1/1/bu/mode')).toEqual([])
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
		wing.values.set('/$ctl/user/1/1/bu/mode', 'MUTE')
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		console_.draw(layer1, 1, 'bu', empty, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/mode') === 'MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
	}, 10000)

	it("keeps the console's value when an original cannot be read at all", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		wing.values.delete('/$ctl/user/1/1/bu/name')
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go', 4000)
		wing.received.length = 0
		console_.draw(layer1, 1, 'bu', empty, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/mode') === 'MUTE')
		await new Promise((r) => setTimeout(r, 100))
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(wing.setsTo('/$ctl/user/1/1/bu/name')).toEqual([])
	})

	it('stops defending its label once "Write button text as WING labels" is off', async () => {
		await connect()
		const takenBack: TakeBack[] = []
		console_.on('takenBack', (t) => takenBack.push(t))
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		// The user unticks the label setting; Companion redraws the button
		console_.draw(layer1, 1, 'bu', go, { names: false, colors: true })
		await new Promise((r) => setTimeout(r, 50))
		// The engineer now names the control; Companion no longer writes labels, so this is not Companion's to undo
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Talk')
		await new Promise((r) => setTimeout(r, 300))
		expect(takenBack).toEqual([])
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Talk')
	})

	it('stops defending its colour once "Write button colours to the WING" is off', async () => {
		await connect()
		const takenBack: TakeBack[] = []
		console_.on('takenBack', (t) => takenBack.push(t))
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/col') === '9')
		console_.draw(layer1, 1, 'bu', go, { names: true, colors: false })
		await new Promise((r) => setTimeout(r, 50))
		wing.consoleSet('/$ctl/user/1/1/col', '5')
		await new Promise((r) => setTimeout(r, 300))
		expect(takenBack).toEqual([])
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
	})

	it('takes a control back again when the engineer repeats the same edit within 2 s', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true })
		await connect()
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/mode') === 'MIDICCP')
		await new Promise((r) => setTimeout(r, 200))
		// The engineer insists: sets TAP again a moment later
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		await new Promise((r) => setTimeout(r, 300))
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
	})
})

describe('WingConsole on a fake Compact: takes over only used buttons', () => {
	let wing: FakeWing
	let console_: WingConsole
	let views: View[]

	beforeEach(async () => {
		wing = new FakeWing('wing-compact', {
			...compactBankValues('U1'),
			...compactBankValues('U2'),
			...compactBankValues('U3'),
			...compactBankValues('U4'),
			'/$ctl/cfg/cscmode': 'USER',
		})
		await wing.start()
		let ready: View[] | null = null
		console_ = new WingConsole(
			{
				...DEFAULT_CONNECTION_CONFIG,
				model: 'compact',
				address: '127.0.0.1',
				oscPort: wing.port,
				views: ['U'],
				compactWingPage: false,
				compactOnlyUsed: true,
			},
			(_config, client) => new OscSubscriptionSource(client),
		)
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await waitFor(() => ready !== null)
		views = ready!
	})

	afterEach(async () => {
		await console_.stop()
		wing.stop()
	})

	it('keeps its buttons when Companion blanks the surface and a live setting then changes', async () => {
		const u1 = views[0].banks[0]
		console_.draw(u1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/U1/1/bu/name') === 'Go')
		console_.blank()
		await waitFor(() => wing.values.get('/$ctl/user/U1/1/led') === '0')
		// Any live setting change (here Wrap around) reconciles the takeovers
		console_.updateConfig({ ...console_.config, compactWrap: !console_.config.compactWrap })
		await new Promise((r) => setTimeout(r, 200))
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Go')
	})
})

describe('WingConsole: takeover edge cases', () => {
	let wing: FakeWing
	let console_: WingConsole
	let views: View[]

	async function connect(
		initial: Record<string, string> = fakeInitialValues('ngc-full'),
		config: Partial<typeof DEFAULT_CONNECTION_CONFIG> = {},
	) {
		wing = new FakeWing(config.model === 'compact' ? 'wing-compact' : 'ngc-full', initial)
		await wing.start()
		let ready: View[] | null = null
		console_ = new WingConsole(
			{ ...DEFAULT_CONNECTION_CONFIG, address: '127.0.0.1', oscPort: wing.port, views: ['1'], ...config },
			(_config, client) => new OscSubscriptionSource(client),
		)
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await waitFor(() => ready !== null && wing.holder !== null)
		views = ready!
	}

	afterEach(async () => {
		vi.useRealTimers()
		await console_.stop()
		wing.stop()
	})

	it("keeps the engineer's label edited while the takeover is being written", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		// The engineer renames the control just as Companion takes it over: after the originals were read
		wing.onChange = (path, value, source) => {
			if (source === 'remote' && path === '/$ctl/user/1/1/bu/mode' && value === 'MIDICCP') {
				wing.onChange = null
				wing.consoleSet('/$ctl/user/1/1/bu/name', 'Talk')
			}
		}
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/led') === '1')
		await new Promise((r) => setTimeout(r, 300))
		console_.draw(layer1, 1, 'bu', empty, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/mode') === 'MUTE')
		await new Promise((r) => setTimeout(r, 100))
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Talk')
	})

	it('starts no timers once stopped during the start', async () => {
		const initial = fakeInitialValues('ngc-full')
		// The layer read at the end of the start takes its full timeout
		delete initial['/$ctl/user/sel']
		wing = new FakeWing('ngc-full', initial)
		await wing.start()
		console_ = new WingConsole(
			{ ...DEFAULT_CONNECTION_CONFIG, address: '127.0.0.1', oscPort: wing.port, views: ['1'] },
			(_config, client) => new OscSubscriptionSource(client),
		)
		const intervals: unknown[] = []
		const realSetInterval = globalThis.setInterval
		const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms: number) => {
			const t = realSetInterval(fn, ms)
			intervals.push(t)
			return t
		}) as typeof setInterval)
		console_.start()
		await waitFor(() => wing.holder !== null)
		const before = intervals.length
		await console_.stop()
		await new Promise((r) => setTimeout(r, 1500))
		spy.mockRestore()
		const leaked = intervals.slice(before)
		for (const t of leaked) clearInterval(t as NodeJS.Timeout)
		expect(leaked).toHaveLength(0)
	})

	it("with labels and colours off, giving back keeps the engineer's later label and colour", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		const off = { names: false, colors: false }
		console_.draw(layer1, 1, 'bu', go, off)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/mode') === 'MIDICCP')
		// Companion writes neither, so the engineer may change both while Companion uses the button
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Talk')
		wing.consoleSet('/$ctl/user/1/1/col', '5')
		await new Promise((r) => setTimeout(r, 300))
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Talk')
		console_.draw(layer1, 1, 'bu', empty, off)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/mode') === 'MUTE')
		await new Promise((r) => setTimeout(r, 100))
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Talk')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
	})

	it("closing restores an engineer's own MIDI CC control: its name, channel and CC", async () => {
		await connect({
			...fakeInitialValues('ngc-full'),
			'/$ctl/user/1/1/bu/mode': 'MIDICCP',
			'/$ctl/user/1/1/bu/name': 'DAW PLAY',
			'/$ctl/user/1/1/bu/ch': '3',
			'/$ctl/user/1/1/bu/cc': '20',
		})
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		await console_.stop()
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('DAW PLAY')
		expect(wing.values.get('/$ctl/user/1/1/bu/ch')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/bu/cc')).toBe('20')
	})

	it("closing keeps the engineer's name and LED on a control taken over without labels or colours", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		// As the start scan takes over a layer that is not shown
		console_.draw(layer1, 1, 'bu', go, { names: false, colors: false })
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/mode') === 'MIDICCP')
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Mine')
		wing.consoleSet('/$ctl/user/1/1/led', '1')
		await new Promise((r) => setTimeout(r, 300))
		await console_.stop()
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Mine')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
	})

	it('two snapshot recalls in quick succession: the button is taken back both times', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		// Both snapshots keep the engineer's SOF on the button
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'SOF')
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Snap A')
		await new Promise((r) => setTimeout(r, 30))
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'SOF')
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Snap B')
		await new Promise((r) => setTimeout(r, 1000))
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
	})

	it("an engineer's LED change during a warning is kept: close restores it", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		// Right after the blink turns the LED off, a recall turns it on and changes the colour
		wing.onChange = (path, value, source) => {
			if (source === 'remote' && path === '/$ctl/user/1/1/led' && value === '0') {
				wing.onChange = null
				wing.consoleSet('/$ctl/user/1/1/led', '1')
				wing.consoleSet('/$ctl/user/1/1/col', '10')
			}
		}
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		await waitFor(() => wing.onChange === null)
		await new Promise((r) => setTimeout(r, 200))
		await console_.stop()
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('10')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
	})

	it('an edit made while the start still reads originals is kept on close', async () => {
		wing = new FakeWing('wing-compact', {
			...fakeInitialValues('wing-compact'),
			'/$ctl/cfg/cscmode': 'USER',
			// A MIDI mode: its takeover also reads ch, cc, note and val, and the missing ones time out
			'/$ctl/user/U1/1/bu/mode': 'MIDINP',
		})
		await wing.start()
		let ready = false
		console_ = new WingConsole(
			{
				...DEFAULT_CONNECTION_CONFIG,
				model: 'compact',
				address: '127.0.0.1',
				oscPort: wing.port,
				views: ['U', 'D'],
				compactWingPage: false,
			},
			(_config, client) => new OscSubscriptionSource(client),
		)
		console_.on('ready', () => (ready = true))
		console_.start()
		await new Promise((r) => setTimeout(r, 300))
		expect(ready).toBe(false)
		wing.values.set('/$ctl/user/D2/1/bu/name', 'Mine')
		await waitFor(() => ready, 5000)
		await console_.stop()
		expect(wing.values.get('/$ctl/user/D2/1/bu/name')).toBe('Mine')
	})

	it('takes nothing over once it is stopping: leaving the WING page during the restore', async () => {
		await connect(
			{ ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' },
			{ model: 'compact', views: ['U'], compactWingPage: true },
		)
		await new Promise((r) => setTimeout(r, 100))
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
		const stopping = console_.stop()
		// A late draw moves the surface off the WING page while the connection closes
		console_.setWingPages([])
		await stopping
		await new Promise((r) => setTimeout(r, 300))
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
	})

	it('takes nothing over once it is stopping: a live setting change during the restore', async () => {
		await connect(
			{ ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' },
			{ model: 'compact', views: ['U'], compactWingPage: false, compactOnlyUsed: true },
		)
		await new Promise((r) => setTimeout(r, 100))
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
		const stopping = console_.stop()
		console_.updateConfig({ ...console_.config, compactOnlyUsed: false })
		await stopping
		await new Promise((r) => setTimeout(r, 300))
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
	})

	it("a blank leaves the WING's colour alone when Write button colours is off", async () => {
		await connect()
		await waitFor(() => console_.activeView === 0)
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', go, { names: true, colors: false })
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		console_.blank()
		await new Promise((r) => setTimeout(r, 200))
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
		expect(wing.setsTo('/$ctl/user/1/1/col')).toEqual([])
	})

	it('a label the WING does not keep warns once, not again on every later redraw', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true })
		await connect()
		const takenBack: TakeBack[] = []
		console_.on('takenBack', (t) => takenBack.push(t))
		// The WING stores labels in capitals (made up), and reports the change
		wing.onChange = (path, value, source) => {
			if (source === 'remote' && path.endsWith('/name') && value !== value.toUpperCase()) {
				setTimeout(() => wing.consoleSet(path, value.toUpperCase()), 5)
			}
		}
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', go, opts)
		await new Promise((r) => setTimeout(r, 500))
		await vi.advanceTimersByTimeAsync(6100)
		await new Promise((r) => setTimeout(r, 500))
		await vi.advanceTimersByTimeAsync(6100)
		await new Promise((r) => setTimeout(r, 500))
		const settled = takenBack.length
		// Later, Companion redraws the same button (a feedback changed)
		console_.draw(layer1, 1, 'bu', { ...go }, opts)
		await new Promise((r) => setTimeout(r, 500))
		expect(takenBack.length).toBe(settled)
	})
})
