import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WingConsole } from '../console.js'
import type { TakeBack } from '../ownership/ownership.js'
import { DEFAULT_CONNECTION_CONFIG } from '../config.js'
import type { View } from '../wing/banks.js'
import { compactBankValues, fakeInitialValues } from './fake-wing.js'
import { SimulatedWing } from './simulated-wing.js'
import {
	during,
	elapse,
	simulatedConsole,
	useSimulatedTime,
	type SimulatedAdapter,
	type SimulatedAdapterOptions,
} from './simulated-adapter.js'

const opts = { names: true, colors: true }
const go = { text: 'Go', color: '#ff0000' }
const empty = { text: '', color: '#000000' }

async function stop(console_: WingConsole): Promise<void> {
	await during(console_.stop())
}

describe('WingConsole on a simulated full WING: takes over and gives back', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let adapter: SimulatedAdapter
	let views: View[]

	async function connect(extra: Record<string, string> = {}, config: Partial<typeof DEFAULT_CONNECTION_CONFIG> = {}) {
		useSimulatedTime()
		wing = new SimulatedWing('ngc-full', { ...fakeInitialValues('ngc-full'), ...extra })
		let ready: View[] | null = null
		;({ console_, adapter } = simulatedConsole(wing, { ...DEFAULT_CONNECTION_CONFIG, views: ['1'], ...config }))
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await elapse(100)
		expect(ready).not.toBeNull()
		expect(adapter.isListening).toBe(true)
		views = ready!
	}

	afterEach(async () => {
		await stop(console_)
		vi.useRealTimers()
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
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		// Its note is read too, and the simulated WING has none: that read times out
		await elapse(1100)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Fog')
		expect(wing.values.get('/$ctl/user/1/1/bu/ch')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/bu/cc')).toBe('40')
		expect(wing.values.get('/$ctl/user/1/1/bu/val')).toBe('100')
	})

	it('reads an original mode again when the reply to its Get is lost', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		// The simulated WING does not answer a path it does not know: the first reply is lost, the next one comes
		wing.values.delete('/$ctl/user/1/1/bu/mode')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(10)
		expect(wing.received.some((m) => m.address === '/$ctl/user/1/1/bu/mode' && m.args.length === 0)).toBe(true)
		wing.values.set('/$ctl/user/1/1/bu/mode', 'MUTE')
		await elapse(4000)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
	})

	it('leaves a control to the engineer while its original mode cannot be read, and tries again on the next draw', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		wing.values.delete('/$ctl/user/1/1/bu/mode')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(2500)
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(2500)
		expect(wing.setsTo('/$ctl/user/1/1/bu/mode')).toEqual([])
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
		wing.values.set('/$ctl/user/1/1/bu/mode', 'MUTE')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
	})

	it("keeps the console's value when an original cannot be read at all", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		wing.values.delete('/$ctl/user/1/1/bu/name')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(4000)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		wing.received.length = 0
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(wing.setsTo('/$ctl/user/1/1/bu/name')).toEqual([])
	})

	it('stops defending its colour once "Write button colours to the WING" is off', async () => {
		await connect()
		const takenBack: TakeBack[] = []
		console_.on('takenBack', (t) => takenBack.push(t))
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, { names: true, colors: false })
		await elapse(50)
		wing.consoleSet('/$ctl/user/1/1/col', '5')
		await elapse(300)
		expect(takenBack).toEqual([])
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
	})

	it('takes a control back again when the engineer repeats the same edit within 2 s', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		await elapse(200)
		// The engineer insists: sets TAP again a moment later
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		await elapse(300)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
	})
})

describe('WingConsole on a simulated Compact: takes over only used buttons', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let views: View[]

	beforeEach(async () => {
		useSimulatedTime()
		wing = new SimulatedWing('wing-compact', {
			...compactBankValues('U1'),
			...compactBankValues('U2'),
			...compactBankValues('U3'),
			...compactBankValues('U4'),
			'/$ctl/cfg/cscmode': 'USER',
		})
		let ready: View[] | null = null
		;({ console_ } = simulatedConsole(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			model: 'compact',
			views: ['U'],
			compactWingPage: false,
			compactOnlyUsed: true,
		}))
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await elapse(100)
		expect(ready).not.toBeNull()
		views = ready!
	})

	afterEach(async () => {
		await stop(console_)
		vi.useRealTimers()
	})

	it('keeps its buttons when Companion blanks the surface and a live setting then changes', async () => {
		const u1 = views[0].banks[0]
		console_.controls.draw({ bank: u1, column: 1, part: 'bu' }, go, opts)
		await elapse(100)
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Go')
		console_.controls.blank(console_.activeView)
		await elapse(100)
		expect(wing.values.get('/$ctl/user/U1/1/led')).toBe('0')
		// Any live setting change (here Wrap around) reconciles the takeovers
		console_.updateConfig({ ...console_.config, compactWrap: !console_.config.compactWrap })
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Go')
	})
})

describe('WingConsole: takeover edge cases', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let adapter: SimulatedAdapter
	let views: View[]

	async function connect(
		initial: Record<string, string> = fakeInitialValues('ngc-full'),
		config: Partial<typeof DEFAULT_CONNECTION_CONFIG> = {},
		options: SimulatedAdapterOptions = {},
	) {
		wing = new SimulatedWing(config.model === 'compact' ? 'wing-compact' : 'ngc-full', initial)
		let ready: View[] | null = null
		;({ console_, adapter } = simulatedConsole(
			wing,
			{ ...DEFAULT_CONNECTION_CONFIG, views: ['1'], ...config },
			options,
		))
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await elapse(100)
		expect(ready).not.toBeNull()
		expect(adapter.isListening).toBe(true)
		views = ready!
	}

	beforeEach(() => useSimulatedTime())

	afterEach(async () => {
		await stop(console_)
		vi.useRealTimers()
	})

	it("keeps the engineer's label edited while the takeover is being written", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		// The engineer renames the control just as Companion takes it over: after the originals were read
		wing.onChange = (path, value, source) => {
			if (source === 'remote' && path === '/$ctl/user/1/1/bu/mode' && value === 'MIDICCP') {
				wing.onChange = null
				setTimeout(() => wing.consoleSet('/$ctl/user/1/1/bu/name', 'Talk'), 0)
			}
		}
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
		await elapse(300)
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Talk')
	})

	it('does not keep a late report of a label of ours as the original', async () => {
		await connect(undefined, {}, { semantics: 'subscription' })
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(1000)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		// Our label reported once more after the echo window, just as Companion draws the next one
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Go')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { ...go, text: 'Stop' }, opts)
		await elapse(300)
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
	})

	it('starts no timers once stopped during the start', async () => {
		const initial = fakeInitialValues('ngc-full')
		// The layer read at the end of the start takes its full timeout
		delete initial['/$ctl/user/sel']
		wing = new SimulatedWing('ngc-full', initial)
		;({ console_, adapter } = simulatedConsole(wing, { ...DEFAULT_CONNECTION_CONFIG, views: ['1'] }))
		console_.start()
		await elapse(50)
		expect(adapter.isListening).toBe(true)
		await stop(console_)
		await elapse(1500)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("with labels and colours off, giving back keeps the engineer's later label and colour", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		const off = { names: false, colors: false }
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, off)
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		// Companion writes neither, so the engineer may change both while Companion uses the button
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Talk')
		wing.consoleSet('/$ctl/user/1/1/col', '5')
		await elapse(300)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Talk')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, off)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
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
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(1100)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		await stop(console_)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('DAW PLAY')
		expect(wing.values.get('/$ctl/user/1/1/bu/ch')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/bu/cc')).toBe('20')
	})

	it("closing keeps the engineer's name and LED on a control taken over without labels or colours", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		// As the start scan takes over a layer that is not shown
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, { names: false, colors: false })
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Mine')
		wing.consoleSet('/$ctl/user/1/1/led', '1')
		await elapse(300)
		await stop(console_)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Mine')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
	})

	it('two snapshot recalls in quick succession: the button is taken back both times', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		// Both snapshots keep the engineer's SOF on the button
		wing.recall({ '/$ctl/user/1/1/bu/mode': 'SOF', '/$ctl/user/1/1/bu/name': 'Snap A' })
		await elapse(30)
		wing.recall({ '/$ctl/user/1/1/bu/mode': 'SOF', '/$ctl/user/1/1/bu/name': 'Snap B' })
		await elapse(1000)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
	})

	it.each([
		['its column goes back to the engineer', false, '3'],
		['its column stays with the button still used', true, '9'],
	])('a button emptied while it is taken back shows no warning: %s', async (_name, lowerUsed, col) => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		if (lowerUsed) console_.controls.draw({ bank: layer1, column: 1, part: 'bd' }, go, opts)
		await elapse(400)
		// The take-back reads the recalled MIDI settings; the button is emptied before the reply
		wing.beforeGetReply = (path) => {
			if (path !== '/$ctl/user/1/1/bu/note') return
			wing.beforeGetReply = null
			console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		}
		wing.recall({ '/$ctl/user/1/1/bu/mode': 'MIDINP', '/$ctl/user/1/1/bu/note': '40' })
		await elapse(100)
		expect(wing.beforeGetReply).toBeNull()
		const ledSets = wing.setsTo('/$ctl/user/1/1/led').length
		await elapse(2000)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDINP')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe(col)
		expect(wing.setsTo('/$ctl/user/1/1/led')).toHaveLength(ledSets)
	})

	it("an edit while Write button colours is off does not make Companion's colour the original", async () => {
		await connect()
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' } as const
		console_.controls.draw(button, go, opts)
		await elapse(400)
		console_.controls.draw(button, go, { names: true, colors: false })
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		await elapse(8000)
		console_.controls.draw(button, go, opts)
		await elapse(400)
		await stop(console_)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('TAP')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
	})

	it('with Write button colours off, a button emptied during its warning leaves no red behind', async () => {
		await connect()
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' } as const
		const off = { names: true, colors: false }
		console_.controls.draw(button, go, off)
		await elapse(400)
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		await elapse(500)
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		console_.controls.draw(button, empty, off)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('TAP')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
	})

	it('a layer not shown yet that is given back during a warning shows no COMPANION or red', async () => {
		await connect()
		const upper = { bank: views[0].banks[0], column: 1, part: 'bu' } as const
		const lower = { ...upper, part: 'bd' } as const
		for (const button of [upper, lower]) console_.controls.draw(button, go, { names: false, colors: false })
		await elapse(400)
		wing.recall({
			'/$ctl/user/1/1/bu/mode': 'SOF',
			'/$ctl/user/1/1/bu/name': 'Snap',
			'/$ctl/user/1/1/bd/mode': 'TAP',
			'/$ctl/user/1/1/col': '5',
		})
		await elapse(500)
		expect(wing.values.get('/$ctl/user/1/1/bd/name')).toBe('COMPANION')
		console_.controls.setEngineerViews([0])
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Snap')
		expect(wing.values.get('/$ctl/user/1/1/bd/name')).not.toBe('COMPANION')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
	})

	it('keeps a recalled name and colour that Companion draws over while the check still reads', async () => {
		await connect()
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' } as const
		console_.controls.draw(button, go, opts)
		await elapse(4000)
		// The reply for the LED is lost, so the check waits a second for it
		wing.values.delete('/$ctl/user/1/1/led')
		wing.recall({ '/$ctl/user/1/1/bu/name': 'Snap', '/$ctl/user/1/1/col': '5' })
		await elapse(30)
		console_.controls.draw(button, { text: 'Next', color: '#00ff00' }, opts)
		wing.values.set('/$ctl/user/1/1/led', '1')
		await elapse(3000)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Next')
		await stop(console_)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Snap')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
	})

	it("an engineer's LED change during a warning is kept: close restores it", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		// Right after the blink turns the LED off, a recall turns it on and changes the colour
		wing.onChange = (path, value, source) => {
			if (source === 'remote' && path === '/$ctl/user/1/1/led' && value === '0') {
				wing.onChange = null
				wing.recall({ '/$ctl/user/1/1/led': '1', '/$ctl/user/1/1/col': '10' })
			}
		}
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		await elapse(1000)
		expect(wing.onChange).toBeNull()
		await stop(console_)
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('10')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
	})

	it('an edit made while the start still reads originals is kept on close', async () => {
		wing = new SimulatedWing('wing-compact', {
			...fakeInitialValues('wing-compact'),
			'/$ctl/cfg/cscmode': 'USER',
			// A MIDI mode: its takeover also reads ch, cc, note and val, and the missing ones time out
			'/$ctl/user/U1/1/bu/mode': 'MIDINP',
		})
		let ready = false
		;({ console_ } = simulatedConsole(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			model: 'compact',
			views: ['U'],
			compactWingPage: false,
		}))
		console_.on('ready', () => (ready = true))
		console_.start()
		await elapse(300)
		expect(ready).toBe(false)
		wing.values.set('/$ctl/user/U2/1/bu/name', 'Mine')
		await elapse(5000)
		expect(ready).toBe(true)
		await stop(console_)
		expect(wing.values.get('/$ctl/user/U2/1/bu/name')).toBe('Mine')
	})

	it('takes nothing over once it is stopping: leaving the WING page during the restore', async () => {
		await connect(
			{ ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' },
			{ model: 'compact', views: ['U'], compactWingPage: true },
		)
		await elapse(100)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
		const stopping = console_.stop()
		// A late draw moves the surface off the WING page while the connection closes
		console_.controls.setEngineerViews([])
		await elapse(1000)
		await stopping
		await elapse(300)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
	})

	it('takes nothing over once it is stopping: a live setting change during the restore', async () => {
		await connect(
			{ ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' },
			{ model: 'compact', views: ['U'], compactWingPage: false, compactOnlyUsed: true },
		)
		await elapse(100)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
		const stopping = console_.stop()
		console_.updateConfig({ ...console_.config, compactOnlyUsed: false })
		await elapse(1000)
		await stopping
		await elapse(300)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
	})

	it("a blank leaves the WING's colour alone when Write button colours is off", async () => {
		await connect()
		expect(console_.activeView).toBe(0)
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, { names: true, colors: false })
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		console_.controls.blank(console_.activeView)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
		expect(wing.setsTo('/$ctl/user/1/1/col')).toEqual([])
	})

	it('a label the WING does not keep warns once, not again on every later redraw', async () => {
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
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(14000)
		const settled = takenBack.length
		// Later, Companion redraws the same button (a feedback changed)
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { ...go }, opts)
		await elapse(500)
		expect(takenBack.length).toBe(settled)
	})
})
