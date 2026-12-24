import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WingConsole } from '../console.js'
import { DEFAULT_CONNECTION_CONFIG } from '../config.js'
import type { ControlPart, View } from '../wing/banks.js'
import { fakeInitialValues } from './fake-wing.js'
import { SimulatedWing } from './simulated-wing.js'
import { during, elapse, simulatedConsole, useSimulatedTime } from './simulated-adapter.js'

const opts = { names: true, colors: true }
const go = { text: 'Go', color: '#ff0000' }
const empty = { text: '', color: '#000000' }
const BU = '/$ctl/user/1/2/bu'

type Settings = Record<string, string>

const BUTTONS: Settings[] = [
	{ mode: 'SPILL', area: 'L', tgt: 'BUS7' },
	{ mode: 'CHPAGE', ch: '61', pg: 'INPUT' },
	{ mode: 'SHOWCTL', action: 'GOPREV' },
	{ mode: 'FXPAR', fx: 'FX3', par: '6' },
	{ mode: 'MIDICCP', ch: '3', cc: '40', val: '100' },
	{ mode: 'MIDINT', ch: '4', note: '50', val: '9' },
	{ mode: 'MUTE', ch: '12' },
]
const ENCODERS: Settings[] = [
	{ mode: 'FDR', ch: '7' },
	{ mode: 'SSND', send: 'MTX2' },
	{ mode: 'FX', fx: 'FX9', par: '30' },
]
const ORIGINALS: Array<[mode: string, part: ControlPart, original: Settings]> = [
	...BUTTONS.map((original) => [original.mode, 'bu', original] as [string, ControlPart, Settings]),
	...ENCODERS.map((original) => [`encoder ${original.mode}`, 'enc', original] as [string, ControlPart, Settings]),
]

describe('the function a control had before the claim', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let views: readonly View[]

	const pathOf = (part: ControlPart) => `/$ctl/user/1/2/${part}`
	const at = (path: string, settings: Settings): Settings =>
		Object.fromEntries(Object.entries(settings).map(([key, value]) => [`${path}/${key}`, value]))
	const shown = (path: string, original: Settings): Settings =>
		Object.fromEntries(Object.keys(original).map((key) => [key, wing.values.get(`${path}/${key}`) ?? '(none)']))
	const draw = (part: ControlPart, display: typeof go) =>
		console_.controls.draw({ bank: views[0].banks[0], column: 2, part }, display, opts)

	async function connect(extra: Settings = {}, config: Partial<typeof DEFAULT_CONNECTION_CONFIG> = {}): Promise<void> {
		useSimulatedTime()
		wing = new SimulatedWing('ngc-full', { ...fakeInitialValues('ngc-full'), ...extra })
		;({ console_ } = simulatedConsole(wing, { ...DEFAULT_CONNECTION_CONFIG, views: ['1'], ...config }))
		console_.start()
		await elapse(100)
		views = console_.views
	}

	async function claim(part: ControlPart): Promise<void> {
		draw(part, go)
		await elapse(100)
		expect(wing.values.get(`${pathOf(part)}/mode`)).toMatch(/^MIDICC/)
		expect(wing.values.get(`${pathOf(part)}/ch`)).toBe('16')
	}

	afterEach(async () => {
		wing.silent = false
		await during(console_.stop())
		vi.useRealTimers()
	})

	describe.each(ORIGINALS)('%s', (_mode, part, original) => {
		const path = pathOf(part)

		it('comes back when the control is given back', async () => {
			await connect(at(path, original))
			await claim(part)
			draw(part, empty)
			await elapse(100)
			expect(shown(path, original)).toEqual(original)
		})

		it('comes back on close', async () => {
			await connect(at(path, original))
			await claim(part)
			await during(console_.stop())
			expect(shown(path, original)).toEqual(original)
		})

		it('comes back as a snapshot recall during the claim set it', async () => {
			await connect()
			await claim(part)
			wing.recall(at(path, original))
			await elapse(10000)
			await claim(part)
			await during(console_.stop())
			expect(shown(path, original)).toEqual(original)
		})

		it('comes back when the give-back was lost in a drop', async () => {
			await connect(at(path, original))
			await claim(part)
			wing.silent = true
			draw(part, empty)
			await elapse(12000)
			expect(console_.info).toBeNull()
			wing.silent = false
			await elapse(3000)
			expect(shown(path, original)).toEqual(original)
		})

		it('comes back when the give-back was lost and the control was claimed again before the drop was noticed', async () => {
			await connect(at(path, original))
			await claim(part)
			wing.silent = true
			draw(part, empty)
			await elapse(200)
			wing.silent = false
			await claim(part)
			await elapse(3000)
			await during(console_.stop())
			expect(shown(path, original)).toEqual(original)
		})

		it('comes back when only the mode of the give-back arrived before a drop', async () => {
			await connect(at(path, original))
			await claim(part)
			wing.losesSet = (lost) => !lost.endsWith('/mode')
			draw(part, empty)
			wing.losesSet = null
			wing.silent = true
			await elapse(12000)
			draw(part, go)
			wing.silent = false
			await elapse(3000)
			await claim(part)
			await during(console_.stop())
			expect(shown(path, original)).toEqual(original)
		})
	})

	it('writes the mode before its settings, and none of the other children', async () => {
		await connect(at(BU, { mode: 'CHPAGE', ch: '61', pg: 'INPUT' }))
		await claim('bu')
		wing.received.length = 0
		draw('bu', empty)
		await elapse(100)
		const sets = wing.received.filter((m) => m.args.length > 0 && m.address.startsWith(BU))
		expect(sets.map((m) => m.address.slice(BU.length + 1))).toEqual(['mode', 'ch', 'pg', 'name'])
	})

	it("keeps the engineer's own MIDI control that a recall brings back while the mode stays ours", async () => {
		await connect(at(BU, { mode: 'CHPAGE', ch: '61', pg: 'INPUT' }))
		await claim('bu')
		await elapse(10000)
		wing.recall(at(BU, { mode: 'MIDICCP', ch: '3', cc: '40' }))
		await elapse(20000)
		await claim('bu')
		await during(console_.stop())
		expect(shown(BU, { mode: '', ch: '', cc: '' })).toEqual({ mode: 'MIDICCP', ch: '3', cc: '40' })
	})

	it('does not take a lost write of its own channel and CC for a recall', async () => {
		const original = { mode: 'CHPAGE', ch: '61', pg: 'INPUT' }
		await connect(at(BU, original))
		wing.losesSet = (path) => /\/(ch|cc)$/.test(path)
		draw('bu', go)
		await elapse(100)
		wing.losesSet = null
		await elapse(20000)
		await during(console_.stop())
		expect(shown(BU, original)).toEqual(original)
	})

	it.each(['', '/pg'])('leaves a button to the engineer until the Get of "bu%s" is answered', async (child) => {
		const original = { mode: 'CHPAGE', ch: '61', pg: 'INPUT' }
		await connect(at(BU, original))
		wing.losesGet = (path) => path === `${BU}${child}`
		draw('bu', go)
		await elapse(5000)
		expect(wing.setsTo(`${BU}/mode`)).toEqual([])
		expect(wing.setsTo(`${BU}/name`)).toEqual([])
		wing.losesGet = null
		await elapse(10000)
		await claim('bu')
		await during(console_.stop())
		expect(shown(BU, original)).toEqual(original)
	})

	it('reads the known settings of a MIDI mode when the console does not answer for the node', async () => {
		const original = { mode: 'MIDINT', ch: '4', note: '50', val: '9' }
		await connect(at(BU, original))
		wing.losesGet = (path) => path === BU
		draw('bu', go)
		await elapse(3000)
		await claim('bu')
		await during(console_.stop())
		expect(shown(BU, original)).toEqual(original)
	})

	it('leaves a claimed button to the engineer when the settings of a recalled mode cannot be read, then claims it again', async () => {
		const recalled = { mode: 'CHPAGE', ch: '61', pg: 'INPUT', name: 'Snap' }
		await connect(at(BU, { mode: 'SHOWCTL', action: 'GOPREV', name: 'Mine' }))
		await claim('bu')
		wing.losesGet = (path) => path === BU
		wing.recall({ ...at(BU, recalled), '/$ctl/user/1/2/col': '7' })
		await elapse(4000)
		expect(console_.controls.claimedPaths).toEqual([])
		expect(shown(BU, recalled)).toEqual(recalled)
		expect(wing.values.get('/$ctl/user/1/2/col')).toBe('7')
		wing.losesGet = null
		await elapse(10000)
		await claim('bu')
		expect(wing.values.get(`${BU}/name`)).toBe('Go')
		await during(console_.stop())
		expect(shown(BU, recalled)).toEqual(recalled)
		expect(wing.values.get('/$ctl/user/1/2/col')).toBe('7')
	})

	it("keeps the engineer's own MIDI control recalled in a drop that began right after the claim", async () => {
		const recalled = { mode: 'MIDICCP', ch: '3', cc: '40' }
		await connect(at(BU, { mode: 'CHPAGE', ch: '61', pg: 'INPUT' }))
		await claim('bu')
		wing.silent = true
		await elapse(5000)
		wing.recall(at(BU, recalled))
		await elapse(8000)
		expect(console_.info).toBeNull()
		wing.silent = false
		await elapse(3000)
		await claim('bu')
		await during(console_.stop())
		expect(shown(BU, recalled)).toEqual(recalled)
	})

	it.each<Settings>([
		{ mode: 'MUTE', ch: '12' },
		{ mode: 'CHPAGE', ch: '61', pg: 'INPUT' },
		{ mode: 'MIDICCT', ch: '3', cc: '40', val: '0' },
	])('comes back as $mode when only the mode of an earlier give-back was lost', async (original) => {
		await connect(at(BU, original))
		await claim('bu')
		wing.losesSet = (path) => path === `${BU}/mode`
		draw('bu', empty)
		await elapse(1000)
		wing.losesSet = null
		draw('bu', go)
		await elapse(1000)
		await claim('bu')
		await during(console_.stop())
		expect(shown(BU, original)).toEqual(original)
	})

	it.each<Settings>([
		{ mode: 'MUTE', ch: '12' },
		{ mode: 'CHPAGE', ch: '61', pg: 'INPUT' },
		{ mode: 'MIDICCT', ch: '3', cc: '40', val: '0' },
	])('keeps the settings of $mode when only the mode of the claim is lost', async (original) => {
		await connect(at(BU, original))
		wing.losesSet = (path) => path === `${BU}/mode`
		draw('bu', go)
		await elapse(100)
		wing.losesSet = null
		await elapse(20000)
		await claim('bu')
		await during(console_.stop())
		expect(shown(BU, original)).toEqual(original)
	})

	it('is kept when the engineer turns to another mode and back before its settings are read', async () => {
		const original = { mode: 'SHOWCTL', action: 'GOPREV' }
		await connect(at(BU, original))
		await claim('bu')
		await elapse(5000)
		wing.beforeGetReply = (path) => {
			if (path !== BU) return
			wing.beforeGetReply = null
			wing.consoleSet(`${BU}/mode`, 'MIDICCP')
		}
		wing.consoleSet(`${BU}/mode`, 'MIDICCT')
		await elapse(10000)
		await claim('bu')
		await during(console_.stop())
		expect(shown(BU, original)).toEqual(original)
	})

	it('comes back after the set menu and a setup hold, also with Restore when closed off', async () => {
		const original = { mode: 'CHPAGE', ch: '61', pg: 'INPUT' }
		const HOLD = '/$ctl/user/1/1/bu'
		await connect({ ...at(BU, original), ...at(HOLD, original) }, { restoreOnClose: false })
		console_.controls.drawnByPlugin([
			{ bank: views[0].banks[0], column: 2, part: 'bu', kind: 'menu', display: { text: 'Opener', color: '#ffffff' } },
		])
		console_.controls.showPageLockWarning(0)
		await elapse(500)
		for (const path of [BU, HOLD]) expect(wing.values.get(`${path}/mode`)).toBe('MIDICCP')
		await during(console_.stop())
		for (const path of [BU, HOLD]) expect(shown(path, original)).toEqual(original)
	})
})
