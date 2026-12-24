import { afterEach, describe, expect, it, vi } from 'vitest'
import { ControlOwnership, type Route, type TakeBack } from '../ownership/ownership.js'
import { DEFAULT_CONNECTION_CONFIG, type ConnectionConfig } from '../config.js'
import { viewsForModel, type Bank, type View } from '../wing/banks.js'
import { WingLink } from '../wing/link.js'
import { fakeInitialValues } from './fake-wing.js'
import { SimulatedWing } from './simulated-wing.js'
import { during, elapse, SimulatedAdapter, useSimulatedTime } from './simulated-adapter.js'

const opts = { names: true, colors: true }
const unwritten = { names: false, colors: false }
const go = { text: 'Go', color: '#ff0000' }
const empty = { text: '', color: '#000000' }
const BU = '/$ctl/user/1/1/bu'

interface Setup {
	wing: SimulatedWing
	ownership: ControlOwnership
	views: View[]
	layer1: Bank
	held: Set<string>
	/** Console changes of claimed `val` paths above 0, with where they would go */
	presses: Array<{ path: string; to: Route }>
	takenBack: TakeBack[]
	released: string[]
}

let current: { ownership: ControlOwnership; link: WingLink } | undefined

/** Wired to the link as the console wires it. `connected` resolves once the claims at connect are done. */
async function own(
	values: Record<string, string> = {},
	config: Partial<ConnectionConfig> = {},
	options: { echo?: boolean } = {},
): Promise<Setup & { connected: Promise<boolean | undefined> }> {
	useSimulatedTime()
	const model = config.model === 'compact' ? 'wing-compact' : 'ngc-full'
	const wing = new SimulatedWing(model, { ...fakeInitialValues(model), ...values })
	wing.echoRemoteSets = options.echo ?? true
	const link = new WingLink(new SimulatedAdapter(wing))
	const full: ConnectionConfig = { ...DEFAULT_CONNECTION_CONFIG, views: ['1'], ...config }
	const held = new Set<string>()
	const ownership = new ControlOwnership(link, full, (valPath) => held.has(valPath))
	current = { ownership, link }
	const views = viewsForModel(full.model).filter((v) => full.views.includes(v.id))
	const setup: Setup = {
		wing,
		ownership,
		views,
		layer1: views[0].banks[0],
		held,
		presses: [],
		takenBack: [],
		released: [],
	}
	let listening = false
	const watch = () => {
		if (listening) link.watch(ownership.watchedPaths)
	}
	ownership.on('claimsChanged', ({ released }) => {
		setup.released.push(...released)
		watch()
	})
	ownership.on('takenBack', (takeBack) => setup.takenBack.push(takeBack))
	link.on('change', (path, value) => {
		if (ownership.onChange(path, typeof value === 'string' ? value : undefined)) return
		const to = ownership.routeOf(path)
		if (to !== undefined && Number(value) > 0) setup.presses.push({ path, to })
	})
	link.start()
	await elapse(10)
	const connected = ownership.connect(views).then((resumed) => {
		listening = true
		watch()
		return resumed
	})
	return { ...setup, connected }
}

async function connected(
	values: Record<string, string> = {},
	config: Partial<ConnectionConfig> = {},
	options: { echo?: boolean } = {},
): Promise<Setup> {
	const setup = await own(values, config, options)
	await during(setup.connected)
	return setup
}

async function close(): Promise<void> {
	if (!current) return
	const { ownership, link } = current
	current = undefined
	await during(ownership.close())
	await elapse(250)
	link.stop()
}

afterEach(async () => {
	await close()
	vi.useRealTimers()
})

describe('ControlOwnership', () => {
	it('claims a control Companion uses and gives it back with its originals once it is empty', async () => {
		const { wing, ownership, layer1 } = await connected()
		ownership.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(100)
		expect(wing.values.get(`${BU}/mode`)).toBe('MIDICCP')
		expect(wing.values.get(`${BU}/name`)).toBe('Go')
		ownership.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(100)
		expect(wing.values.get(`${BU}/mode`)).toBe('MUTE')
		expect(wing.values.get(`${BU}/name`)).toBe('Orig 1')
	})

	it("routes a page button's press to the navigator, a setup hold's nowhere, and the rest to Companion", async () => {
		const { ownership, layer1 } = await connected()
		ownership.drawnByPlugin([{ bank: layer1, column: 4, part: 'bu', kind: 'page' }])
		ownership.draw({ bank: layer1, column: 4, part: 'bu' }, { text: 'PAGE >', color: '#ffffff' }, opts)
		ownership.draw({ bank: layer1, column: 2, part: 'bu' }, go, opts)
		ownership.showPageLockWarning(0)
		await elapse(500)
		await elapse(100)
		expect(ownership.routeOf('/$ctl/user/1/4/bu/val')).toBe('navigator')
		expect(ownership.routeOf('/$ctl/user/1/1/bd/val')).toBe('nowhere')
		expect(ownership.routeOf('/$ctl/user/1/2/bu/val')).toBe('companion')
		expect(ownership.routeOf('/$ctl/user/1/3/bu/val')).toBeUndefined()
	})

	it('F1: a WING that reports our own Sets: claiming a button and taking it back routes no press', async () => {
		const { wing, ownership, layer1, presses } = await connected({}, {}, { echo: true })
		ownership.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(400)
		wing.consoleSet(`${BU}/mode`, 'SOF')
		await elapse(400)
		expect(wing.values.get(`${BU}/mode`)).toBe('MIDICCP')
		expect(presses).toEqual([])
		wing.press(BU)
		await elapse(10)
		expect(presses).toEqual([{ path: `${BU}/val`, to: 'companion' }])
	})

	it("F3: a label write lost in a network blip keeps the engineer's original", async () => {
		const { wing, ownership, layer1, takenBack } = await connected({ [`${BU}/name`]: 'Engineer' })
		ownership.draw({ bank: layer1, column: 1, part: 'bu' }, { text: 'A', color: '#ff0000' }, opts)
		await elapse(100)
		wing.silent = true
		ownership.draw({ bank: layer1, column: 1, part: 'bu' }, { text: 'B', color: '#ff0000' }, opts)
		await elapse(500)
		wing.silent = false
		await during(ownership.check())
		await elapse(100)
		expect(takenBack).toEqual([])
		expect(wing.values.get(`${BU}/name`)).not.toBe('COMPANION')
		await close()
		expect(wing.values.get(`${BU}/name`)).toBe('Engineer')
	})

	it("F6: an engineer's name and LED edit on a control claimed without labels or colours survives close", async () => {
		const { wing, ownership, layer1, takenBack } = await connected({ [`${BU}/name`]: 'Old', '/$ctl/user/1/1/led': '0' })
		ownership.draw({ bank: layer1, column: 1, part: 'bu' }, go, unwritten)
		await elapse(100)
		expect(wing.values.get(`${BU}/mode`)).toBe('MIDICCP')
		wing.consoleSet(`${BU}/name`, 'Mine')
		wing.consoleSet('/$ctl/user/1/1/led', '1')
		await elapse(300)
		expect(takenBack).toEqual([])
		await close()
		expect(wing.values.get(`${BU}/mode`)).toBe('MUTE')
		expect(wing.values.get(`${BU}/name`)).toBe('Mine')
		expect(wing.values.get('/$ctl/user/1/1/led')).toBe('1')
	})

	it('F7: a button given back while it is held is reported as released', async () => {
		const { wing, ownership, layer1, held, released } = await connected()
		ownership.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(100)
		wing.press(BU)
		held.add(`${BU}/val`)
		ownership.draw({ bank: layer1, column: 1, part: 'bu' }, empty, opts)
		await elapse(100)
		expect(wing.values.get(`${BU}/mode`)).toBe('MUTE')
		expect(released).toEqual([`${BU}/val`])
	})

	it('F7b: a setup hold ends while its button is held: it is reported as released', async () => {
		const { ownership, held, released } = await connected()
		ownership.showPageLockWarning(0)
		await elapse(500)
		held.add('/$ctl/user/1/1/bd/val')
		await elapse(7000)
		expect(released).toContain('/$ctl/user/1/1/bd/val')
	})

	it('F11: an edit made while the connection still reads originals survives close', async () => {
		const { wing, connected: claimed } = await own(
			{ '/$ctl/cfg/cscmode': 'USER' },
			{ model: 'compact', views: ['U'], compactWingPage: false },
		)
		let lost = 0
		wing.losesGet = (path) => path === '/$ctl/user/U1/1/bu/ch' && lost++ === 0
		await elapse(300)
		wing.values.set('/$ctl/user/U2/1/bu/name', 'Mine')
		expect(await during(claimed)).toBe(false)
		await close()
		expect(wing.values.get('/$ctl/user/U2/1/bu/name')).toBe('Mine')
	})

	it('F12: two snapshot recalls in quick succession: the button is taken back and its presses go to Companion', async () => {
		const { wing, ownership, layer1, presses } = await connected()
		ownership.draw({ bank: layer1, column: 1, part: 'bu' }, go, opts)
		await elapse(100)
		wing.recall({ [`${BU}/mode`]: 'SOF', [`${BU}/name`]: 'Snap A' })
		await elapse(30)
		wing.recall({ [`${BU}/mode`]: 'SOF', [`${BU}/name`]: 'Snap B' })
		await elapse(1000)
		expect(wing.values.get(`${BU}/mode`)).toBe('MIDICCP')
		wing.press(BU)
		await elapse(10)
		expect(presses).toEqual([{ path: `${BU}/val`, to: 'companion' }])
		await elapse(6000)
		await close()
		expect(wing.values.get(`${BU}/mode`)).toBe('SOF')
		expect(wing.values.get(`${BU}/name`)).toBe('Snap B')
	})

	it('gives the set menu back when it leaves, and on close', async () => {
		const { wing, ownership, layer1 } = await connected()
		ownership.drawnByPlugin([
			{ bank: layer1, column: 2, part: 'bu', kind: 'menu', display: { text: 'Opener', color: '#ffffff' } },
		])
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/2/bu/name')).toBe('Opener')
		expect(ownership.routeOf('/$ctl/user/1/2/bu/val')).toBe('navigator')
		ownership.drawnByPlugin([])
		await elapse(100)
		expect(wing.values.get('/$ctl/user/1/2/bu/mode')).toBe('MUTE')
		expect(ownership.routeOf('/$ctl/user/1/2/bu/val')).toBeUndefined()
	})
})
