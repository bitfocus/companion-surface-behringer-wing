import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WingConsole } from '../console.js'
import type { TakeBack } from '../ownership/ownership.js'
import { DEFAULT_CONNECTION_CONFIG, parseConnectionConfig, type ConnectionConfig } from '../config.js'
import type { ControlInput } from '../events/decoder.js'
import { banksForModel, type Bank, type View } from '../wing/banks.js'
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

let adapter: SimulatedAdapter

function consoleOn(wing: SimulatedWing, config: ConnectionConfig, options?: SimulatedAdapterOptions): WingConsole {
	const made = simulatedConsole(wing, config, options)
	adapter = made.adapter
	return made.console_
}

beforeEach(() => useSimulatedTime())

afterEach(() => {
	vi.useRealTimers()
})

describe('WingConsole against a simulated Compact', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let ready: View[] | null
	const views: Array<number | null> = []
	const inputs: ControlInput[] = []

	beforeEach(async () => {
		wing = new SimulatedWing('wing-compact', {
			...compactBankValues('U1'),
			...compactBankValues('U2'),
			...compactBankValues('U3'),
			...compactBankValues('U4'),
			...compactBankValues('D1'),
			...compactBankValues('MM'),
			'/$ctl/cfg/cscmode': 'USER',
		})
		ready = null
		inputs.length = 0
		views.length = 0
		console_ = consoleOn(wing, {
			...parseConnectionConfig({ model: 'compact', compactDca: true, compactMain: true }),
			compactWingPage: false,
		})
		console_.on('ready', (_info, v) => (ready = v))
		console_.on('viewChanged', (i) => views.push(i))
		console_.attach({ onInput: (i) => inputs.push(i) })
		console_.start()
		await elapse(200)
		expect(ready).not.toBeNull()
		expect(views).toEqual([0])
		views.length = 0
	})

	afterEach(async () => {
		await during(console_.stop())
	})

	it('claims User mode only, in MIDI CC push mode, and reads whether it is shown', () => {
		expect(ready!.map((v) => v.id)).toEqual(['U'])
		expect(console_.activeView).toBe(0)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/U1/1/bu/ch')).toBe('16')
		// Unlit: nothing is drawn yet
		expect(wing.values.get('/$ctl/user/U1/1/bu/val')).toBe('0')
		// Mode before children, because the children only exist in a MIDI mode
		const order = wing.received.filter((m) => m.address.startsWith('/$ctl/user/U1/1/bu/') && m.args.length > 0)
		expect(order[0].address).toBe('/$ctl/user/U1/1/bu/mode')
		// A Compact bank has no bd or enc
		expect(wing.received.some((m) => m.address.includes('/bd/') || m.address.includes('/enc/'))).toBe(false)
		expect(adapter.isListening).toBe(true)
	})

	it('turns console presses into down and up', async () => {
		wing.press('/$ctl/user/U1/2/bu')
		await elapse(200)
		expect(inputs).toHaveLength(1)
		wing.release('/$ctl/user/U1/2/bu')
		await elapse(200)
		expect(inputs).toHaveLength(2)
		await elapse(50)
		expect(inputs).toEqual([
			{ type: 'down', ref: { bankId: 'U1', column: 2, part: 'bu' } },
			{ type: 'up', ref: { bankId: 'U1', column: 2, part: 'bu' } },
		])
	})

	it('shows no view while the Compact is in DCA, MAIN or BUS mode', async () => {
		for (const mode of ['DCA', 'USER', 'MAIN', 'USER', 'BUS']) {
			const count = views.length
			wing.consoleSet('/$ctl/cfg/cscmode', mode)
			await elapse(200)
			expect(views).toHaveLength(count + 1)
		}
		expect(views).toEqual([null, 0, null, 0, null])
	})

	it('never claims, writes or reads a DCA or MAIN bank, even for a connection saved with those modes ticked', async () => {
		const otherBanks = () => wing.received.filter((m) => /^\/\$ctl\/user\/(D\d|MM)\//.test(m.address))
		console_.controls.draw(
			{ bank: ready![0].banks[0], column: 1, part: 'bu' },
			{ text: 'Go', color: '#00ff00' },
			{ names: true, colors: true },
		)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Go')
		for (const mode of ['DCA', 'MAIN']) {
			wing.consoleSet('/$ctl/cfg/cscmode', mode)
			await elapse(200)
			expect(console_.activeView).toBeNull()
			wing.press('/$ctl/user/D1/1/bu')
			wing.release('/$ctl/user/D1/1/bu')
			wing.press('/$ctl/user/MM/1/bu')
			wing.release('/$ctl/user/MM/1/bu')
			await during(console_.controls.check())
			wing.consoleSet('/$ctl/cfg/cscmode', 'USER')
			await elapse(200)
			expect(console_.activeView).toBe(0)
		}
		await during(console_.stop())
		expect(inputs).toEqual([])
		expect(otherBanks()).toEqual([])
		for (const bank of ['D1', 'MM']) {
			expect(wing.values.get(`/$ctl/user/${bank}/1/bu/mode`)).toBe('MUTE')
			expect(wing.values.get(`/$ctl/user/${bank}/1/bu/name`)).toBe('Orig 1')
		}
	})

	it('reads the Compact mode once per change: the reply to its Get is not a change', async () => {
		const gets = () => wing.received.filter((m) => m.address === '/$ctl/cfg/cscmode' && m.args.length === 0).length
		const before = gets()
		wing.consoleSet('/$ctl/cfg/cscmode', 'DCA')
		await elapse(200)
		expect(views).toHaveLength(1)
		await elapse(300)
		// The 1 s poll may add one
		expect(gets() - before).toBeLessThanOrEqual(2)
	})

	it('writes labels and colours, only when they change', async () => {
		const bank = ready![0].banks[0]
		const opts = { names: true, colors: true }
		console_.controls.draw(
			{ bank: bank, column: 3, part: 'bu' },
			{ text: 'Play\nCue 1 with a long name', color: '#ff0000' },
			opts,
		)
		console_.controls.draw(
			{ bank: bank, column: 3, part: 'bu' },
			{ text: 'Play\nCue 1 with a long name', color: '#ff0000' },
			opts,
		)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/3/led')).toBe('1')
		expect(wing.values.get('/$ctl/user/U1/3/bu/name')).toBe('Play Cue 1 with')
		expect(wing.values.get('/$ctl/user/U1/3/col')).toBe('9')
		expect(wing.setsTo('/$ctl/user/U1/3/bu/name')).toHaveLength(1)

		console_.controls.draw({ bank: bank, column: 3, part: 'bu' }, { text: 'Play', color: '#000000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/3/led')).toBe('0')
		// Black is the neutral col 18, light grey, not the old red
		expect(wing.values.get('/$ctl/user/U1/3/col')).toBe('18')
	})

	it('claims a control again when the console changes its mode (snapshot recall)', async () => {
		console_.controls.draw(
			{ bank: ready![0].banks[0], column: 4, part: 'bu' },
			{ text: 'Mine', color: '#ff0000' },
			{ names: true, colors: true },
		)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/4/bu/name')).toBe('Mine')
		wing.values.set('/$ctl/user/U1/4/bu/mode', 'MUTE')
		wing.values.set('/$ctl/user/U1/4/bu/name', 'Recalled')
		await during(console_.controls.check())
		// The take-back warning shows first
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/4/bu/name')).toBe('COMPANION')
		expect(wing.values.get('/$ctl/user/U1/4/bu/mode')).toBe('MIDICCP')
	})

	it('restores the original settings on stop', async () => {
		console_.controls.draw(
			{ bank: ready![0].banks[0], column: 1, part: 'bu' },
			{ text: 'Go', color: '#00ff00' },
			{ names: true, colors: true },
		)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Go')
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Orig 1')
		expect(wing.values.get('/$ctl/user/U1/1/col')).toBe('3')
		expect(wing.values.get('/$ctl/user/U1/1/led')).toBe('0')
	})
})

describe('WingConsole configured for another console type', () => {
	it('claims nothing and opens no surface when the console reports another model', async () => {
		const wing = new SimulatedWing('ngc-full', fakeInitialValues('ngc-full'))
		let ready = false
		const console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			model: 'rack',
			views: ['1'],
		})
		console_.on('ready', () => (ready = true))
		console_.start()
		try {
			await elapse(200)
			expect(console_.info).not.toBeNull()
			await elapse(200)
			expect(ready).toBe(false)
			expect(console_.views).toEqual([])
			expect(wing.received.some((m) => m.address.startsWith('/$ctl/'))).toBe(false)
			// The single Subscription stays free for the Wing module
			expect(adapter.isListening).toBe(false)
		} finally {
			await during(console_.stop())
		}
	})
})

describe('WingConsole whose console is replaced by one of another type', () => {
	it('drops the earlier claims, releases the Subscription and restores nothing on stop', async () => {
		const full = new SimulatedWing('ngc-full', fakeInitialValues('ngc-full'))
		const console_ = consoleOn(full, { ...DEFAULT_CONNECTION_CONFIG, views: ['1'] })
		let ready = false
		let lost = false
		console_.on('ready', () => (ready = true))
		console_.on('lost', () => (lost = true))
		console_.start()
		const compact = new SimulatedWing('wing-compact', fakeInitialValues('wing-compact'))
		try {
			await elapse(200)
			expect(ready).toBe(true)
			expect(adapter.isListening).toBe(true)

			full.silent = true
			await elapse(11000)
			expect(lost).toBe(true)

			adapter.wing = compact
			await elapse(1200)
			expect(console_.info?.model).toBe('compact')
			await elapse(200)
			expect(console_.views).toEqual([])

			await during(console_.stop())
			expect(compact.received.some((m) => m.address.startsWith('/$ctl/'))).toBe(false)
			expect(adapter.isListening).toBe(false)
		} finally {
			await during(console_.stop())
		}
	})
})

describe('WingConsole on a simulated full WING, with layers 1, 2, 4 and 9 chosen', () => {
	async function connect(views: string[]) {
		const wing = new SimulatedWing('ngc-full', fakeInitialValues('ngc-full'))
		const console_ = consoleOn(wing, { ...DEFAULT_CONNECTION_CONFIG, views })
		let ready: View[] | null = null
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		return { wing, console_, ready: () => ready }
	}

	it('takes over only the chosen layers, in layer order, and leaves the others untouched', async () => {
		const { wing, console_, ready } = await connect(['1', '2', '4', '9'])
		try {
			await elapse(200)
			expect(ready()).not.toBeNull()
			expect(ready()!.map((v) => v.id)).toEqual(['1', '2', '4', '9'])
			// A draw for a layer that is not chosen (it can't come from the surface, but must not reach the WING)
			const opts = { names: true, colors: true }
			for (const bank of banksForModel('full'))
				console_.controls.draw({ bank: bank, column: 1, part: 'bu' }, { text: 'Go', color: '#ff0000' }, opts)
			for (const layer of [1, 2, 4, 9]) {
				await elapse(200)
				expect(wing.values.get(`/$ctl/user/${layer}/1/bu/mode`)).toBe('MIDICCP')
			}
			await elapse(50)
			const touched = (layer: number) =>
				wing.received.some((m) => m.address.startsWith(`/$ctl/user/${layer}/`) && m.args.length > 0)
			for (const layer of [3, 5, 8, 10, 16]) expect(touched(layer)).toBe(false)
			expect(wing.values.get('/$ctl/user/3/1/bu/mode')).toBe('MUTE')
		} finally {
			await during(console_.stop())
		}
	})

	it('ignores a turned encoder on a layer that is not chosen', async () => {
		const { wing, console_, ready } = await connect(['1'])
		const inputs: ControlInput[] = []
		console_.attach({ onInput: (i) => inputs.push(i) })
		try {
			await elapse(200)
			expect(ready()).not.toBeNull()
			console_.controls.draw(
				{ bank: ready()![0].banks[0], column: 1, part: 'enc' },
				{ text: 'Gain', color: '#000000' },
				{ names: true, colors: true },
			)
			await elapse(200)
			expect(wing.values.get('/$ctl/user/1/1/enc/mode')).toBe('MIDICC')
			// Near the end of its range, so a claimed encoder would be re-centred
			wing.consoleSet('/$ctl/user/3/1/enc/val', 120)
			wing.consoleSet('/$ctl/user/1/1/enc/val', 120)
			// The claim parks it at 64; a second 64 is the re-centre
			await elapse(200)
			expect(wing.setsTo('/$ctl/user/1/1/enc/val')).toHaveLength(2)
			await elapse(50)
			expect(wing.setsTo('/$ctl/user/3/1/enc/val')).toEqual([])
			expect(inputs.map((i) => i.ref.bankId)).toEqual(['1'])
		} finally {
			await during(console_.stop())
		}
	})

	it('claims nothing and opens no surface when no layer is chosen', async () => {
		const { wing, console_, ready } = await connect([])
		try {
			await elapse(200)
			expect(console_.info).not.toBeNull()
			await elapse(200)
			expect(ready()).toBeNull()
			expect(wing.received.some((m) => m.address.startsWith('/$ctl/user/') && m.args.length > 0)).toBe(false)
		} finally {
			await during(console_.stop())
		}
	})
})

describe('WingConsole on a simulated full WING: takes over only the controls Companion uses', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let views: View[]
	const inputs: ControlInput[] = []
	const opts = { names: true, colors: true }
	const writes = (prefix: string) => wing.received.filter((m) => m.address.startsWith(prefix) && m.args.length > 0)

	async function connect(config: Partial<typeof DEFAULT_CONNECTION_CONFIG> = {}) {
		wing = new SimulatedWing('ngc-full', {
			...fakeInitialValues('ngc-full'),
			'/$ctl/user/1/1/enc/mode': 'GAIN',
			'/$ctl/user/1/1/enc/name': 'Orig enc',
		})
		inputs.length = 0
		let ready: View[] | null = null
		console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			views: ['1', '2'],
			...config,
		})
		console_.on('ready', (_info, v) => (ready = v))
		console_.attach({ onInput: (i) => inputs.push(i) })
		console_.start()
		await elapse(200)
		expect(ready).not.toBeNull()
		views = ready!
	}

	afterEach(async () => {
		await during(console_.stop())
	})

	it('writes nothing to the custom controls at start', async () => {
		await connect()
		await elapse(100)
		expect(writes('/$ctl/user/')).toEqual([])
	})

	it('takes over a control when its button is used: MIDI CC, then its label and the column colour', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: 'Go', color: '#ff0000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
		expect(writes('/$ctl/user/1/1/enc/')).toEqual([])
		expect(writes('/$ctl/user/1/1/bd/')).toEqual([])
		expect(writes('/$ctl/user/1/2/')).toEqual([])
	})

	it('leaves an empty control alone: blank text (or spaces) and black', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 2, part: 'bu' }, { text: '', color: '#000000' }, opts)
		console_.controls.draw({ bank: layer1, column: 2, part: 'bd' }, { text: '   ', color: '#000000' }, opts)
		console_.controls.draw({ bank: layer1, column: 2, part: 'enc' }, { text: undefined, color: undefined }, opts)
		await elapse(100)
		expect(writes('/$ctl/user/')).toEqual([])
	})

	it('counts black text-less buttons with a colour, and text on black, as used', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 2, part: 'bu' }, { text: '', color: '#00ff00' }, opts)
		console_.controls.draw({ bank: layer1, column: 3, part: 'bu' }, { text: 'X', color: '#000000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/2/bu/mode')).toBe('MIDICCP')
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/3/bu/mode')).toBe('MIDICCP')
	})

	it('gives a control back at once when its button is emptied, even with "Restore when closed" off', async () => {
		await connect({ restoreOnClose: false })
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'enc' }, { text: 'Gain', color: '#ff0000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/enc/name')).toBe('Gain')
		expect(wing.values.get('/$ctl/user/1/1/enc/mode')).toBe('MIDICC')

		console_.controls.draw({ bank: layer1, column: 1, part: 'enc' }, { text: '', color: '#000000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/enc/mode')).toBe('GAIN')
		expect(wing.values.get('/$ctl/user/1/1/enc/name')).toBe('Orig enc')
		// No control of the column is used any more: its colour and LED are the engineer's again
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
	})

	it("records the originals again on every takeover, so the engineer's latest version comes back", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: 'Go', color: '#ff0000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: '', color: '#000000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')

		// The engineer changes the control while Companion does not use it
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Tap tempo')
		wing.consoleSet('/$ctl/user/1/1/col', '5')

		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: 'Go again', color: '#ff0000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go again')
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: '', color: '#000000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Tap tempo')
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('TAP')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
	})

	it('ends in the latest state after quick used/empty changes', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		const used = { text: 'Go', color: '#ff0000' }
		const empty = { text: '', color: '#000000' }
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, used, opts)
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, used, opts)
		console_.controls.draw({ bank: layer1, column: 2, part: 'bu' }, used, opts)
		console_.controls.draw({ bank: layer1, column: 2, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(wing.values.get('/$ctl/user/1/2/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/2/bu/name')).toBe('Orig 2')
		expect(wing.values.get('/$ctl/user/1/2/col')).toBe('3')
	})

	it('lights the column from the upper button if used, else the lower button, else the encoder', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		const col = () => wing.values.get('/$ctl/user/1/1/col')
		console_.controls.draw({ bank: layer1, column: 1, part: 'enc' }, { text: 'Enc', color: '#00cc00' }, opts) // green, 14
		await elapse(200)
		expect(col()).toBe('14')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bd' }, { text: 'Down', color: '#ff8000' }, opts) // orange, 1 (amber)
		await elapse(200)
		expect(col()).toBe('1')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: 'Up', color: '#ff0000' }, opts) // red, 9
		await elapse(200)
		expect(col()).toBe('9')

		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: '', color: '#000000' }, opts)
		await elapse(200)
		expect(col()).toBe('1')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bd' }, { text: '', color: '#000000' }, opts)
		await elapse(200)
		expect(col()).toBe('14')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
		console_.controls.draw({ bank: layer1, column: 1, part: 'enc' }, { text: '', color: '#000000' }, opts)
		await elapse(200)
		expect(col()).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
	})

	it('ignores presses and turns of controls not taken over, and takes them in once taken over', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		wing.press('/$ctl/user/1/2/bu')
		wing.consoleSet('/$ctl/user/1/2/enc/val', 120)
		await elapse(100)
		expect(inputs).toEqual([])
		expect(wing.setsTo('/$ctl/user/1/2/enc/val')).toEqual([])
		wing.release('/$ctl/user/1/2/bu')

		console_.controls.draw({ bank: layer1, column: 2, part: 'bu' }, { text: 'Go', color: '#ff0000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/2/bu/mode')).toBe('MIDICCP')
		wing.press('/$ctl/user/1/2/bu')
		await elapse(200)
		expect(inputs).toHaveLength(1)
		expect(inputs).toEqual([{ type: 'down', ref: { bankId: '1', column: 2, part: 'bu' } }])

		console_.controls.draw({ bank: layer1, column: 2, part: 'bu' }, { text: '', color: '#000000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/2/bu/mode')).toBe('MUTE')
		expect(inputs.at(-1)).toEqual({ type: 'up', ref: { bankId: '1', column: 2, part: 'bu' } })
		wing.release('/$ctl/user/1/2/bu')
		wing.press('/$ctl/user/1/2/bu')
		await elapse(100)
		expect(inputs).toHaveLength(2)
	})

	it('checks only the controls taken over', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: 'Go', color: '#ff0000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		const gets = () => wing.received.filter((m) => m.address.endsWith('/mode') && m.args.length === 0)
		const before = gets().length
		await during(console_.controls.check())
		expect(
			gets()
				.slice(before)
				.map((m) => m.address),
		).toEqual(['/$ctl/user/1/1/bu/mode'])
	})

	it('restores only the controls taken over when closed with "Restore when closed" on', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: 'Go', color: '#ff0000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		const before = wing.received.length
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
		const restored = wing.received.slice(before).filter((m) => m.args.length > 0 && m.address.startsWith('/$ctl/user/'))
		expect(restored.every((m) => m.address.startsWith('/$ctl/user/1/1/'))).toBe(true)
		expect(restored.some((m) => m.address.includes('/enc/') || m.address.includes('/bd/'))).toBe(false)
	})

	it('takes nothing over once it is stopping: a draw during the restore leaves the control as it was', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: 'Go', color: '#ff0000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		const stopping = console_.stop()
		console_.controls.draw({ bank: layer1, column: 2, part: 'bu' }, { text: 'Late', color: '#ff0000' }, opts)
		await during(stopping)
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/2/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/2/bu/name')).toBe('Orig 2')
		expect(writes('/$ctl/user/1/2/')).toEqual([])
	})

	it('keeps its controls when Companion blanks the surface, and turns only their LEDs off', async () => {
		await connect()
		await elapse(200)
		expect(console_.activeView).toBe(0)
		console_.controls.draw({ bank: views[0].banks[0], column: 1, part: 'bu' }, { text: 'Go', color: '#ff0000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
		console_.controls.blank(console_.activeView)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
		await elapse(50)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(writes('/$ctl/user/1/2/')).toEqual([])
	})

	it('leaves the controls taken over in place when closed with "Restore when closed" off', async () => {
		await connect({ restoreOnClose: false })
		console_.controls.draw({ bank: views[0].banks[0], column: 1, part: 'bu' }, { text: 'Go', color: '#ff0000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
	})
})

describe('WingConsole on a simulated full WING: takes a control back as soon as it is edited on the WING', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let views: View[]
	const opts = { names: true, colors: true }
	const go = { text: 'Go', color: '#ff0000' } // red: col 9, LED on
	const empty = { text: '', color: '#000000' }

	async function connect(options: SimulatedAdapterOptions = {}) {
		wing = new SimulatedWing('ngc-full', fakeInitialValues('ngc-full'))
		let ready: View[] | null = null
		console_ = consoleOn(wing, { ...DEFAULT_CONNECTION_CONFIG, views: ['1'] }, options)
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await elapse(200)
		expect(ready).not.toBeNull()
		expect(adapter.isListening).toBe(true)
		views = ready!
		console_.controls.draw({ bank: views[0].banks[0], column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
	}

	async function afterWarning() {
		await elapse(6100)
	}

	afterEach(async () => {
		await during(console_.stop())
	})

	it('switches the control back to MIDI CC as soon as its mode changes on the WING', async () => {
		await connect()
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/bu/ch')).toBe('16')
		// The LED blinks the take-back warning
		expect(['0', '126']).toContain(wing.values.get('/$ctl/user/1/1/bu/val'))
	})

	it("writes Companion's label, colour and LED again when they change on the WING", async () => {
		await connect()
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Talk')
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('COMPANION')
		await afterWarning()
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		wing.consoleSet('/$ctl/user/1/1/col', '4')
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		await afterWarning()
		wing.consoleSet('/$ctl/user/1/1/led', 0)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('COMPANION')
		await afterWarning()
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
	})

	it("keeps the WING's change as the original, restored when the button is emptied", async () => {
		await connect()
		// Black: Companion's LED is off and its col is the neutral 18, so the engineer's col 5 and LED on are changes
		console_.controls.draw({ bank: views[0].banks[0], column: 1, part: 'bu' }, { text: 'Go', color: '#000000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Tap tempo')
		wing.consoleSet('/$ctl/user/1/1/col', '5')
		wing.consoleSet('/$ctl/user/1/1/led', 1)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('COMPANION')
		await afterWarning()
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('18')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
		console_.controls.draw({ bank: views[0].banks[0], column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('TAP')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Tap tempo')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
	})

	it('finds mode, name, colour and LED changes in the 10 s check when no event came', async () => {
		await connect()
		const takenBack: TakeBack[] = []
		console_.on('takenBack', (t) => takenBack.push(t))
		// Changed without an event
		wing.values.set('/$ctl/user/1/1/bu/mode', 'MUTE')
		wing.values.set('/$ctl/user/1/1/bu/name', 'Recalled')
		wing.values.set('/$ctl/user/1/1/col', '2')
		wing.values.set('/$ctl/user/1/1/led', '0')
		await during(console_.controls.check())
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('COMPANION')
		await afterWarning()
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		expect(takenBack).toEqual([
			{
				bank: views[0].banks[0],
				column: 1,
				parts: ['bu'],
				settings: ['bu/mode', 'bu/name', 'col', 'led'],
				foundBy: 'check',
			},
		])

		console_.controls.draw({ bank: views[0].banks[0], column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Recalled')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('2')
	})

	it('tells which control was taken back, and why', async () => {
		await connect()
		const takenBack: TakeBack[] = []
		console_.on('takenBack', (t) => takenBack.push(t))
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Talk')
		await elapse(200)
		expect(takenBack).toHaveLength(1)
		expect(takenBack[0]).toMatchObject({ column: 1, parts: ['bu'], settings: ['bu/name'], foundBy: 'event' })
	})

	it('reads an edited column once: the replies to its Gets are not changes', async () => {
		// Native events carry no text, so the link reads each text change once more
		await connect({ semantics: 'subscription' })
		const gets = () => wing.received.filter((m) => m.address === '/$ctl/user/1/1/bu/name' && m.args.length === 0).length
		const before = gets() // the takeover read the original
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Talk')
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('COMPANION')
		await elapse(300)
		expect(gets() - before).toBe(1)
	})

	it('does not take back its own writes when the WING reports them, and leaves other controls alone', async () => {
		wing = new SimulatedWing('ngc-full', fakeInitialValues('ngc-full'))
		let ready: View[] | null = null
		console_ = consoleOn(wing, { ...DEFAULT_CONNECTION_CONFIG, views: ['1'] })
		const takenBack: TakeBack[] = []
		console_.on('takenBack', (t) => takenBack.push(t))
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await elapse(200)
		expect(ready).not.toBeNull()
		expect(adapter.isListening).toBe(true)
		const layer1 = ready![0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: 'Stop', color: '#00cc00' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('14')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		await elapse(200)
		wing.consoleSet('/$ctl/user/1/2/bu/mode', 'TAP')
		wing.consoleSet('/$ctl/user/1/2/col', '4')
		await elapse(200)

		expect(takenBack).toEqual([])
		expect(wing.setsTo('/$ctl/user/1/1/bu/mode')).toEqual(['MIDICCP'])
		expect(wing.setsTo('/$ctl/user/1/1/bu/name')).toEqual(['Go', 'Stop', 'Go'])
		expect(wing.values.get('/$ctl/user/1/2/bu/mode')).toBe('TAP')
		expect(wing.setsTo('/$ctl/user/1/2/col')).toEqual([])

		// Emptied: the originals come back, not Companion's label
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
	})

	it('takes back one edit with one rewrite, and stops when the WING does not keep the value written', async () => {
		await connect()
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Talk')
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('COMPANION')
		await afterWarning()
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		await elapse(100)
		expect(wing.setsTo('/$ctl/user/1/1/bu/name')).toEqual(['Go', 'COMPANION', 'Go'])
		const takenBack: TakeBack[] = []
		console_.on('takenBack', (t) => takenBack.push(t))

		// The WING turns every label written to it into "TALK" (made up), and reports it
		wing.onChange = (path, value, source) => {
			if (source === 'remote' && path === '/$ctl/user/1/1/bu/name' && value !== 'TALK') {
				setTimeout(() => wing.consoleSet(path, 'TALK'), 5)
			}
		}
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'TALK')
		await elapse(300)
		expect(wing.setsTo('/$ctl/user/1/1/bu/name')).toEqual(['Go', 'COMPANION', 'Go', 'COMPANION'])
		// When the warning ends, Companion's label is written once more, and also not kept: no loop
		await afterWarning()
		await elapse(300)
		await afterWarning()
		await elapse(300)
		// A fake-time jump can make a keep-alive look lost, which sends the latest label once more: not a loop
		const sets = wing.setsTo('/$ctl/user/1/1/bu/name')
		expect(sets.slice(0, 5)).toEqual(['Go', 'COMPANION', 'Go', 'COMPANION', 'Go'])
		expect(sets.slice(5).filter((name) => name !== 'Go')).toEqual([])
		expect(sets.length).toBeLessThanOrEqual(6)
		expect(takenBack).toHaveLength(1)
	})
})

describe('WingConsole on a simulated full WING: warns on the WING when it takes a control back', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let layer1: Bank
	const opts = { names: true, colors: true }
	const go = { text: 'Go', color: '#00cc00' } // green: col 14, LED on
	const empty = { text: '', color: '#000000' }
	const NAME = '/$ctl/user/1/1/bu/name'
	const COL = '/$ctl/user/1/1/col'
	const LED = '/$ctl/user/1/1/led'
	const VAL = '/$ctl/user/1/1/bu/val'

	async function connect(options: { draw?: { names: boolean; colors: boolean } } = {}) {
		wing = new SimulatedWing('ngc-full', fakeInitialValues('ngc-full'))
		let ready: View[] | null = null
		console_ = consoleOn(wing, { ...DEFAULT_CONNECTION_CONFIG, views: ['1'] })
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await elapse(200)
		expect(ready).not.toBeNull()
		expect(adapter.isListening).toBe(true)
		layer1 = ready![0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, options.draw ?? opts)
		await elapse(200)
		if (options.draw?.colors === false) expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		else expect(wing.values.get(COL)).toBe('14')
	}

	afterEach(async () => {
		await during(console_.stop())
	})

	it("shows COMPANION, red and a blinking LED for 6 s, then Companion's label and colour", async () => {
		await connect()
		wing.consoleSet(NAME, 'Talk')
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('COMPANION')
		expect(wing.values.get(COL)).toBe('9')
		const ledSets = wing.setsTo(LED).length
		const valSets = wing.setsTo(VAL).length
		await elapse(2000)
		const blinks = wing.setsTo(LED).slice(ledSets)
		expect(blinks).toContain('0')
		expect(blinks).toContain('1')
		expect(new Set(wing.setsTo(VAL).slice(valSets))).toEqual(new Set(['0', '126']))
		// About twice a second, not a flood
		expect(blinks.length).toBeGreaterThanOrEqual(6)
		expect(blinks.length).toBeLessThanOrEqual(10)
		expect(wing.values.get(NAME)).toBe('COMPANION')

		await elapse(4100)
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('Go')
		expect(wing.values.get(COL)).toBe('14')
		expect(wing.values.get(LED)).toBe('1')
		expect(wing.ledLit('/$ctl/user/1/1/bu')).toBe(true)
		const after = wing.setsTo(LED).length
		await elapse(2000)
		expect(wing.setsTo(LED).length).toBe(after)
	})

	it('gives a black button the neutral col 18 back after the warning, not the red', async () => {
		await connect()
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { text: 'Go', color: '#000000' }, opts)
		await elapse(200)
		expect(wing.values.get(COL)).toBe('18')
		expect(wing.values.get(LED)).toBe('0')
		wing.consoleSet(NAME, 'Talk')
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('COMPANION')
		expect(wing.values.get(COL)).toBe('9')
		await elapse(6100)
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('Go')
		expect(wing.values.get(COL)).toBe('18')
		expect(wing.values.get(LED)).toBe('0')
	})

	it('restarts the 6 s on another take-back during the warning, without flicker', async () => {
		await connect()
		wing.consoleSet(NAME, 'Talk')
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('COMPANION')
		await elapse(4000)
		wing.consoleSet(NAME, 'Talk again')
		await elapse(200)
		expect(wing.setsTo(NAME)).toHaveLength(3)
		await elapse(4000)
		// 8 s after the first take-back, 4 s after the second
		expect(wing.values.get(NAME)).toBe('COMPANION')
		expect(wing.values.get(COL)).toBe('9')
		await elapse(2100)
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('Go')
		// Companion's label never came back in between, and the colour stayed red
		expect(wing.setsTo(NAME)).toEqual(['Go', 'COMPANION', 'COMPANION', 'Go'])
		expect(wing.setsTo(COL)).toEqual(['14', '9', '9', '14'])

		// The engineer's latest label is the original, not the warning's
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get(NAME)).toBe('Talk again')
		expect(wing.values.get(COL)).toBe('3')
	})

	it('stops blinking when the control is emptied during the warning: the originals come back', async () => {
		await connect()
		wing.consoleSet(NAME, 'Talk')
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('COMPANION')
		await elapse(1000)
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		await elapse(100)
		const ledSets = wing.setsTo(LED).length
		await elapse(7000)
		// No blink; a fake-time jump can make a keep-alive look lost, which sends the LED's latest value once more
		expect(wing.setsTo(LED).slice(ledSets)).not.toContain('1')
		expect(wing.values.get(NAME)).toBe('Talk')
		expect(wing.values.get(COL)).toBe('3')
		expect(wing.values.get(LED)).toBe('0')
	})

	it("warns with labels and colours off too, then leaves the WING's label, colour and LED, never Companion's", async () => {
		await connect({ draw: { names: false, colors: false } })
		// A snapshot recall changes the label and the mode; the label is not Companion's, so only the mode counts
		wing.values.set(NAME, 'Recalled')
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('COMPANION')
		expect(wing.values.get(COL)).toBe('9')
		await elapse(6100)
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('Recalled')
		expect(wing.values.get(COL)).toBe('3')
		expect(wing.values.get(LED)).toBe('0')
		expect(wing.setsTo(NAME)).toEqual(['COMPANION', 'Recalled'])
		expect(wing.setsTo(COL)).toEqual(['9', '3'])
		// Nothing is defended that Companion does not write
		await during(console_.controls.check())
		await elapse(100)
		expect(wing.setsTo(NAME)).toEqual(['COMPANION', 'Recalled'])

		// The recalled label and mode are the originals
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, { names: false, colors: false })
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('TAP')
		expect(wing.values.get(NAME)).toBe('Recalled')
	})

	it("warns with colours off, then writes Companion's label but leaves the WING's colour and LED", async () => {
		await connect({ draw: { names: true, colors: false } })
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('Go')
		wing.consoleSet(NAME, 'Talk')
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('COMPANION')
		expect(wing.values.get(COL)).toBe('9')
		await elapse(6100)
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('Go')
		expect(wing.values.get(COL)).toBe('3')
		expect(wing.values.get(LED)).toBe('0')
		expect(wing.setsTo(COL)).toEqual(['9', '3'])
	})

	it('keeps warning when another control of the column is emptied, while a warned control is still used', async () => {
		await connect()
		console_.controls.draw({ bank: layer1, column: 1, part: 'bd' }, { text: 'Stop', color: '#000000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bd/name')).toBe('Stop')
		wing.consoleSet(NAME, 'Talk')
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('COMPANION')
		// The lower button is not warning: emptying it gives it back, and the upper button keeps warning
		console_.controls.draw({ bank: layer1, column: 1, part: 'bd' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bd/mode')).toBe('OFF')
		// An empty redraw of a control that is not taken over changes nothing either
		console_.controls.draw({ bank: layer1, column: 1, part: 'bd' }, empty, opts)
		console_.controls.draw({ bank: layer1, column: 1, part: 'enc' }, empty, opts)
		await elapse(1000)
		const ledSets = wing.setsTo(LED).length
		await elapse(1000)
		expect(wing.setsTo(LED).length).toBeGreaterThan(ledSets)
		expect(wing.values.get(NAME)).toBe('COMPANION')
		expect(wing.values.get(COL)).toBe('9')
		await elapse(4100)
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('Go')
		expect(wing.values.get(COL)).toBe('14')
		expect(wing.values.get(LED)).toBe('1')
	})

	it("stops blinking on close: the originals come back with Restore when closed on, else Companion's", async () => {
		await connect()
		wing.consoleSet(NAME, 'Talk')
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('COMPANION')
		await elapse(1000)
		await during(console_.stop())
		const ledSets = wing.setsTo(LED).length
		await elapse(7000)
		expect(wing.setsTo(LED).length).toBe(ledSets)
		expect(wing.values.get(NAME)).toBe('Talk')
		expect(wing.values.get(COL)).toBe('3')
		expect(wing.values.get(LED)).toBe('0')

		wing = new SimulatedWing('ngc-full', fakeInitialValues('ngc-full'))
		let ready: View[] | null = null
		console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			views: ['1'],
			restoreOnClose: false,
		})
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await elapse(200)
		expect(ready).not.toBeNull()
		expect(adapter.isListening).toBe(true)
		console_.controls.draw({ bank: ready![0].banks[0], column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get(COL)).toBe('14')
		wing.consoleSet(NAME, 'Talk')
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('COMPANION')
		// An LED off moment of the blink
		await elapse(250)
		await during(console_.stop())
		const after = wing.setsTo(LED).length
		await elapse(7000)
		expect(wing.setsTo(LED).length).toBe(after)
		expect(wing.values.get(NAME)).toBe('Go')
		expect(wing.values.get(COL)).toBe('14')
		expect(wing.values.get(LED)).toBe('1')
	})

	it('warns on every column a snapshot recall changed, and names only the controls that changed', async () => {
		await connect()
		console_.controls.draw({ bank: layer1, column: 1, part: 'bd' }, { text: 'Stop', color: '#000000' }, opts)
		console_.controls.draw({ bank: layer1, column: 2, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/2/col')).toBe('14')
		expect(wing.values.get('/$ctl/user/1/1/bd/name')).toBe('Stop')
		wing.values.set('/$ctl/user/1/1/bu/mode', 'MUTE')
		wing.values.set('/$ctl/user/1/2/col', '2')
		await during(console_.controls.check())
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/2/col')).toBe('9')
		expect(wing.values.get(NAME)).toBe('COMPANION')
		// Column 1: only the upper button changed. Column 2: its colour, so every control taken over
		expect(wing.values.get('/$ctl/user/1/1/bd/name')).toBe('Stop')
		expect(wing.values.get('/$ctl/user/1/2/bu/name')).toBe('COMPANION')
		expect(wing.values.get(COL)).toBe('9')
		await elapse(6100)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/2/col')).toBe('14')
		expect(wing.values.get(NAME)).toBe('Go')
	})

	it('does not take back its own warning writes when the WING reports them', async () => {
		await connect()
		const takenBack: TakeBack[] = []
		console_.on('takenBack', (t) => takenBack.push(t))
		wing.consoleSet(NAME, 'Talk')
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('COMPANION')
		await elapse(7000)
		expect(wing.values.get(NAME)).toBe('Go')
		await elapse(600)
		expect(takenBack).toHaveLength(1)
		expect(wing.setsTo(NAME)).toEqual(['Go', 'COMPANION', 'Go'])
		expect(wing.setsTo('/$ctl/user/1/1/bu/mode')).toEqual(['MIDICCP'])
	})
})

describe('WingConsole on a simulated full WING: warns SETUP? when the layers or sets are wrong', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let layer2: Bank
	const opts = { names: true, colors: true }
	const go = { text: 'Go', color: '#00cc00' } // green: col 14, LED on
	const COLUMN = '/$ctl/user/2/1'
	const wrong: Partial<ConnectionConfig> = { ignoredSets: [{ set: 'abc', reason: 'unreadable' }] }
	const setupSets = () => wing.setsTo(`${COLUMN}/bu/name`).filter((n) => n === 'SETUP?').length

	async function connect(config: Partial<ConnectionConfig> = wrong) {
		wing = new SimulatedWing('ngc-full', { ...fakeInitialValues('ngc-full'), '/$ctl/user/sel': '2' })
		let ready: View[] | null = null
		console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			views: ['1', '2'],
			...config,
		})
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await elapse(200)
		expect(ready).not.toBeNull()
		expect(adapter.isListening).toBe(true)
		layer2 = ready![1].banks[0]
	}

	afterEach(async () => {
		await during(console_.stop())
	})

	it('takes column 1 of the layer the WING is on over for 6 s, shows SETUP? in red with a blinking LED, then gives it back', async () => {
		await connect()
		console_.controls.showSetupWarning(console_.activeView)
		await elapse(200)
		expect(wing.values.get(`${COLUMN}/bu/name`)).toBe('SETUP?')
		expect(wing.values.get(`${COLUMN}/col`)).toBe('9')
		expect(wing.values.get(`${COLUMN}/enc/name`)).toBe('SETUP?')
		expect(wing.values.get(`${COLUMN}/bd/name`)).toBe('SETUP?')
		expect(wing.values.get(`${COLUMN}/bu/mode`)).toBe('MIDICCP')
		// Layer 1, not shown, is left alone
		expect(wing.setsTo('/$ctl/user/1/1/bu/name')).toEqual([])
		const ledSets = wing.setsTo(`${COLUMN}/led`).length
		await elapse(2000)
		const blinks = wing.setsTo(`${COLUMN}/led`).slice(ledSets)
		expect(blinks).toContain('0')
		expect(blinks).toContain('1')

		await elapse(4100)
		await elapse(200)
		expect(wing.values.get(`${COLUMN}/bu/mode`)).toBe('MUTE')
		expect(wing.values.get(`${COLUMN}/bu/name`)).toBe('Orig 1')
		expect(wing.values.get(`${COLUMN}/enc/name`)).toBe('')
		expect(wing.values.get(`${COLUMN}/col`)).toBe('3')
		expect(wing.values.get(`${COLUMN}/led`)).toBe('0')
		const after = wing.setsTo(`${COLUMN}/led`).length
		await elapse(2000)
		expect(wing.setsTo(`${COLUMN}/led`).length).toBe(after)
	})

	it("keeps SETUP? over Companion's draws, then shows Companion's label and colour", async () => {
		await connect()
		console_.controls.draw({ bank: layer2, column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get(`${COLUMN}/col`)).toBe('14')
		console_.controls.showSetupWarning(console_.activeView)
		await elapse(200)
		expect(wing.values.get(`${COLUMN}/bu/name`)).toBe('SETUP?')
		console_.controls.draw({ bank: layer2, column: 1, part: 'bu' }, { text: 'Stop', color: '#00cc00' }, opts)
		await elapse(1000)
		expect(wing.values.get(`${COLUMN}/bu/name`)).toBe('SETUP?')
		expect(wing.values.get(`${COLUMN}/col`)).toBe('9')
		await elapse(5100)
		await elapse(200)
		expect(wing.values.get(`${COLUMN}/bu/name`)).toBe('Stop')
		expect(wing.values.get(`${COLUMN}/col`)).toBe('14')
		expect(wing.values.get(`${COLUMN}/led`)).toBe('1')
		expect(wing.values.get(`${COLUMN}/bu/mode`)).toBe('MIDICCP')
	})

	it.each(['bu/name', 'col'])('leaves nothing of SETUP? behind when the reply for %s is lost', async (setting) => {
		await connect()
		const get = wing.get.bind(wing)
		let reads = 0
		// The claim reads each original first; the warning reads it again
		vi.spyOn(wing, 'get').mockImplementation((path) => {
			const value = get(path)
			return path === `${COLUMN}/${setting}` && ++reads === 2 ? undefined : value
		})
		console_.controls.showSetupWarning(console_.activeView)
		await elapse(9000)
		expect(reads).toBeGreaterThanOrEqual(2)
		expect(wing.values.get(`${COLUMN}/bu/mode`)).toBe('MUTE')
		expect(wing.values.get(`${COLUMN}/bu/name`)).toBe('Orig 1')
		expect(wing.values.get(`${COLUMN}/col`)).toBe('3')
		expect(wing.values.get(`${COLUMN}/led`)).toBe('0')
	})

	it('shows nothing when the setup is right', async () => {
		await connect({})
		console_.controls.showSetupWarning(console_.activeView)
		await elapse(500)
		expect(wing.setsTo(`${COLUMN}/bu/name`)).toEqual([])
		expect(wing.setsTo(`${COLUMN}/bu/mode`)).toEqual([])
	})

	it('shows it after a Save that changes the sets, not after one that changes nothing of them', async () => {
		await connect({})
		const config = console_.config
		expect(console_.updateConfig({ ...config, restoreOnClose: false })).toBe(true)
		await elapse(500)
		expect(setupSets()).toBe(0)

		expect(console_.updateConfig({ ...config, ...wrong })).toBe(true)
		await elapse(200)
		expect(wing.values.get(`${COLUMN}/bu/name`)).toBe('SETUP?')
		await elapse(6300)
		expect(wing.values.get(`${COLUMN}/bu/mode`)).toBe('MUTE')

		// Not the start page: with no set read, the problem names it, so a new start page is a new problem
		expect(console_.updateConfig({ ...console_.config, restoreOnClose: true })).toBe(true)
		await elapse(500)
		expect(setupSets()).toBe(1)
	})
})

describe('WingConsole on a simulated full WING: a button pressed during SETUP?', () => {
	const COLUMN = '/$ctl/user/1/1'
	const opts = { names: true, colors: true }
	const at = (bank: Bank) => ({ bank, column: 1, part: 'bu' }) as const
	let wing: SimulatedWing
	let console_: WingConsole
	let layer1: Bank
	let inputs: string[]

	beforeEach(async () => {
		wing = new SimulatedWing('ngc-full', { ...fakeInitialValues('ngc-full'), '/$ctl/user/sel': '1' })
		console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			views: ['1'],
			ignoredSets: [{ set: 'abc', reason: 'unreadable' }],
		})
		inputs = []
		console_.attach({ onInput: (input) => inputs.push(input.type) })
		console_.start()
		await elapse(200)
		layer1 = console_.views[0].banks[0]
	})

	afterEach(async () => {
		await during(console_.stop())
	})

	it('is released in Companion though its press emptied it', async () => {
		console_.controls.draw(at(layer1), { text: 'Go', color: '#ff0000' }, opts)
		await elapse(200)
		console_.controls.showSetupWarning(0)
		await elapse(200)
		wing.press(`${COLUMN}/bu`)
		await elapse(50)
		expect(inputs).toEqual(['down'])
		console_.controls.draw(at(layer1), { text: '', color: '#000000' }, opts)
		await elapse(100)
		wing.release(`${COLUMN}/bu`)
		await elapse(50)
		expect(inputs).toEqual(['down', 'up'])
		await elapse(10000)
		expect(inputs).toEqual(['down', 'up'])
		expect(wing.values.get(`${COLUMN}/bu/mode`)).toBe('MUTE')
	})

	it('does not press Companion when Companion does not use it', async () => {
		console_.controls.showSetupWarning(0)
		await elapse(200)
		wing.press(`${COLUMN}/bu`)
		await elapse(50)
		expect(inputs).not.toContain('down')
	})
})

describe('WingConsole on a simulated full WING: warns PAGE LOCK? when the surface cannot change page', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	const NAME = '/$ctl/user/1/1/bu/name'
	const shown = () => wing.setsTo(NAME).filter((n) => n === 'PAGE LOCK?').length

	beforeEach(async () => {
		wing = new SimulatedWing('ngc-full', fakeInitialValues('ngc-full'))
		let ready = false
		console_ = consoleOn(wing, { ...DEFAULT_CONNECTION_CONFIG, views: ['1'] })
		console_.on('ready', () => (ready = true))
		console_.start()
		await elapse(200)
		expect(ready).toBe(true)
		expect(adapter.isListening).toBe(true)
	})

	afterEach(async () => {
		await during(console_.stop())
	})

	it('shows it once per connection start, and once more after a Save', async () => {
		console_.controls.showPageLockWarning(console_.activeView)
		await elapse(200)
		expect(wing.values.get(NAME)).toBe('PAGE LOCK?')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		await elapse(6100)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		console_.controls.showPageLockWarning(console_.activeView)
		await elapse(500)
		await elapse(300)
		expect(shown()).toBe(1)

		expect(console_.updateConfig({ ...console_.config, startPage: 5 })).toBe(true)
		console_.controls.showPageLockWarning(console_.activeView)
		await elapse(200)
		expect(shown()).toBe(2)
	})
})

describe('WingConsole on a simulated Compact: warns SETUP? on button 1', () => {
	let wing: SimulatedWing
	let console_: WingConsole

	afterEach(async () => {
		await during(console_.stop())
	})

	it('takes button 1 over from the WING page for 6 s, then gives it back', async () => {
		wing = new SimulatedWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		let ready = false
		console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			model: 'compact',
			views: ['U'],
			sets: [{ first: 21, last: 23 }],
			ignoredSets: [{ set: 'abc', reason: 'unreadable' }],
			compactPageButtons: 'bottom',
		})
		console_.on('ready', () => (ready = true))
		console_.start()
		await elapse(200)
		expect(ready).toBe(true)
		expect(adapter.isListening).toBe(true)
		expect(console_.activeView).toBe(0)
		await elapse(300)
		// On the WING page: button 1 is the engineer's
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')

		console_.controls.showSetupWarning(console_.activeView)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('SETUP?')
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/U1/1/col')).toBe('9')
		expect(wing.values.get('/$ctl/user/U1/2/bu/name')).toBe('Orig 2')
		await elapse(6100)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Orig 1')
		expect(wing.values.get('/$ctl/user/U1/1/col')).toBe('3')
	})

	it.each([
		['one warning', false],
		['two warnings', true],
	])('does not hold button 1 for good when %s got no reply in a short drop', async (_name, both) => {
		wing = new SimulatedWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			model: 'compact',
			views: ['U'],
			ignoredSets: [{ set: 'abc', reason: 'unreadable' }],
			compactPageButtons: 'none',
			compactWingPage: false,
			compactOnlyUsed: true,
		})
		console_.start()
		await elapse(200)
		const button1 = { bank: console_.views[0].banks[0], column: 1, part: 'bu' } as const
		const opts = { names: true, colors: true }
		wing.silent = true
		console_.controls.showSetupWarning(0)
		if (both) console_.controls.showPageLockWarning(0)
		await elapse(3500)
		wing.silent = false
		await elapse(10000)
		console_.controls.draw(button1, { text: 'Go', color: '#ff0000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MIDICCP')
		console_.controls.draw(button1, { text: '', color: '#000000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
	})

	it('still shows a warning when a second one comes while button 1 is being taken over', async () => {
		wing = new SimulatedWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			model: 'compact',
			views: ['U'],
			ignoredSets: [{ set: 'abc', reason: 'unreadable' }],
			compactPageButtons: 'none',
			compactWingPage: false,
			compactOnlyUsed: true,
		})
		console_.start()
		await elapse(200)
		console_.controls.showSetupWarning(0)
		console_.controls.showPageLockWarning(0)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('SETUP?')
		await elapse(6200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Orig 1')
	})

	it('gives the setup hold back when the connection stops during SETUP?, even with Restore when closed off', async () => {
		wing = new SimulatedWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		let ready = false
		console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			model: 'compact',
			views: ['U'],
			sets: [{ first: 21, last: 23 }],
			ignoredSets: [{ set: 'abc', reason: 'unreadable' }],
			compactPageButtons: 'bottom',
			restoreOnClose: false,
		})
		console_.on('ready', () => (ready = true))
		console_.start()
		await elapse(200)
		expect(ready).toBe(true)
		expect(adapter.isListening).toBe(true)
		await elapse(300)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')

		console_.controls.showSetupWarning(console_.activeView)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('SETUP?')
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MIDICCP')
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Orig 1')
	})
})

describe('WingConsole after a network drop', () => {
	const opts = { names: true, colors: true }
	const go = { text: 'Go', color: '#ff0000' }
	const empty = { text: '', color: '#000000' }
	let wing: SimulatedWing
	let console_: WingConsole
	let views: View[]

	async function connect(
		initial: Record<string, string> = fakeInitialValues('ngc-full'),
		config: Partial<ConnectionConfig> = {},
	) {
		wing = new SimulatedWing(config.model === 'compact' ? 'wing-compact' : 'ngc-full', initial)
		let ready: View[] | null = null
		console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			views: ['1'],
			...config,
		})
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await elapse(200)
		expect(ready).not.toBeNull()
		expect(adapter.isListening).toBe(true)
		views = ready!
	}

	async function waitUntilLost(): Promise<void> {
		let lost = false
		console_.on('lost', () => (lost = true))
		await elapse(11100)
		expect(lost).toBe(true)
	}

	async function startAgain(answering = wing): Promise<void> {
		let readyAgain = false
		console_.on('ready', () => (readyAgain = true))
		answering.silent = false
		adapter.wing = answering
		await elapse(1500)
		expect(readyAgain).toBe(true)
		expect(adapter.isListening).toBe(true)
	}

	/** `meanwhile`: what happens while the console cannot be reached */
	async function dropAndReconnect(meanwhile: () => void | Promise<void> = () => {}): Promise<void> {
		wing.silent = true
		await waitUntilLost()
		await meanwhile()
		await startAgain()
	}

	afterEach(async () => {
		await during(console_.stop())
	})

	it('Compact: going to the WING page after a drop gives the buttons back', async () => {
		await connect(
			{ ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' },
			{ model: 'compact', views: ['U'], compactWingPage: true },
		)
		console_.controls.setEngineerViews([])
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MIDICCP')
		await dropAndReconnect()
		console_.controls.setEngineerViews([])
		console_.controls.setEngineerViews([0])
		await elapse(300)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Orig 1')
	}, 25000)

	it('Compact: a drop off the WING page keeps the buttons, as the surface stays where it was', async () => {
		await connect(
			{ ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' },
			{ model: 'compact', views: ['U'], compactWingPage: true },
		)
		console_.controls.setEngineerViews([])
		await elapse(200)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MIDICCP')
		await dropAndReconnect()
		await elapse(300)
		expect(wing.setsTo('/$ctl/user/U1/1/bu/mode')).not.toContain('MUTE')
	}, 25000)

	it('full WING: a layer with no page in the set is given back after a drop', async () => {
		await connect()
		console_.controls.draw({ bank: views[0].banks[0], column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		await dropAndReconnect()
		console_.controls.setEngineerViews([0])
		await elapse(300)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
	}, 25000)

	it('gives back after the reconnect a control emptied before the drop was noticed', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		wing.silent = true
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await waitUntilLost()
		await startAgain()
		await elapse(300)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
	}, 25000)

	it('gives back after the reconnect a control emptied while the console was lost', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		await dropAndReconnect(() => console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts))
		await elapse(300)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
	}, 25000)

	it('Compact replaced by a full WING for a while and back: closing still restores the originals', async () => {
		await connect(
			{ ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' },
			{ model: 'compact', views: ['U'], compactWingPage: false },
		)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MIDICCP')
		const compact = wing
		compact.silent = true
		await waitUntilLost()
		const full = new SimulatedWing('ngc-full', fakeInitialValues('ngc-full'))
		adapter.wing = full
		await elapse(1500)
		expect(console_.info?.model).toBe('full')
		full.silent = true
		await waitUntilLost()
		await startAgain(compact)
		await during(console_.stop())
		expect(compact.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
		expect(compact.values.get('/$ctl/user/U1/1/bu/name')).toBe('Orig 1')
		expect(full.received.filter((m) => m.args.length > 0 && m.address.startsWith('/$ctl/user/'))).toEqual([])
	}, 40000)

	it('keeps a label the engineer changed during the drop as the original', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		await dropAndReconnect(() => {
			wing.values.set('/$ctl/user/1/1/bu/name', 'Talk')
		})
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Talk')
	}, 25000)

	it('Compact: a button that turned red before the drop was noticed, and black during it, is dark afterwards', async () => {
		const initial = { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' }
		await connect(initial, { model: 'compact', views: ['U'], compactWingPage: false })
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' as const }
		const black = { text: 'Go', color: '#000000' }
		console_.controls.draw(button, black, opts)
		await elapse(200)
		wing.silent = true
		await elapse(1500)
		console_.controls.draw(button, go, opts)
		await waitUntilLost()
		console_.controls.draw(button, black, opts)
		await startAgain()
		console_.controls.draw(button, black, opts)
		await elapse(200)
		expect(wing.ledLit('/$ctl/user/U1/1/bu')).toBe(false)
	})

	it('shows COMPANION for a label changed on the WING during the drop, not a label of ours left over from it', async () => {
		await connect()
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' as const }
		console_.controls.draw(button, go, opts)
		await elapse(200)
		wing.silent = true
		await elapse(1500)
		console_.controls.draw(button, { ...go, text: 'Stop' }, opts)
		await waitUntilLost()
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Mine')
		await startAgain()
		expect(wing.shownName('/$ctl/user/1/1/bu')).toBe('COMPANION')
	})

	it('reads the colour again when a snapshot recall during the drop changed it', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		await dropAndReconnect(() => {
			wing.values.set('/$ctl/user/1/1/bu/mode', 'TAP')
			wing.values.set('/$ctl/user/1/1/bu/name', 'Tap')
			wing.values.set('/$ctl/user/1/1/col', '5')
		})
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('TAP')
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Tap')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
	}, 25000)

	it("keeps the original name when only the mode changed during the drop, not Companion's label", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(200)
		await dropAndReconnect(() => wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP'))
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('TAP')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
	})

	it('keeps a name, colour and LED changed during the drop on a layer not shown yet as the originals', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, { names: false, colors: false })
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		await dropAndReconnect(() => {
			wing.recall({ '/$ctl/user/1/1/bu/name': 'Talk', '/$ctl/user/1/1/col': '5', '/$ctl/user/1/1/led': '1' })
		})
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, { ...go, color: '#000000' }, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Talk')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
	})

	it("does not take Companion's LED for the original when the original colour could not be read", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		wing.values.delete('/$ctl/user/1/1/col')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(3000)
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
		await dropAndReconnect()
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
	})

	it('keeps the originals when a button is used again before the console got its give-back', async () => {
		await connect()
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' } as const
		console_.controls.draw(button, go, opts)
		await elapse(400)
		wing.silent = true
		console_.controls.draw(button, empty, opts)
		await elapse(4000)
		wing.silent = false
		console_.controls.draw(button, go, opts)
		await elapse(3000)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
	})

	it("keeps the engineer's own MIDI CC control, set after a give-back, as the original", async () => {
		await connect()
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' } as const
		console_.controls.draw(button, go, opts)
		await elapse(400)
		console_.controls.draw(button, empty, opts)
		await elapse(200)
		wing.recall({
			'/$ctl/user/1/1/bu/mode': 'MIDICCP',
			'/$ctl/user/1/1/bu/ch': '3',
			'/$ctl/user/1/1/bu/cc': '40',
			'/$ctl/user/1/1/bu/name': 'Fog',
		})
		console_.controls.draw(button, go, opts)
		await elapse(400)
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/bu/ch')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/bu/cc')).toBe('40')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Fog')
	})

	it('keeps the original colour when two buttons of a column are used again before the console got their give-back', async () => {
		await connect()
		const upper = { bank: views[0].banks[0], column: 1, part: 'bu' } as const
		const lower = { ...upper, part: 'bd' } as const
		for (const button of [upper, lower]) console_.controls.draw(button, go, opts)
		await elapse(400)
		wing.silent = true
		for (const button of [upper, lower]) console_.controls.draw(button, empty, opts)
		await elapse(4000)
		wing.silent = false
		for (const button of [upper, lower]) console_.controls.draw(button, go, opts)
		await elapse(3000)
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
	})

	it("keeps the engineer's later name and colour on a control whose original has Companion's MIDI settings", async () => {
		// As a close without a restore leaves it
		await connect({
			...fakeInitialValues('ngc-full'),
			'/$ctl/user/1/1/bu/mode': 'MIDICCP',
			'/$ctl/user/1/1/bu/ch': '16',
			'/$ctl/user/1/1/bu/cc': '1',
			'/$ctl/user/1/1/bu/note': '0',
			'/$ctl/user/1/1/bu/val': '0',
		})
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' } as const
		console_.controls.draw(button, go, opts)
		await elapse(400)
		expect(wing.values.get('/$ctl/user/1/1/bu/cc')).toBe('1')
		console_.controls.draw(button, empty, opts)
		await elapse(4000)
		wing.recall({ '/$ctl/user/1/1/bu/name': 'Talk', '/$ctl/user/1/1/col': '7' })
		console_.controls.draw(button, go, opts)
		await elapse(400)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		console_.controls.draw(button, empty, opts)
		await elapse(400)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Talk')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('7')
	})

	it('keeps a snapshot recalled during a drop as the originals when PAGE LOCK? was up as the console was lost', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		for (const part of layer1.parts) console_.controls.draw({ bank: layer1, column: 1, part }, go, opts)
		await elapse(400)
		wing.silent = true
		await elapse(8000)
		console_.controls.showPageLockWarning(0)
		await elapse(4000)
		expect(console_.info).toBeNull()
		wing.recall({ '/$ctl/user/1/1/bu/mode': 'SOF', '/$ctl/user/1/1/bu/name': 'Snap', '/$ctl/user/1/1/col': '5' })
		await startAgain()
		await elapse(8000)
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('SOF')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Snap')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
	})

	it('does not take an old label of a clock button for a change made on the WING during the drop', async () => {
		await connect()
		const takenBack: TakeBack[] = []
		console_.on('takenBack', (t) => takenBack.push(t))
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' } as const
		let second = 0
		const tick = () => console_.controls.draw(button, { ...go, text: `12:00:${second++}` }, opts)
		tick()
		await elapse(400)
		wing.silent = true
		const clock = setInterval(() => console_.info && tick(), 1000)
		await waitUntilLost()
		clearInterval(clock)
		await startAgain()
		expect(takenBack).toEqual([])
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe(`12:00:${second - 1}`)
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
	})

	it('keeps a name and colour changed during a short drop on a layer not shown yet as the originals', async () => {
		await connect()
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' } as const
		console_.controls.draw(button, go, { names: false, colors: false })
		await elapse(400)
		wing.silent = true
		await elapse(3000)
		wing.recall({ '/$ctl/user/1/1/bu/name': 'Talk', '/$ctl/user/1/1/col': '5' })
		wing.silent = false
		await elapse(15000)
		expect(console_.reconnected).toBe(false)
		console_.controls.draw(button, go, opts)
		await elapse(400)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Talk')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
	})

	it('tries again on a reconnect to take over a control whose original mode could not be read', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		wing.values.delete('/$ctl/user/1/1/bu/mode')
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(2500)
		expect(wing.setsTo('/$ctl/user/1/1/bu/mode')).toEqual([])
		await dropAndReconnect(() => {
			wing.values.set('/$ctl/user/1/1/bu/mode', 'MUTE')
		})
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
	}, 25000)

	it('with labels and colours off, a drop during a warning leaves no COMPANION or red behind', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		const off = { names: false, colors: false }
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, off)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('COMPANION')
		await dropAndReconnect()
		console_.controls.draw({ bank: layer1, column: 1, part: 'bu' }, go, off)
		await elapse(300)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
	}, 25000)

	it('a control taken over while the console was unreachable gets its colour and LED back', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		wing.silent = true
		console_.controls.draw({ bank: layer1, column: 2, part: 'bu' }, go, opts)
		await elapse(1500)
		await waitUntilLost()
		await startAgain()
		console_.controls.draw({ bank: layer1, column: 2, part: 'bu' }, go, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/2/col')).toBe('9')
		console_.controls.draw({ bank: layer1, column: 2, part: 'bu' }, empty, opts)
		await elapse(200)
		expect(wing.values.get('/$ctl/user/1/2/bu/mode')).toBe('MUTE')
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/2/bu/name')).toBe('Orig 2')
		expect(wing.values.get('/$ctl/user/1/2/col')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/2/led')).toBe('0')
	}, 25000)
})

describe.each<[string, SimulatedAdapterOptions['semantics']]>([
	['OSC Subscription', 'subscription'],
	['native events', 'native'],
])('WingConsole on a simulated Compact: a button LED shows its val (%s)', (_name, semantics) => {
	const B1 = '/$ctl/user/U1/1/bu'
	const B2 = '/$ctl/user/U1/2/bu'
	const opts = { names: true, colors: true }
	const red = { text: 'Go', color: '#ff0000' }
	const black = { text: 'Go', color: '#000000' }
	let wing: SimulatedWing
	let console_: WingConsole
	let bank: Bank
	const inputs: ControlInput[] = []
	const settle = async (ms = 120) => elapse(ms)

	beforeEach(async () => {
		wing = new SimulatedWing('wing-compact', { ...compactBankValues('U1'), '/$ctl/cfg/cscmode': 'USER' })
		inputs.length = 0
		let ready: View[] | null = null
		console_ = consoleOn(
			wing,
			{ ...DEFAULT_CONNECTION_CONFIG, model: 'compact', views: ['U'], compactWingPage: false },
			{ semantics },
		)
		console_.on('ready', (_info, v) => (ready = v))
		console_.attach({ onInput: (i) => inputs.push(i) })
		console_.start()
		// Only U1 has values: the reads of U2-U4 time out
		await elapse(3000)
		expect(ready).not.toBeNull()
		bank = ready![0].banks[0]
	})

	afterEach(async () => {
		await during(console_.stop())
	})

	it('leaves the LED of a black button off, and lights a coloured one', async () => {
		console_.controls.draw({ bank: bank, column: 1, part: 'bu' }, black, opts)
		console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, red, opts)
		await elapse(200)
		expect(wing.values.get(`${B2}/name`)).toBe('Go')
		await settle()
		expect(wing.ledLit(B1)).toBe(false)
		expect(wing.ledLit(B2)).toBe(true)
		console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, black, opts)
		await elapse(200)
		expect(wing.ledLit(B2)).toBe(false)
		expect(inputs).toEqual([])
	})

	it('lights a black button while it is held, and leaves the release to the WING', async () => {
		console_.controls.draw({ bank: bank, column: 1, part: 'bu' }, black, opts)
		await elapse(200)
		expect(wing.values.get(`${B1}/name`)).toBe('Go')
		await settle()
		const valSets = wing.setsTo(`${B1}/val`).length
		wing.press(B1)
		await elapse(200)
		expect(inputs).toHaveLength(1)
		expect(wing.ledLit(B1)).toBe(true)
		console_.controls.draw({ bank: bank, column: 1, part: 'bu' }, { ...black, led: true }, opts)
		wing.release(B1)
		await elapse(200)
		expect(inputs).toHaveLength(2)
		console_.controls.draw({ bank: bank, column: 1, part: 'bu' }, black, opts)
		await settle(400)
		expect(wing.ledLit(B1)).toBe(false)
		expect(wing.setsTo(`${B1}/val`).length).toBe(valSets)
		expect(inputs.map((i) => i.type)).toEqual(['down', 'up'])
	})

	it('sees every press of a coloured button, and lights it again after each release', async () => {
		console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, red, opts)
		await elapse(200)
		expect(wing.ledLit(B2)).toBe(true)
		await settle()
		for (let press = 1; press <= 3; press++) {
			wing.press(B2)
			await elapse(200)
			expect(inputs.length === press * 2 - 1).toBe(true)
			console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, { ...red, led: true }, opts)
			await settle(30)
			wing.release(B2)
			await elapse(200)
			expect(inputs.length === press * 2).toBe(true)
			console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, red, opts)
			await elapse(200)
			expect(wing.ledLit(B2)).toBe(true)
		}
		await settle()
		expect(inputs.map((i) => i.type)).toEqual(['down', 'up', 'down', 'up', 'down', 'up'])
	})

	it.each([
		['reports', true],
		['does not report', false],
	])('releases a button held through a snapshot recall once, when the WING %s its release', async (_name, reports) => {
		console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, red, opts)
		await elapse(200)
		wing.press(B2)
		await elapse(200)
		wing.recall({ [`${B2}/mode`]: 'MUTE', [`${B2}/name`]: 'Snap' })
		await elapse(500)
		expect(wing.values.get(`${B2}/mode`)).toBe('MIDICCP')
		if (reports) wing.consoleSet(`${B2}/val`, 0)
		await elapse(500)
		expect(inputs.map((i) => i.type)).toEqual(['down', 'up'])
		wing.press(B2)
		await elapse(200)
		wing.release(B2)
		await elapse(200)
		expect(inputs.map((i) => i.type)).toEqual(['down', 'up', 'down', 'up'])
		await elapse(6000)
		expect(wing.ledLit(B2)).toBe(true)
	})

	it('lights a coloured button again after a release even if Companion does not draw it again', async () => {
		console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, red, opts)
		await elapse(200)
		expect(wing.ledLit(B2)).toBe(true)
		await settle()
		wing.press(B2)
		await elapse(200)
		expect(inputs).toHaveLength(1)
		wing.release(B2)
		await elapse(200)
		expect(inputs).toHaveLength(2)
		expect(wing.ledLit(B2)).toBe(false)
		await elapse(200)
		expect(wing.ledLit(B2)).toBe(true)
	})

	it('never takes its own LED writes for presses', async () => {
		for (let i = 0; i < 4; i++) {
			console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, red, opts)
			await settle(20)
			console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, black, opts)
			await settle(20)
		}
		console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, red, opts)
		await settle(400)
		expect(wing.ledLit(B2)).toBe(true)
		expect(inputs).toEqual([])
	})

	it('sees a press right after it lit the button, and a quick tap soon after it unlit it', async () => {
		await settle(150)
		console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, red, opts)
		await elapse(200)
		expect(wing.ledLit(B2)).toBe(true)
		wing.press(B2)
		await elapse(200)
		expect(inputs).toHaveLength(1)
		wing.release(B2)
		await elapse(200)
		expect(inputs).toHaveLength(2)
		console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, red, opts)
		await elapse(200)
		expect(wing.ledLit(B2)).toBe(true)
		console_.controls.draw({ bank: bank, column: 2, part: 'bu' }, black, opts)
		await elapse(200)
		expect(wing.ledLit(B2)).toBe(false)
		// Past the echoes of the write, but within the native source's 250 ms for reports of our own Sets
		await settle(120)
		wing.press(B2)
		await elapse(200)
		expect(inputs).toHaveLength(3)
		wing.release(B2)
		await elapse(200)
		expect(inputs).toHaveLength(4)
		expect(inputs.map((i) => i.type)).toEqual(['down', 'up', 'down', 'up'])
	})
})

describe('WingConsole on a simulated Compact: restores a button that was in MIDI CC mode', () => {
	it("puts back the engineer's val and LED on close", async () => {
		const B1 = '/$ctl/user/U1/1/bu'
		const wing = new SimulatedWing('wing-compact', {
			...compactBankValues('U1'),
			'/$ctl/cfg/cscmode': 'USER',
			'/$ctl/user/U1/1/led': '1',
			[`${B1}/mode`]: 'MIDICCP',
			[`${B1}/ch`]: '2',
			[`${B1}/cc`]: '7',
			[`${B1}/val`]: '100',
		})
		let ready: View[] | null = null
		const console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			model: 'compact',
			views: ['U'],
			compactWingPage: false,
		})
		console_.on('ready', (_info, v) => (ready = v))
		console_.attach({ onInput: () => {} })
		console_.start()
		await elapse(3000)
		expect(ready).not.toBeNull()
		console_.controls.draw(
			{ bank: ready![0].banks[0], column: 1, part: 'bu' },
			{ text: 'Go', color: '#ff0000' },
			{ names: true, colors: true },
		)
		await elapse(200)
		expect(wing.values.get(`${B1}/name`)).toBe('Go')
		wing.press(B1)
		wing.release(B1)
		await elapse(100)
		await during(console_.stop())
		expect(wing.values.get(`${B1}/mode`)).toBe('MIDICCP')
		expect(wing.values.get(`${B1}/val`)).toBe('100')
		expect(wing.values.get('/$ctl/user/U1/1/led')).toBe('1')
		expect(wing.ledLit(B1)).toBe(true)
	})
})

describe('WingConsole on a simulated Compact: logs how many controls it claimed', () => {
	const global_ = globalThis as { SURFACE_LOGGER?: unknown }
	const claimedLogs: string[] = []
	let wing: SimulatedWing
	let console_: WingConsole

	async function connect(values: Record<string, string>, compactWingPage: boolean): Promise<void> {
		claimedLogs.length = 0
		global_.SURFACE_LOGGER = (_source: string, _level: string, message: string) => {
			if (message.startsWith('Claimed')) claimedLogs.push(message)
		}
		wing = new SimulatedWing('wing-compact', { ...values, '/$ctl/cfg/cscmode': 'USER' })
		let ready = false
		console_ = consoleOn(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			model: 'compact',
			views: ['U'],
			compactWingPage,
		})
		console_.on('ready', () => (ready = true))
		console_.start()
		await elapse(5000)
		expect(ready).toBe(true)
	}

	afterEach(async () => {
		await during(console_.stop())
		delete global_.SURFACE_LOGGER
	})

	it('counts only the controls it took over, not those whose mode could not be read', async () => {
		const values = { ...compactBankValues('U1'), ...compactBankValues('U2') }
		delete values['/$ctl/user/U1/1/bu/mode']
		await connect(values, false)
		expect(claimedLogs).toEqual(['Claimed 7 controls on MIDI channel 16'])
	}, 15000)

	it('logs no count at connect on the WING page, where nothing is taken over yet', async () => {
		await connect(compactBankValues('U1'), true)
		await elapse(100)
		expect(claimedLogs).toEqual([])
	})
})
