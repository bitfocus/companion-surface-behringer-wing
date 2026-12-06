import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WingConsole } from '../console.js'
import { DEFAULT_CONNECTION_CONFIG } from '../config.js'
import { OscSubscriptionSource } from '../events/osc-subscription.js'
import type { ControlInput } from '../events/decoder.js'
import { banksForModel, type View } from '../wing/banks.js'
import { compactBankValues, fakeInitialValues, FakeWing } from './fake-wing.js'

async function waitFor(check: () => boolean, timeout = 3000): Promise<void> {
	const start = performance.now()
	while (!check()) {
		if (performance.now() - start > timeout) throw new Error('Timed out')
		await new Promise((r) => setTimeout(r, 10))
	}
}

describe('WingConsole against a fake Compact (OSC Subscription)', () => {
	let wing: FakeWing
	let console_: WingConsole
	let ready: View[] | null
	const views: Array<number | null> = []
	const inputs: ControlInput[] = []

	beforeEach(async () => {
		wing = new FakeWing('wing-compact', {
			...compactBankValues('U1'),
			...compactBankValues('U2'),
			...compactBankValues('U3'),
			...compactBankValues('U4'),
			...compactBankValues('D1'),
			'/$ctl/cfg/cscmode': 'USER',
		})
		await wing.start()
		ready = null
		inputs.length = 0
		views.length = 0
		console_ = new WingConsole(
			{
				...DEFAULT_CONNECTION_CONFIG,
				model: 'compact',
				address: '127.0.0.1',
				oscPort: wing.port,
				views: ['U', 'D'],
			},
			(_config, client) => new OscSubscriptionSource(client),
		)
		console_.on('ready', (_info, v) => (ready = v))
		console_.on('viewChanged', (i) => views.push(i))
		console_.attach({ onInput: (i) => inputs.push(i) })
		console_.start()
		await waitFor(() => ready !== null)
		expect(views).toEqual([0])
		views.length = 0
	})

	afterEach(async () => {
		await console_.stop()
		wing.stop()
	})

	it('claims the ticked views, in MIDI CC push mode, and reads which one is shown', () => {
		expect(ready!.map((v) => v.id)).toEqual(['U', 'D'])
		expect(console_.activeView).toBe(0)
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/U1/1/bu/ch')).toBe('16')
		expect(wing.values.get('/$ctl/user/U1/1/bu/val')).toBe('127')
		expect(wing.values.get('/$ctl/user/D1/4/bu/mode')).toBe('MIDICCP')
		// Mode before children, because the children only exist in a MIDI mode
		const order = wing.received.filter((m) => m.address.startsWith('/$ctl/user/U1/1/bu/') && m.args.length > 0)
		expect(order[0].address).toBe('/$ctl/user/U1/1/bu/mode')
		// A Compact bank has no bd or enc
		expect(wing.received.some((m) => m.address.includes('/bd/') || m.address.includes('/enc/'))).toBe(false)
		expect(wing.holder).not.toBeNull()
	})

	it('turns console presses into down and up, and ignores $ twins', async () => {
		wing.press('/$ctl/user/U1/2/bu')
		await waitFor(() => inputs.length === 1)
		wing.release('/$ctl/user/U1/2/bu')
		await waitFor(() => inputs.length === 2)
		await new Promise((r) => setTimeout(r, 50))
		expect(inputs).toEqual([
			{ type: 'down', ref: { bankId: 'U1', column: 2, part: 'bu' } },
			{ type: 'up', ref: { bankId: 'U1', column: 2, part: 'bu' } },
		])
	})

	it('follows the Compact mode to another view, and to one that is not used', async () => {
		wing.consoleSet('/$ctl/cfg/cscmode', 'DCA')
		await waitFor(() => views.length === 1)
		expect(console_.activeView).toBe(1)
		wing.consoleSet('/$ctl/cfg/cscmode', 'BUS')
		await waitFor(() => views.length === 2)
		expect(views).toEqual([1, null])
	})

	it('writes labels and colours, only when they change', async () => {
		const bank = ready![0].banks[0]
		const opts = { names: true, colors: true }
		console_.draw(bank, 3, 'bu', { text: 'Play\nCue 1 with a long name', color: '#ff0000' }, opts)
		console_.draw(bank, 3, 'bu', { text: 'Play\nCue 1 with a long name', color: '#ff0000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/U1/3/led') === '1')
		expect(wing.values.get('/$ctl/user/U1/3/bu/name')).toBe('Play Cue 1 with ')
		expect(wing.values.get('/$ctl/user/U1/3/col')).toBe('9')
		expect(wing.setsTo('/$ctl/user/U1/3/bu/name')).toHaveLength(1)

		console_.draw(bank, 3, 'bu', { text: 'Play', color: '#000000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/U1/3/led') === '0')
		expect(wing.values.get('/$ctl/user/U1/3/col')).toBe('9')
	})

	it('claims a control again when the console changes its mode (snapshot recall)', async () => {
		console_.draw(ready![0].banks[0], 4, 'bu', { text: 'Mine', color: '#ff0000' }, { names: true, colors: true })
		await waitFor(() => wing.values.get('/$ctl/user/U1/4/bu/name') === 'Mine')
		wing.values.set('/$ctl/user/U1/4/bu/mode', 'MUTE')
		wing.values.set('/$ctl/user/U1/4/bu/name', 'Recalled')
		await console_.verifyNow()
		await waitFor(() => wing.values.get('/$ctl/user/U1/4/bu/name') === 'Mine')
		expect(wing.values.get('/$ctl/user/U1/4/bu/mode')).toBe('MIDICCP')
	})

	it('restores the original settings on stop', async () => {
		console_.draw(ready![0].banks[0], 1, 'bu', { text: 'Go', color: '#00ff00' }, { names: true, colors: true })
		await waitFor(() => wing.values.get('/$ctl/user/U1/1/bu/name') === 'Go')
		await console_.stop()
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Orig 1')
		expect(wing.values.get('/$ctl/user/U1/1/col')).toBe('3')
		expect(wing.values.get('/$ctl/user/U1/1/led')).toBe('0')
	})
})

describe('WingConsole configured for another console type', () => {
	it('claims nothing and opens no surface when the console reports another model', async () => {
		const wing = new FakeWing('ngc-full', fakeInitialValues('ngc-full'))
		await wing.start()
		let ready = false
		const console_ = new WingConsole(
			{ ...DEFAULT_CONNECTION_CONFIG, model: 'rack', address: '127.0.0.1', oscPort: wing.port, views: ['1'] },
			(_config, client) => new OscSubscriptionSource(client),
		)
		console_.on('ready', () => (ready = true))
		console_.start()
		try {
			await waitFor(() => console_.info !== null)
			await new Promise((r) => setTimeout(r, 200))
			expect(ready).toBe(false)
			expect(console_.views).toEqual([])
			expect(wing.received.some((m) => m.address.startsWith('/$ctl/'))).toBe(false)
			// The single Subscription stays free for the Wing module
			expect(wing.received.some((m) => m.address === '/*S')).toBe(false)
			expect(wing.holder).toBeNull()
		} finally {
			await console_.stop()
			wing.stop()
		}
	})
})

describe('WingConsole whose console is replaced by one of another type', () => {
	it('drops the earlier claims, releases the Subscription and restores nothing on stop', async () => {
		const full = new FakeWing('ngc-full', fakeInitialValues('ngc-full'))
		await full.start()
		const port = full.port
		const console_ = new WingConsole(
			{ ...DEFAULT_CONNECTION_CONFIG, address: '127.0.0.1', oscPort: port, views: ['1'] },
			(_config, client) => new OscSubscriptionSource(client),
		)
		let ready = false
		let lost = false
		console_.on('ready', () => (ready = true))
		console_.on('lost', () => (lost = true))
		console_.start()
		const compact = new FakeWing('wing-compact', fakeInitialValues('wing-compact'))
		try {
			await waitFor(() => ready)
			expect(full.holder).not.toBeNull()

			// The full console goes away; jump the clock so it is noticed as lost at the next check
			full.stop()
			await new Promise((r) => setTimeout(r, 100)) // let replies still in flight arrive first
			const realNow = Date.now
			const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 11000)
			await waitFor(() => lost, 8000)
			now.mockRestore()

			// A Compact answers at the same address
			await compact.start(port)
			await waitFor(() => console_.info?.model === 'compact', 8000)
			await new Promise((r) => setTimeout(r, 200))
			expect(console_.views).toEqual([])

			await console_.stop()
			expect(compact.received.some((m) => m.address.startsWith('/$ctl/'))).toBe(false)
			expect(compact.received.some((m) => m.address === '/*S')).toBe(false)
			expect(compact.holder).toBeNull()
		} finally {
			await console_.stop()
			full.stop()
			compact.stop()
		}
	}, 25000)
})

describe('WingConsole on a fake full WING, with layers 1, 2, 4 and 9 chosen', () => {
	async function connect(views: string[]) {
		const wing = new FakeWing('ngc-full', fakeInitialValues('ngc-full'))
		await wing.start()
		const console_ = new WingConsole(
			{ ...DEFAULT_CONNECTION_CONFIG, address: '127.0.0.1', oscPort: wing.port, views },
			(_config, client) => new OscSubscriptionSource(client),
		)
		let ready: View[] | null = null
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		return { wing, console_, ready: () => ready }
	}

	it('takes over only the chosen layers, in layer order, and leaves the others untouched', async () => {
		const { wing, console_, ready } = await connect(['1', '2', '4', '9'])
		try {
			await waitFor(() => ready() !== null)
			expect(ready()!.map((v) => v.id)).toEqual(['1', '2', '4', '9'])
			// A draw for a layer that is not chosen (it can't come from the surface, but must not reach the WING)
			const opts = { names: true, colors: true }
			for (const bank of banksForModel('full')) console_.draw(bank, 1, 'bu', { text: 'Go', color: '#ff0000' }, opts)
			for (const layer of [1, 2, 4, 9]) {
				await waitFor(() => wing.values.get(`/$ctl/user/${layer}/1/bu/mode`) === 'MIDICCP')
			}
			await new Promise((r) => setTimeout(r, 50))
			const touched = (layer: number) =>
				wing.received.some((m) => m.address.startsWith(`/$ctl/user/${layer}/`) && m.args.length > 0)
			for (const layer of [3, 5, 8, 10, 16]) expect(touched(layer)).toBe(false)
			expect(wing.values.get('/$ctl/user/3/1/bu/mode')).toBe('MUTE')
		} finally {
			await console_.stop()
			wing.stop()
		}
	})

	it('ignores a turned encoder on a layer that is not chosen', async () => {
		const { wing, console_, ready } = await connect(['1'])
		const inputs: ControlInput[] = []
		console_.attach({ onInput: (i) => inputs.push(i) })
		try {
			await waitFor(() => ready() !== null)
			console_.draw(ready()![0].banks[0], 1, 'enc', { text: 'Gain', color: '#000000' }, { names: true, colors: true })
			await waitFor(() => wing.values.get('/$ctl/user/1/1/enc/mode') === 'MIDICC')
			// Near the end of its range, so a claimed encoder would be re-centred
			wing.consoleSet('/$ctl/user/3/1/enc/val', 120)
			wing.consoleSet('/$ctl/user/1/1/enc/val', 120)
			// The claim parks it at 64; a second 64 is the re-centre
			await waitFor(() => wing.setsTo('/$ctl/user/1/1/enc/val').length === 2)
			await new Promise((r) => setTimeout(r, 50))
			expect(wing.setsTo('/$ctl/user/3/1/enc/val')).toEqual([])
			expect(inputs.map((i) => i.ref.bankId)).toEqual(['1'])
		} finally {
			await console_.stop()
			wing.stop()
		}
	})

	it('claims nothing and opens no surface when no layer is chosen', async () => {
		const { wing, console_, ready } = await connect([])
		try {
			await waitFor(() => console_.info !== null)
			await new Promise((r) => setTimeout(r, 200))
			expect(ready()).toBeNull()
			expect(wing.received.some((m) => m.address.startsWith('/$ctl/user/') && m.args.length > 0)).toBe(false)
		} finally {
			await console_.stop()
			wing.stop()
		}
	})
})

describe('WingConsole on a fake full WING: takes over only the controls Companion uses', () => {
	let wing: FakeWing
	let console_: WingConsole
	let views: View[]
	const inputs: ControlInput[] = []
	const opts = { names: true, colors: true }
	const writes = (prefix: string) => wing.received.filter((m) => m.address.startsWith(prefix) && m.args.length > 0)

	async function connect(config: Partial<typeof DEFAULT_CONNECTION_CONFIG> = {}) {
		wing = new FakeWing('ngc-full', {
			...fakeInitialValues('ngc-full'),
			'/$ctl/user/1/1/enc/mode': 'GAIN',
			'/$ctl/user/1/1/enc/name': 'Orig enc',
		})
		await wing.start()
		inputs.length = 0
		let ready: View[] | null = null
		console_ = new WingConsole(
			{ ...DEFAULT_CONNECTION_CONFIG, address: '127.0.0.1', oscPort: wing.port, views: ['1', '2'], ...config },
			(_config, client) => new OscSubscriptionSource(client),
		)
		console_.on('ready', (_info, v) => (ready = v))
		console_.attach({ onInput: (i) => inputs.push(i) })
		console_.start()
		await waitFor(() => ready !== null)
		views = ready!
	}

	afterEach(async () => {
		await console_.stop()
		wing.stop()
	})

	it('writes nothing to the custom controls at start', async () => {
		await connect()
		await new Promise((r) => setTimeout(r, 100))
		expect(writes('/$ctl/user/')).toEqual([])
	})

	it('takes over a control when its button is used: MIDI CC, then its label and the column colour', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', { text: 'Go', color: '#ff0000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
		// The rest of the column is the engineer's
		expect(writes('/$ctl/user/1/1/enc/')).toEqual([])
		expect(writes('/$ctl/user/1/1/bd/')).toEqual([])
		expect(writes('/$ctl/user/1/2/')).toEqual([])
	})

	it('leaves an empty control alone: blank text (or spaces) and black', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 2, 'bu', { text: '', color: '#000000' }, opts)
		console_.draw(layer1, 2, 'bd', { text: '   ', color: '#000000' }, opts)
		console_.draw(layer1, 2, 'enc', { text: undefined, color: undefined }, opts)
		await new Promise((r) => setTimeout(r, 100))
		expect(writes('/$ctl/user/')).toEqual([])
	})

	it('counts black text-less buttons with a colour, and text on black, as used', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 2, 'bu', { text: '', color: '#00ff00' }, opts)
		console_.draw(layer1, 3, 'bu', { text: 'X', color: '#000000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/2/bu/mode') === 'MIDICCP')
		await waitFor(() => wing.values.get('/$ctl/user/1/3/bu/mode') === 'MIDICCP')
	})

	it('gives a control back at once when its button is emptied, even with "Restore when closed" off', async () => {
		await connect({ restoreOnClose: false })
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'enc', { text: 'Gain', color: '#ff0000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/enc/name') === 'Gain')
		expect(wing.values.get('/$ctl/user/1/1/enc/mode')).toBe('MIDICC')

		console_.draw(layer1, 1, 'enc', { text: '', color: '#000000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/enc/mode') === 'GAIN')
		expect(wing.values.get('/$ctl/user/1/1/enc/name')).toBe('Orig enc')
		// No control of the column is used any more: its colour and LED are the engineer's again
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
	})

	it("records the originals again on every takeover, so the engineer's latest version comes back", async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', { text: 'Go', color: '#ff0000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		console_.draw(layer1, 1, 'bu', { text: '', color: '#000000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Orig 1')

		// The engineer changes the control while Companion does not use it
		wing.consoleSet('/$ctl/user/1/1/bu/mode', 'TAP')
		wing.consoleSet('/$ctl/user/1/1/bu/name', 'Tap tempo')
		wing.consoleSet('/$ctl/user/1/1/col', '5')

		console_.draw(layer1, 1, 'bu', { text: 'Go again', color: '#ff0000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go again')
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('9')
		console_.draw(layer1, 1, 'bu', { text: '', color: '#000000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Tap tempo')
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('TAP')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('5')
	})

	it('ends in the latest state after quick used/empty changes', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		const used = { text: 'Go', color: '#ff0000' }
		const empty = { text: '', color: '#000000' }
		console_.draw(layer1, 1, 'bu', used, opts)
		console_.draw(layer1, 1, 'bu', empty, opts)
		console_.draw(layer1, 1, 'bu', used, opts)
		console_.draw(layer1, 2, 'bu', used, opts)
		console_.draw(layer1, 2, 'bu', empty, opts)
		await new Promise((r) => setTimeout(r, 200))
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
		console_.draw(layer1, 1, 'enc', { text: 'Enc', color: '#00cc00' }, opts) // green, 5
		await waitFor(() => col() === '5')
		console_.draw(layer1, 1, 'bd', { text: 'Down', color: '#ff8000' }, opts) // orange, 8
		await waitFor(() => col() === '8')
		console_.draw(layer1, 1, 'bu', { text: 'Up', color: '#ff0000' }, opts) // red, 9
		await waitFor(() => col() === '9')

		console_.draw(layer1, 1, 'bu', { text: '', color: '#000000' }, opts)
		await waitFor(() => col() === '8')
		console_.draw(layer1, 1, 'bd', { text: '', color: '#000000' }, opts)
		await waitFor(() => col() === '5')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
		console_.draw(layer1, 1, 'enc', { text: '', color: '#000000' }, opts)
		await waitFor(() => col() === '3')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('0')
	})

	it('ignores presses and turns of controls not taken over, and takes them in once taken over', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		wing.press('/$ctl/user/1/2/bu')
		wing.consoleSet('/$ctl/user/1/2/enc/val', 120)
		await new Promise((r) => setTimeout(r, 100))
		expect(inputs).toEqual([])
		expect(wing.setsTo('/$ctl/user/1/2/enc/val')).toEqual([])
		wing.release('/$ctl/user/1/2/bu')

		console_.draw(layer1, 2, 'bu', { text: 'Go', color: '#ff0000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/2/bu/mode') === 'MIDICCP')
		wing.press('/$ctl/user/1/2/bu')
		await waitFor(() => inputs.length === 1)
		expect(inputs).toEqual([{ type: 'down', ref: { bankId: '1', column: 2, part: 'bu' } }])

		// Given back: ignored again
		console_.draw(layer1, 2, 'bu', { text: '', color: '#000000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/2/bu/mode') === 'MUTE')
		wing.release('/$ctl/user/1/2/bu')
		wing.press('/$ctl/user/1/2/bu')
		await new Promise((r) => setTimeout(r, 100))
		expect(inputs).toHaveLength(1)
	})

	it('checks only the controls taken over', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', { text: 'Go', color: '#ff0000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		const gets = () => wing.received.filter((m) => m.address.endsWith('/mode') && m.args.length === 0)
		const before = gets().length
		await console_.verifyNow()
		expect(
			gets()
				.slice(before)
				.map((m) => m.address),
		).toEqual(['/$ctl/user/1/1/bu/mode'])
	})

	it('restores only the controls taken over when closed with "Restore when closed" on', async () => {
		await connect()
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', { text: 'Go', color: '#ff0000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		const before = wing.received.length
		await console_.stop()
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Orig 1')
		expect(wing.values.get('/$ctl/user/1/1/col')).toBe('3')
		const restored = wing.received.slice(before).filter((m) => m.args.length > 0 && m.address.startsWith('/$ctl/user/'))
		expect(restored.every((m) => m.address.startsWith('/$ctl/user/1/1/'))).toBe(true)
		expect(restored.some((m) => m.address.includes('/enc/') || m.address.includes('/bd/'))).toBe(false)
	})

	it('keeps its controls when Companion blanks the surface, and turns only their LEDs off', async () => {
		await connect()
		await waitFor(() => console_.activeView === 0)
		console_.draw(views[0].banks[0], 1, 'bu', { text: 'Go', color: '#ff0000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/led') === '1')
		console_.blank()
		await waitFor(() => wing.values.get('/$ctl/user/1/1/led') === '0')
		await new Promise((r) => setTimeout(r, 50))
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Go')
		expect(writes('/$ctl/user/1/2/')).toEqual([])
	})

	it('leaves the controls taken over in place when closed with "Restore when closed" off', async () => {
		await connect({ restoreOnClose: false })
		console_.draw(views[0].banks[0], 1, 'bu', { text: 'Go', color: '#ff0000' }, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		await console_.stop()
		expect(wing.values.get('/$ctl/user/1/1/bu/mode')).toBe('MIDICCP')
	})
})
