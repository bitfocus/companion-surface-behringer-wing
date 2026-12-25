import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SurfaceContext } from '@companion-surface/base'
import type { WingConsole } from '../console.js'
import { DEFAULT_CONNECTION_CONFIG, parseConnectionConfig, SURFACE_CONFIG_FIELDS } from '../config.js'
import { createGrid } from '../grid.js'
import { WingSurface } from '../surface.js'
import { defaultSetTimer, type SetTimer } from '../navigator/pages.js'
import { Navigator } from '../navigator/navigator.js'
import { fakeInitialValues } from './fake-wing.js'
import { SimulatedWing } from './simulated-wing.js'
import { during, elapse, simulatedConsole, useSimulatedTime } from './simulated-adapter.js'
import {
	closeHosts,
	compactHost,
	type CompanionHost,
	fullHost,
	shownName,
	tap,
	warnedPageLock,
} from './companion-host.js'

beforeEach(() => useSimulatedTime())
afterEach(async () => {
	await closeHosts()
	vi.useRealTimers()
})

function fakeContext() {
	const calls: string[] = []
	const context = {
		isLocked: false,
		capabilities: { supportsNonSquareButtons: undefined, supportsLeds: undefined },
		disconnect: (error: Error) => calls.push(`disconnect ${error.message}`),
		keyDownById: (id: string) => calls.push(`down ${id}`),
		keyUpById: (id: string) => calls.push(`up ${id}`),
		keyDownUpById: (id: string) => calls.push(`tap ${id}`),
		rotateLeftById: (id: string) => calls.push(`left ${id}`),
		rotateRightById: (id: string) => calls.push(`right ${id}`),
		rotateById: (id: string, delta: number) => calls.push(`rotate ${id} ${delta}`),
		changePage: (forward: boolean) => calls.push(forward ? 'page+' : 'page-'),
		sendVariableValue: () => {},
	} satisfies SurfaceContext
	return { context, calls }
}

type PageContent = Record<string, { text: string; color?: string }>

/**
 * Companion's side of a surface: it is on one page, and draws that page's buttons after every page change (only
 * if page changes are allowed for the surface). Draws come a little later, as over the host's IPC.
 */
class FakeCompanion {
	readonly calls: string[]
	readonly pagesDrawn: number[] = []
	readonly context: SurfaceContext
	surface: WingSurface | undefined
	page: number
	readonly #pages: Record<number, PageContent>
	readonly #signal = new AbortController().signal

	constructor(page: number, pages: Record<number, PageContent>, canChangePage = true) {
		this.page = page
		this.#pages = pages
		const fake = fakeContext()
		this.calls = fake.calls
		this.context = {
			...fake.context,
			changePage: (forward: boolean) => {
				fake.context.changePage(forward)
				if (!canChangePage) return
				this.page += forward ? 1 : -1
				const page = this.page
				setTimeout(() => {
					if (this.page === page) this.drawPage().catch(() => {})
				}, 5)
			},
		}
	}

	async drawPage(): Promise<void> {
		const page = this.page
		this.pagesDrawn.push(page)
		for (const [controlId, button] of Object.entries(this.#pages[page] ?? {})) {
			await this.surface?.draw(this.#signal, { controlId, pageNumber: page, pressed: false, ...button })
		}
	}
}

/** The Compact defaults these tests were written for, before User started on page 11 at the WING page */
const BEFORE_DEFAULTS = {
	compactUserFirstPage: 1,
	compactUserLastPage: 0,
	compactWrap: true,
	compactWingPage: false,
}

const HOLD_MS = 600
const navigators = new WeakMap<WingConsole, Navigator>()

/** One navigator per console, as remote.ts holds one per connection. `holdTimer` gets only the page-button holds. */
function navigatorOf(console_: WingConsole, holdTimer?: SetTimer): Navigator {
	let navigator = navigators.get(console_)
	if (!navigator) {
		const setTimer: SetTimer = (fn, ms) => (holdTimer && ms === HOLD_MS ? holdTimer : defaultSetTimer)(fn, ms)
		navigator = new Navigator(console_.config, { now: () => Date.now(), setTimer })
		navigators.set(console_, navigator)
	}
	return navigator
}

const STUCK_WARNING = 'Follows the layer selected on the WING'

describe('WingSurface on a simulated full WING, layers 2 and 5 chosen, on pages 20-21', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let surface: WingSurface | undefined
	const warnings: string[] = []
	const global_ = globalThis as { SURFACE_LOGGER?: unknown }

	const pages: Record<number, PageContent> = {
		5: { 'bu-1': { text: 'Wrong page' } },
		20: { 'bu-1': { text: 'Layer 2', color: '#ff0000' }, 'bu-2': { text: '', color: '#000000' } },
		21: { 'bu-3': { text: 'Later', color: '#ff0000' }, 'enc-4': { text: 'Gain' }, 'bu-4': { text: '' } },
	}

	beforeEach(async () => {
		warnings.length = 0
		global_.SURFACE_LOGGER = (_source: string, level: string, message: string) => {
			if (level === 'warn') warnings.push(message)
		}
		wing = new SimulatedWing('ngc-full', { ...fakeInitialValues('ngc-full'), '/$ctl/user/sel': '2' })
		console_ = simulatedConsole(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			views: ['2', '5'],
			startPage: 20,
		}).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		await elapse(10)
		expect(ready).toBe(true)
	})

	afterEach(async () => {
		if (surface) await during(surface.close())
		surface = undefined
		await during(console_.stop())
		delete global_.SURFACE_LOGGER
	})

	async function open(companion: FakeCompanion): Promise<string[]> {
		surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			navigatorOf(console_),
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		await surface.init()
		await companion.drawPage()
		return companion.calls
	}

	/** Whether anything was set on a path that starts with `prefix` and ends with `suffix` */
	const written = (prefix: string, suffix = '') =>
		wing.received.some((m) => m.address.startsWith(prefix) && m.address.endsWith(suffix) && m.args.length > 0)
	const modeSets = () => wing.received.filter((m) => m.address.endsWith('/mode') && m.args.length > 0).length

	it('closes with a stop, not a lost console, when the connection is stopped', async () => {
		const companion = new FakeCompanion(5, pages)
		const calls = await open(companion)
		const logged: string[] = []
		global_.SURFACE_LOGGER = (_source: string, level: string, message: string) => {
			if (level === 'error' || message.includes('stopped responding')) logged.push(message)
		}
		await during(console_.stop())
		expect(logged).toEqual([])
		const closes = calls.filter((call) => call.startsWith('disconnect'))
		expect(closes).toEqual(['disconnect The connection was stopped'])
	})

	it("visits every layer's page once at start, then ends on the shown layer's page", async () => {
		const companion = new FakeCompanion(5, pages)
		await open(companion)
		await elapse(530)
		expect(companion.pagesDrawn.filter((p) => p >= 20)).toHaveLength(3)
		expect(companion.pagesDrawn.filter((p) => p >= 20)).toEqual([20, 21, 20])
		expect(companion.page).toBe(20)
		await elapse(10)
		expect(wing.values.get('/$ctl/user/2/1/bu/name')).toBe('Layer 2')
		expect(wing.setsTo('/$ctl/user/2/1/bu/name')).toEqual(['Layer 2'])
	})

	it('restores a layer left during the scan when the connection closes', async () => {
		await open(new FakeCompanion(20, pages))
		await elapse(100)
		expect(wing.values.get('/$ctl/user/2/1/bu/name')).toBe('Layer 2')
		wing.consoleSet('/$ctl/user/sel', 5)
		await elapse(3000)
		expect(wing.values.get('/$ctl/user/5/3/bu/name')).toBe('Later')
		await during(console_.stop())
		expect(wing.values.get('/$ctl/user/2/1/bu/mode')).toBe('MUTE')
		expect(wing.values.get('/$ctl/user/2/1/bu/name')).toBe('Orig 1')
		expect(wing.values.get('/$ctl/user/2/1/col')).toBe('3')
	})

	it("takes over every layer's used controls during the scan, but writes only the shown layer's labels", async () => {
		const companion = new FakeCompanion(5, pages)
		await open(companion)
		await elapse(530)
		expect(wing.values.get('/$ctl/user/5/3/bu/mode')).toBe('MIDICCP')
		await elapse(10)
		expect(wing.values.get('/$ctl/user/5/4/enc/mode')).toBe('MIDICC')
		await elapse(10)
		expect(wing.values.get('/$ctl/user/2/1/bu/mode')).toBe('MIDICCP')
		await elapse(300)
		// Layer 5 is not shown: no labels, colours or LEDs written there
		for (const suffix of ['/name', '/col', '/led']) expect(written('/$ctl/user/5/', suffix)).toBe(false)
		// Empty controls stay the engineer's
		expect(written('/$ctl/user/2/2/')).toBe(false)
		expect(written('/$ctl/user/5/4/bu')).toBe(false)

		// Switching to layer 5 needs no takeover: only its labels are written
		const before = modeSets()
		wing.consoleSet('/$ctl/user/sel', 5)
		await elapse(10)
		expect(wing.values.get('/$ctl/user/5/3/bu/name')).toBe('Later')
		await elapse(10)
		expect(wing.values.get('/$ctl/user/5/4/enc/name')).toBe('Gain')
		expect(modeSets()).toBe(before)
	})

	it("still takes over every layer's used controls after a Save during the scan", async () => {
		await open(new FakeCompanion(5, pages))
		await elapse(100)
		expect(console_.updateConfig({ ...console_.config, restoreOnClose: false })).toBe(true)
		await elapse(1000)
		expect(wing.values.get('/$ctl/user/2/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/5/3/bu/mode')).toBe('MIDICCP')
	})

	it('takes over by the new pages after a Save during the scan that changes First page', async () => {
		const companion = new FakeCompanion(5, { ...pages, 30: pages[20], 31: pages[21] })
		await open(companion)
		await elapse(100)
		expect(console_.updateConfig({ ...console_.config, startPage: 30 })).toBe(true)
		await elapse(1500)
		expect(companion.pagesDrawn.filter((page) => page >= 30)).toEqual([30, 31, 30])
		expect(companion.page).toBe(30)
		expect(wing.values.get('/$ctl/user/2/1/bu/mode')).toBe('MIDICCP')
		expect(wing.values.get('/$ctl/user/5/3/bu/mode')).toBe('MIDICCP')
	})

	it('corrects a First page stored past page 99 without a reconnect', async () => {
		const stored = { model: 'full', layers: '2, 5', startPage: 150 }
		const other = simulatedConsole(wing, parseConnectionConfig(stored)).console_
		expect(other.updateConfig(parseConnectionConfig({ ...stored, startPage: 20 }))).toBe(true)
	})

	it('takes over only the page it sees if page changes are not allowed, and warns', async () => {
		const companion = new FakeCompanion(20, pages, false)
		await open(companion)
		await elapse(1760)
		expect(warnings).toContainEqual(expect.stringContaining(STUCK_WARNING))
		// After the 6 s PAGE LOCK? warning
		await elapse(7010)
		expect(wing.values.get('/$ctl/user/2/1/bu/name')).toBe('Layer 2')
		await elapse(300)
		expect(written('/$ctl/user/5/')).toBe(false)
		expect(warnings.filter((w) => w.includes(STUCK_WARNING))).toHaveLength(1)
	}, 15000)

	it('shows PAGE LOCK? on the console once when page changes are not allowed, in red for 6 s', async () => {
		const companion = new FakeCompanion(5, pages, false)
		await open(companion)
		await elapse(1520)
		expect(wing.values.get('/$ctl/user/2/1/bu/name')).toBe('PAGE LOCK?')
		expect(wing.values.get('/$ctl/user/2/1/col')).toBe('9')
		await elapse(7000)
		expect(wing.values.get('/$ctl/user/2/1/bu/name')).toBe('Wrong page')
		const shown = wing.received.filter((m) => m.address.endsWith('/name') && m.args[0]?.value === 'PAGE LOCK?')
		expect(new Set(shown.map((m) => m.address))).toEqual(
			new Set(['/$ctl/user/2/1/enc/name', '/$ctl/user/2/1/bu/name', '/$ctl/user/2/1/bd/name']),
		)
		expect(shown).toHaveLength(3)
	}, 15000)

	it('stops writing, defending and restoring the colour as soon as Write button colours is off', async () => {
		await open(new FakeCompanion(20, pages))
		await elapse(3000)
		const col = () => wing.values.get('/$ctl/user/2/1/col')
		expect(col()).toBe('9')
		await surface!.updateConfig({ writeColors: false })
		wing.consoleSet('/$ctl/user/2/1/col', 5)
		await elapse(500)
		expect(col()).toBe('5')
		expect(wing.values.get('/$ctl/user/2/1/bu/name')).toBe('Layer 2')

		await surface!.updateConfig({ writeColors: true })
		await elapse(100)
		expect(col()).toBe('9')

		await surface!.updateConfig({ writeColors: false })
		const written = wing.setsTo('/$ctl/user/2/1/col').length
		await during(console_.stop())
		expect(wing.setsTo('/$ctl/user/2/1/col')).toHaveLength(written)
	})

	it('sends presses and turns of the shown layer to the grid, and ignores other layers', async () => {
		const companion = new FakeCompanion(20, {
			20: { 'bd-3': { text: 'Used' }, 'enc-1': { text: 'Used' } },
			21: { 'bu-1': { text: 'Used' } },
		})
		const calls = await open(companion)
		await elapse(10)
		expect(wing.values.get('/$ctl/user/2/1/enc/mode')).toBe('MIDICC')
		await elapse(10)
		expect(wing.values.get('/$ctl/user/2/3/bd/mode')).toBe('MIDICCP')
		await elapse(520)
		expect(wing.values.get('/$ctl/user/5/1/bu/mode')).toBe('MIDICCP')
		wing.press('/$ctl/user/2/3/bd')
		wing.consoleSet('/$ctl/user/2/1/enc/val', 66)
		wing.press('/$ctl/user/5/1/bu') // layer 5 is not shown
		await elapse(10)
		expect(calls).toContain('rotate enc-1 2')
		wing.release('/$ctl/user/2/3/bd')
		await elapse(10)
		expect(calls).toContain('up bd-3')
		expect(calls.filter((c) => !c.startsWith('page'))).toEqual(['down bd-3', 'rotate enc-1 2', 'up bd-3'])
	})
})

describe('WingSurface on a simulated full WING, layers typed as "9, 1-4" from page 10', () => {
	it('puts the layers in number order on pages 10-14: layer 1 on page 10, layer 9 on page 14', async () => {
		const wing = new SimulatedWing('ngc-full', { ...fakeInitialValues('ngc-full'), '/$ctl/user/sel': '9' })
		const config = parseConnectionConfig({
			model: 'full',
			layers: '9, 1-4',
			startPage: 10,
		})
		const console_ = simulatedConsole(wing, config).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const empty = { 'bu-1': { text: '' } }
		const companion = new FakeCompanion(10, { 10: empty, 11: empty, 12: empty, 13: empty, 14: empty })
		const surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			navigatorOf(console_),
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		const pageCalls = () => companion.calls.filter((c) => c.startsWith('page'))
		try {
			await elapse(10)
			expect(ready).toBe(true)
			expect(console_.views.map((v) => v.id)).toEqual(['1', '2', '3', '4', '9'])
			await surface.init()

			// Layer 9 is shown: the scan visits pages 10 to 14 and stays on 14
			await companion.drawPage()
			await elapse(1030)
			expect(companion.pagesDrawn).toHaveLength(5)
			await elapse(400)
			expect(companion.pagesDrawn).toEqual([10, 11, 12, 13, 14])
			expect(pageCalls()).toEqual(['page+', 'page+', 'page+', 'page+'])

			// Layer 1 is selected: back to page 10
			companion.calls.length = 0
			wing.consoleSet('/$ctl/user/sel', 1)
			await elapse(10)
			expect(pageCalls()).toHaveLength(4)
			expect(pageCalls()).toEqual(['page-', 'page-', 'page-', 'page-'])
		} finally {
			await during(surface.close())
			await during(console_.stop())
		}
	})
})

describe('WingSurface on a simulated full WING, layers "1-4, 9" with sets 21-25 and 31-33', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let surface: WingSurface
	let companion: FakeCompanion
	const raw = { model: 'full', layers: '1-4, 9', sets: '21-25, 31-33', startPage: 5 }
	const used = (text: string) => ({ 'bu-1': { text } })
	const pages: Record<number, PageContent> = {
		7: used('Outside'),
		21: used('Set 1, layer 1'),
		22: used('Set 1, layer 2'),
		23: used(''),
		24: used(''),
		25: used('Set 1, layer 9'),
		31: used('Set 2, layer 1'),
		32: used('Set 2, layer 2'),
		33: used('Set 2, layer 3'),
	}
	const pageCalls = () => companion.calls.filter((c) => c.startsWith('page'))
	const settle = async () => elapse(1600)

	/** As "Surface: Set to page" in Companion: the surface moves, and the new page is drawn */
	async function companionGoesTo(page: number): Promise<void> {
		companion.page = page
		await companion.drawPage()
	}

	beforeEach(async () => {
		wing = new SimulatedWing('ngc-full', fakeInitialValues('ngc-full'))
		console_ = simulatedConsole(wing, parseConnectionConfig({ ...raw })).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		companion = new FakeCompanion(21, pages)
		surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			navigatorOf(console_),
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		await elapse(10)
		expect(ready).toBe(true)
		await surface.init()
		await companion.drawPage()
		// The first set is current: the scan visits its pages and ends on layer 1's
		await elapse(1290)
		expect(companion.pagesDrawn.at(-1)).toBe(21)
		expect(companion.pagesDrawn).toContain(25)
		await settle()
		companion.calls.length = 0
	})

	afterEach(async () => {
		await during(surface.close())
		await during(console_.stop())
	})

	it('enters the set of a page Companion goes to, and selects the layer that shows that page', async () => {
		expect(wing.values.get('/$ctl/user/9/1/bu/mode')).toBe('MIDICCP')
		await companionGoesTo(33)
		await elapse(10)
		expect(wing.values.get('/$ctl/user/sel')).toBe('3')
		expect(console_.activeView).toBe(2)
		await elapse(10)
		expect(wing.values.get('/$ctl/user/3/1/bu/name')).toBe('Set 2, layer 3')
		expect(pageCalls()).toEqual([])
		expect(companion.page).toBe(33)

		wing.consoleSet('/$ctl/user/sel', 2)
		await elapse(10)
		expect(companion.page).toBe(32)

		// Set 2 has no page for layer 9: it is given back to the engineer, and the surface stays where it is
		await elapse(10)
		expect(wing.values.get('/$ctl/user/9/1/bu/mode')).toBe('MUTE')
		await settle()
		companion.calls.length = 0
		wing.consoleSet('/$ctl/user/sel', 9)
		await elapse(10)
		expect(console_.activeView).toBe(4)
		await elapse(100)
		expect(pageCalls()).toEqual([])
		expect(wing.values.get('/$ctl/user/9/1/bu/name')).toBe('Orig 1')
	})

	it('selects the matching layer for a page of the current set too, and enters a set with no layer shown', async () => {
		await companionGoesTo(22)
		await elapse(10)
		expect(wing.values.get('/$ctl/user/sel')).toBe('2')
		wing.consoleSet('/$ctl/user/sel', 7)
		await elapse(10)
		expect(console_.activeView).toBe(null)
		await settle()
		await companionGoesTo(31)
		await elapse(10)
		expect(wing.values.get('/$ctl/user/sel')).toBe('1')
		expect(pageCalls()).toEqual([])
	})

	it('pulls a page outside every set back into the current set', async () => {
		await companionGoesTo(32)
		await elapse(10)
		expect(wing.values.get('/$ctl/user/sel')).toBe('2')
		await settle()
		await companionGoesTo(7)
		await elapse(10)
		expect(companion.page).toBe(32)
		expect(wing.values.get('/$ctl/user/sel')).toBe('2')
	})

	it('applies changed sets without a reconnect, back in the first set', async () => {
		await companionGoesTo(32)
		await elapse(10)
		expect(wing.values.get('/$ctl/user/sel')).toBe('2')
		await settle()
		expect(console_.updateConfig(parseConnectionConfig({ ...raw, sets: '41-45, 51-55' }))).toBe(true)
		await elapse(10)
		expect(companion.page).toBe(42)
		expect(console_.updateConfig(parseConnectionConfig({ ...raw, sets: '' }))).toBe(true)
		await elapse(10)
		expect(companion.page).toBe(6)
	})
})

describe('WingSurface on a simulated full WING, layers 1-3 with sets 21-25 and 31-33, Home layer 8', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let surface: WingSurface
	let companion: FakeCompanion
	const raw = {
		model: 'full',
		layers: '1-3',
		sets: '21-25, 31-33',
		homePage: '10',
		homeLayer: '8',
	}
	const HOME_NAME = '/$ctl/user/8/1/bu/name'
	const used = (text: string) => ({ 'bu-1': { text } })
	const pages: Record<number, PageContent> = {
		5: used('Elsewhere'),
		10: used('Home'),
		21: used('Set 1, layer 1'),
		22: used('Set 1, layer 2'),
		23: used('Set 1, layer 3'),
		24: used('Set 1, extra page 4'),
		31: used('Set 2, layer 1'),
		32: used('Set 2, layer 2'),
		33: used('Set 2, layer 3'),
	}
	const settle = async () => elapse(1600)

	async function companionGoesTo(page: number): Promise<void> {
		companion.page = page
		await companion.drawPage()
	}

	beforeEach(async () => {
		wing = new SimulatedWing('ngc-full', fakeInitialValues('ngc-full'))
		console_ = simulatedConsole(wing, parseConnectionConfig({ ...raw })).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		companion = new FakeCompanion(5, pages)
		surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			navigatorOf(console_),
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		await elapse(10)
		expect(ready).toBe(true)
		await surface.init()
		await companion.drawPage()
		await elapse(780)
		expect(companion.page).toBe(21)
		expect(companion.pagesDrawn).toContain(23)
		await settle()
	})

	afterEach(async () => {
		await during(surface.close())
		await during(console_.stop())
	})

	it('starts on the layer the WING shows, not the Home layer, and ignores a stored Home page', async () => {
		expect(wing.values.get('/$ctl/user/sel')).toBe('1')
		expect(companion.page).toBe(21)
		expect(wing.setsTo(HOME_NAME)).not.toContain('Home')
	})

	it("shows the set menu on the Home layer while Companion waits on the set's first page, and the set on the other layers", async () => {
		wing.consoleSet('/$ctl/user/sel', 2)
		await elapse(10)
		expect(companion.page).toBe(22)
		await settle()
		wing.consoleSet('/$ctl/user/sel', 8)
		await settle()
		expect(companion.page).toBe(21)
		expect(wing.values.get(HOME_NAME)).toBe('|SET 1')
		expect(wing.setsTo(HOME_NAME)).not.toContain('Home')
		wing.consoleSet('/$ctl/user/sel', 3)
		await elapse(10)
		expect(companion.page).toBe(23)
	})

	it('a Companion jump to the page that was home does not select the Home layer', async () => {
		await companionGoesTo(32)
		await elapse(10)
		expect(wing.values.get('/$ctl/user/sel')).toBe('2')
		await settle()
		await companionGoesTo(10)
		await elapse(2000)
		expect(wing.values.get('/$ctl/user/sel')).toBe('2')
		expect(companion.page).toBe(32)
	}, 15000)

	it('stays in the set it was in after a network drop', async () => {
		await companionGoesTo(32)
		await elapse(10)
		expect(wing.values.get('/$ctl/user/sel')).toBe('2')
		await settle()
		// Companion closes the surface and opens a new one once the console is ready again
		await during(surface.close())
		Object.defineProperty(console_, 'reconnected', { get: () => true, configurable: true })
		surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			navigatorOf(console_),
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		await surface.init()
		await companion.drawPage()
		await elapse(3000)
		expect(wing.values.get('/$ctl/user/sel')).toBe('2')
		expect(companion.page).toBe(32)
	}, 20000)

	it('a Companion jump made while a layer change is settling is followed, not ignored or undone', async () => {
		wing.consoleSet('/$ctl/user/sel', 2)
		await elapse(10)
		expect(companion.page).toBe(22)
		await elapse(100)
		await companionGoesTo(31)
		await settle()
		await elapse(500)
		await companion.drawPage()
		await elapse(500)
		expect(companion.page).toBe(31)
		expect(wing.values.get('/$ctl/user/sel')).toBe('1')
		await elapse(10)
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Set 2, layer 1')
	}, 15000)

	it('a Companion jump to a set page past the chosen layers does not select the Home layer', async () => {
		wing.consoleSet('/$ctl/user/sel', 1)
		await elapse(10)
		expect(companion.page).toBe(21)
		await settle()
		await companionGoesTo(24)
		await elapse(2000)
		expect(wing.values.get('/$ctl/user/sel')).toBe('1')
		expect(companion.page).toBe(21)
	}, 15000)
})

describe('WingSurface on a simulated full WING whose Layers "1000" left only the Home layer', () => {
	it('shows SETUP? on column 1 of the Home layer the WING is on, and not again after a network drop', async () => {
		const wing = new SimulatedWing('ngc-full', { ...fakeInitialValues('ngc-full'), '/$ctl/user/sel': '16' })
		const config = parseConnectionConfig({
			model: 'full',
			layers: '1000',
			homeLayer: '16',
		})
		const console_ = simulatedConsole(wing, config).console_
		let readyCount = 0
		let lost = false
		console_.on('ready', () => readyCount++)
		console_.on('lost', () => (lost = true))
		console_.start()
		const companion = new FakeCompanion(1, { 1: { 'bu-1': { text: 'Home' } } })
		const open = () => {
			const surface = new WingSurface(
				'wing-test',
				'WING',
				console_,
				navigatorOf(console_),
				createGrid('full', { grid: '2x8', pageButtons: 'none' }),
				companion.context,
			)
			companion.surface = surface
			return surface
		}
		let surface = open()
		const NAME = '/$ctl/user/16/1/bu/name'
		const own = wing.values.get(NAME)
		try {
			await elapse(10)
			expect(readyCount).toBe(1)
			await surface.init()
			await companion.drawPage()
			await elapse(30)
			expect(wing.values.get(NAME)).toBe('SETUP?')
			expect(wing.values.get('/$ctl/user/16/1/col')).toBe('9')
			await elapse(6010)
			expect(wing.values.get(NAME)).toBe(own)

			// The network drops, and the console answers again: it kept what it showed through the drop
			wing.silent = true
			await elapse(11010)
			expect(lost).toBe(true)
			expect(companion.calls).toContain('disconnect The WING stopped responding')
			await during(surface.close())
			wing.received.length = 0
			wing.silent = false
			await elapse(1010)
			expect(readyCount).toBe(2)
			surface = open()
			await surface.init()
			await companion.drawPage()
			await elapse(1000)
			expect(wing.setsTo(NAME)).not.toContain('SETUP?')
		} finally {
			await during(surface.close())
			await during(console_.stop())
		}
	}, 30000)
})

describe('WingSurface on a simulated WING Compact, User on pages 1-3, saved with DCA and Main/Matrix ticked', () => {
	it('passes no press to Companion and changes no page in DCA or MAIN mode, and goes back to the User page left', async () => {
		const wing = new SimulatedWing('wing-compact', {
			...fakeInitialValues('wing-compact'),
			'/$ctl/cfg/cscmode': 'USER',
		})
		const raw = {
			model: 'compact',
			compactUser: false,
			compactUserFirstPage: 1,
			compactUserLastPage: 3,
			compactDca: true,
			compactDcaFirstPage: 10,
			compactDcaLastPage: 0,
			compactMain: true,
			compactMainFirstPage: 20,
			compactMainLastPage: 0,
		}
		const console_ = simulatedConsole(wing, parseConnectionConfig(raw)).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const fake = fakeContext()
		const surface = new WingSurface(
			'wing-test',
			'WING Compact',
			console_,
			navigatorOf(console_),
			createGrid('compact', { grid: '8x2', pageButtons: 'none' }),
			fake.context,
		)
		const signal = new AbortController().signal
		const pageCalls = () => fake.calls.filter((c) => c.startsWith('page'))
		try {
			await elapse(10)
			expect(ready).toBe(true)
			await surface.init()

			// User mode is shown and the surface is on its first page; Companion pages forward to page 2: it sticks
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			expect(pageCalls()).toEqual([])
			await elapse(10)
			expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('Two')

			for (const mode of ['DCA', 'MAIN']) {
				wing.consoleSet('/$ctl/cfg/cscmode', mode)
				await elapse(10)
				expect(console_.activeView).toBe(null)
				for (const bank of ['D1', 'MM', 'U1']) {
					wing.press(`/$ctl/user/${bank}/1/bu`)
					wing.release(`/$ctl/user/${bank}/1/bu`)
				}
				await elapse(200)
				expect(fake.calls, mode).toEqual([])
				wing.consoleSet('/$ctl/cfg/cscmode', 'USER')
				await elapse(10)
				expect(console_.activeView).toBe(0)
			}

			await elapse(200)
			expect(pageCalls()).toEqual([])
			wing.press('/$ctl/user/U1/1/bu')
			wing.release('/$ctl/user/U1/1/bu')
			await elapse(10)
			expect(fake.calls).toContain('up b1')
			expect(fake.calls).toEqual(['down b1', 'up b1'])

			// A new last page applies without a reconnect: page 2 is past it, so the surface goes to the first page
			fake.calls.length = 0
			expect(console_.updateConfig(parseConnectionConfig({ ...raw, compactUserLastPage: 1 }))).toBe(true)
			expect(pageCalls()).toEqual(['page-'])
		} finally {
			await during(surface.close())
			await during(console_.stop())
		}
	})
})

describe('WingSurface surface settings', () => {
	it('offers only the colours option', () => {
		expect(SURFACE_CONFIG_FIELDS.map((f) => f.id)).toEqual(['writeColors'])
	})
})

describe('WingSurface on a simulated WING Compact with page buttons', () => {
	async function setup(raw: Record<string, unknown>, holdTimer?: SetTimer) {
		const wing = new SimulatedWing('wing-compact', {
			...fakeInitialValues('wing-compact'),
			'/$ctl/cfg/cscmode': 'USER',
		})
		const config = parseConnectionConfig({
			model: 'compact',
			...BEFORE_DEFAULTS,
			...raw,
		})
		const console_ = simulatedConsole(wing, config).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const fake = fakeContext()
		const grid = createGrid('compact', { grid: config.compactGrid, pageButtons: config.compactPageButtons })
		const surface = new WingSurface(
			'wing-test',
			'WING Compact',
			console_,
			navigatorOf(console_, holdTimer),
			grid,
			fake.context,
		)
		await elapse(10)
		expect(ready).toBe(true)
		await surface.init()
		// The native stream reports our takeover's `val` back for a while: a release in that window reads as its echo
		await elapse(300)
		const cleanup = async () => {
			await during(surface.close())
			await during(console_.stop())
		}
		return { wing, console_, surface, calls: fake.calls, cleanup }
	}
	const signal = new AbortController().signal
	const name = (wing: SimulatedWing, path: string) => wing.values.get(`/$ctl/user/${path}/bu/name`)

	it('writes button text as WING labels even with Write button colours off', async () => {
		const { wing, surface, cleanup } = await setup({ compactPageButtons: 'none' })
		try {
			await surface.updateConfig({ writeColors: false })
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', color: '#ff0000', pressed: false })
			await elapse(10)
			expect(name(wing, 'U1/1')).toBe('One')
			expect(wing.setsTo('/$ctl/user/U1/1/col')).toEqual([])
		} finally {
			await cleanup()
		}
	})

	it('lights the LED of a black button while it is pressed, and of a coloured one always', async () => {
		const { wing, surface, cleanup } = await setup({ compactPageButtons: 'none' })
		const led = (path: string) => wing.values.get(`/$ctl/user/${path}/led`)
		const draw = async (controlId: string, color: string | undefined, pressed: boolean) =>
			surface.draw(signal, { controlId, pageNumber: 1, text: controlId, color, pressed })
		try {
			await draw('b1', '#000000', false)
			await draw('b9', undefined, false)
			await draw('b2', '#ff0000', false)
			await elapse(10)
			expect(name(wing, 'U1/1')).toBe('b1')
			expect(name(wing, 'U1/2')).toBe('b9')
			expect(led('U1/3')).toBe('1')
			expect([led('U1/1'), led('U1/2')]).toEqual(['0', '0'])

			await draw('b1', '#000000', true)
			await draw('b9', undefined, true)
			await draw('b2', '#ff0000', true)
			await elapse(10)
			expect(led('U1/1')).toBe('1')
			expect(led('U1/2')).toBe('1')
			expect(led('U1/3')).toBe('1')

			await draw('b1', '#000000', false)
			await draw('b9', undefined, false)
			await draw('b2', '#ff0000', false)
			await elapse(10)
			expect(led('U1/1')).toBe('0')
			expect(led('U1/2')).toBe('0')
			expect(led('U1/3')).toBe('1')
		} finally {
			await cleanup()
		}
	})

	it('flips pages with the bottom buttons, wrapping within the mode, and shows the page each goes to on its label', async () => {
		const { wing, surface, calls, cleanup } = await setup({
			compactPageButtons: 'bottom',
			compactUserFirstPage: 1,
			compactUserLastPage: 3,
		})
		const pageCalls = () => calls.filter((c) => c.startsWith('page'))
		try {
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')
			expect(name(wing, 'U4/3')).toBe('< PAGE 3')
			expect(Number(wing.values.get('/$ctl/user/U4/4/led'))).toBe(0)
			expect(Number(wing.values.get('/$ctl/user/U4/3/led'))).toBe(0)
			expect(wing.values.get('/$ctl/user/U4/4/col')).toBe('18')

			// Next: a page step, not a Companion press
			wing.press('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(pageCalls()).toHaveLength(1)
			wing.release('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 3 >')
			expect(name(wing, 'U4/3')).toBe('< PAGE 1')
			expect(pageCalls()).toEqual(['page+'])

			// Previous twice: page 1, then wraps to page 3
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 1 >')
			expect(name(wing, 'U4/3')).toBe('< PAGE 2')
			expect(pageCalls()).toEqual(['page+', 'page-', 'page+', 'page+'])
			expect(calls.filter((c) => !c.startsWith('page'))).toEqual([])

			// A page change made in Companion updates the label too
			await elapse(1600) // let the step settle
			await surface.draw(signal, { controlId: 'b1', pageNumber: 3, text: 'Three', pressed: false })
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			await elapse(500)
			console.log(
				'DBG',
				name(wing, 'U4/4'),
				name(wing, 'U4/3'),
				calls,
				wing.received
					.filter((m) => m.address.includes('U4/4'))
					.map((m) => m.address + '=' + m.args[0]?.value)
					.slice(-8),
			)
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 3 >')
		} finally {
			await cleanup()
		}
	})

	it('stops at the first and last page with Wrap around unticked: no label, no light, a press does nothing', async () => {
		const raw = {
			model: 'compact',
			compactPageButtons: 'bottom',
			compactUserFirstPage: 1,
			compactUserLastPage: 2,
			compactWrap: false,
		}
		const { wing, console_, surface, calls, cleanup } = await setup(raw)
		const pageCalls = () => calls.filter((c) => c.startsWith('page'))
		const led = (path: string) => Number(wing.values.get(`/$ctl/user/${path}/led`))
		try {
			// On the first page: previous goes nowhere
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')
			expect(name(wing, 'U4/3')).toBe(' ')
			await elapse(10)
			expect(led('U4/3')).toBe(0)
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await elapse(100)
			expect(pageCalls()).toEqual([])
			expect(calls).toEqual([])

			// On the last page: next goes nowhere
			wing.press('/$ctl/user/U4/4/bu')
			wing.release('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(pageCalls()).toHaveLength(1)
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			await elapse(10)
			expect(name(wing, 'U4/3')).toBe('< PAGE 1')
			expect(name(wing, 'U4/4')).toBe(' ')
			await elapse(10)
			expect(led('U4/4')).toBe(0)
			expect(led('U4/3')).toBe(0)
			wing.press('/$ctl/user/U4/4/bu')
			wing.release('/$ctl/user/U4/4/bu')
			await elapse(100)
			expect(pageCalls()).toEqual(['page+'])

			// A page change made in Companion past the last page is pulled back, not wrapped to the first
			await elapse(1600) // let the step settle
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			await surface.draw(signal, { controlId: 'b1', pageNumber: 3, text: 'Three', pressed: false })
			expect(pageCalls()).toEqual(['page+', 'page-'])

			// Ticking Wrap around applies without a reconnect: next goes round to page 1 again
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			expect(console_.updateConfig(parseConnectionConfig({ ...BEFORE_DEFAULTS, ...raw, compactWrap: true }))).toBe(true)
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 1 >')
		} finally {
			await cleanup()
		}
	})

	it('with Take over only used buttons, takes over the used buttons of the page shown and the page buttons only', async () => {
		const { wing, surface, calls, cleanup } = await setup({
			compactPageButtons: 'bottom',
			compactUserFirstPage: 1,
			compactUserLastPage: 2,
			compactWrap: false,
			compactOnlyUsed: true,
		})
		const mode = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/mode`)
		const draw = async (page: number, controlId: string, text: string, color = '#000000') =>
			surface.draw(signal, { controlId, pageNumber: page, text, color, pressed: false })
		try {
			// Only the page buttons are taken over before Companion draws
			await elapse(100)
			const modesSet = wing.received.filter((m) => m.address.endsWith('/mode') && m.args.length > 0)
			expect([...new Set(modesSet.map((m) => m.address))].sort()).toEqual([
				'/$ctl/user/U4/3/bu/mode',
				'/$ctl/user/U4/4/bu/mode',
			])

			// Page 1: b1 (U1/1) used, b9 (U1/2) empty. The previous page button goes nowhere (no label, black), but is taken over
			await draw(1, 'b1', 'One')
			await draw(1, 'b9', '')
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')
			await elapse(10)
			expect(mode('U1/1')).toBe('MIDICCP')
			expect(mode('U4/3')).toBe('MIDICCP')
			expect(name(wing, 'U1/1')).toBe('One')
			expect(mode('U4/4')).toBe('MIDICCP')
			expect(name(wing, 'U4/3')).toBe(' ')
			expect(mode('U1/2')).toBe('MUTE')
			expect(name(wing, 'U1/2')).toBe('Orig 2')
			expect(wing.received.some((m) => m.address.startsWith('/$ctl/user/U1/2/') && m.args.length > 0)).toBe(false)

			// A press of an empty button is not Companion's; a used one is
			wing.press('/$ctl/user/U1/2/bu')
			wing.press('/$ctl/user/U1/1/bu')
			await elapse(10)
			expect(calls).toContain('down b1')
			expect(calls.some((c) => c.includes('b9'))).toBe(false)
			wing.release('/$ctl/user/U1/1/bu')
			wing.release('/$ctl/user/U1/2/bu')

			// Adding a button takes it over at once; emptying one gives it back at once
			await draw(1, 'b9', '', '#ff0000')
			await elapse(10)
			expect(mode('U1/2')).toBe('MIDICCP')
			await draw(1, 'b1', '  ')
			await elapse(10)
			expect(mode('U1/1')).toBe('MUTE')
			expect(name(wing, 'U1/1')).toBe('Orig 1')

			// Page 2: b1 (U1/1) used, b9 (U1/2) empty. Flipping gives b9 back and takes b1 over; the page buttons stay taken
			wing.press('/$ctl/user/U4/4/bu')
			wing.release('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(calls).toContain('page+')
			await draw(2, 'b1', 'Two')
			await draw(2, 'b9', '')
			await elapse(10)
			expect(mode('U1/1')).toBe('MIDICCP')
			expect(name(wing, 'U1/1')).toBe('Two')
			await elapse(10)
			expect(mode('U1/2')).toBe('MUTE')
			expect(name(wing, 'U1/2')).toBe('Orig 2')
			await elapse(10)
			expect(name(wing, 'U4/3')).toBe('< PAGE 1')
			expect(name(wing, 'U4/4')).toBe(' ')
			expect(mode('U4/3')).toBe('MIDICCP')
			expect(mode('U4/4')).toBe('MIDICCP')
		} finally {
			await cleanup()
		}
	})

	it('applies Take over only used buttons without a reconnect, both ways', async () => {
		const raw = { compactPageButtons: 'bottom' }
		const { wing, console_, surface, cleanup } = await setup(raw)
		const mode = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/mode`)
		const config = (compactOnlyUsed: boolean) =>
			parseConnectionConfig({
				model: 'compact',
				...BEFORE_DEFAULTS,
				...raw,
				compactOnlyUsed,
			})
		try {
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await surface.draw(signal, { controlId: 'b9', pageNumber: 1, text: '', color: '#000000', pressed: false })
			await elapse(10)
			expect(name(wing, 'U1/1')).toBe('One')
			expect(name(wing, 'U1/2')).toBe(' ')

			expect(console_.updateConfig(config(true))).toBe(true)
			await elapse(10)
			expect(mode('U1/2')).toBe('MUTE')
			expect(name(wing, 'U1/2')).toBe('Orig 2')
			await elapse(10)
			expect(mode('U2/1')).toBe('MUTE')
			expect(mode('U1/1')).toBe('MIDICCP')
			expect(name(wing, 'U1/1')).toBe('One')
			expect(mode('U4/3')).toBe('MIDICCP')
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')

			expect(console_.updateConfig(config(false))).toBe(true)
			await elapse(10)
			expect(mode('U1/2')).toBe('MIDICCP')
			expect(mode('U2/1')).toBe('MIDICCP')
			await elapse(10)
			expect(name(wing, 'U1/2')).toBe(' ')
			expect(name(wing, 'U1/1')).toBe('One')
		} finally {
			await cleanup()
		}
	})

	it('with Take over only used buttons and no page buttons, reserves no button', async () => {
		const { wing, surface, cleanup } = await setup({ compactPageButtons: 'none', compactOnlyUsed: true })
		const mode = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/mode`)
		try {
			await surface.draw(signal, { controlId: 'b16', pageNumber: 1, text: 'Go', pressed: false })
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: '', color: '#000000', pressed: false })
			await elapse(10)
			expect(mode('U4/4')).toBe('MIDICCP')
			await elapse(100)
			expect(mode('U1/1')).toBe('MUTE')
			expect(mode('U4/3')).toBe('MUTE')
		} finally {
			await cleanup()
		}
	})

	it('lights a page button only while it is held, and never one that goes nowhere', async () => {
		const { wing, console_, surface, cleanup } = await setup({
			compactPageButtons: 'bottom',
			compactUserFirstPage: 1,
			compactUserLastPage: 2,
			compactWrap: false,
		})
		const led = (path: string) => Number(wing.values.get(`/$ctl/user/${path}/led`))
		const ledSets = (path: string) =>
			wing.received.filter((m) => m.address === `/$ctl/user/${path}/led` && m.args.length > 0).length
		try {
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')
			expect(led('U4/4')).toBe(0)

			wing.press('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(led('U4/4')).toBe(1)
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			await elapse(10)
			expect(name(wing, 'U4/3')).toBe('< PAGE 1')
			wing.release('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(led('U4/4')).toBe(0)

			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two again', pressed: false })
			await during(console_.controls.check())
			await elapse(100)
			expect(led('U4/4')).toBe(0)
			expect(led('U4/3')).toBe(0)

			const before = ledSets('U4/4')
			wing.press('/$ctl/user/U4/4/bu')
			await elapse(100)
			expect(led('U4/4')).toBe(0)
			expect(ledSets('U4/4')).toBe(before)
			wing.release('/$ctl/user/U4/4/bu')
		} finally {
			await cleanup()
		}
	})

	it('turns off the LED of a held page button released after the mode changed', async () => {
		const { wing, console_, surface, cleanup } = await setup({ compactPageButtons: 'bottom' })
		const led = (path: string) => Number(wing.values.get(`/$ctl/user/${path}/led`))
		try {
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')

			wing.press('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(led('U4/4')).toBe(1)
			wing.consoleSet('/$ctl/cfg/cscmode', 'DCA')
			await elapse(10)
			expect(console_.activeView).toBe(null)
			wing.release('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(led('U4/4')).toBe(0)
		} finally {
			await cleanup()
		}
	})

	it('with Take over only used buttons, going to a page not drawn yet waits for its draws before taking over', async () => {
		const { wing, surface, cleanup } = await setup({
			compactPageButtons: 'bottom',
			compactUserFirstPage: 1,
			compactUserLastPage: 3,
			compactWrap: true,
			compactWingPage: true,
			compactOnlyUsed: true,
		})
		const mode = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/mode`)
		const modeSets = (path: string) =>
			wing.received.filter((m) => m.address === `/$ctl/user/${path}/bu/mode` && m.args.length > 0)
		try {
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await elapse(10)
			expect(name(wing, 'U4/3')).toBe('< PAGE 3')

			// Back from the WING page wraps to page 3, which Companion has not drawn yet
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('WING >')
			await elapse(100)
			await surface.draw(signal, { controlId: 'b1', pageNumber: 3, text: '', color: '#000000', pressed: false })
			await surface.draw(signal, { controlId: 'b9', pageNumber: 3, text: 'Three', pressed: false })
			await elapse(10)
			expect(mode('U1/2')).toBe('MIDICCP')
			expect(name(wing, 'U1/2')).toBe('Three')
			await elapse(100)
			expect(modeSets('U1/1')).toEqual([])
			expect(mode('U1/1')).toBe('MUTE')
		} finally {
			await cleanup()
		}
	})

	it('jumps when a page button is held for 0.6 s, from the page the press started on, instead of stepping', async () => {
		const raw = {
			model: 'compact',
			compactPageButtons: 'bottom',
			compactUserFirstPage: 1,
			compactUserLastPage: 8,
			compactWrap: true,
			compactWingPage: false,
		}
		const holds = new Set<() => void>()
		const holdTimer: SetTimer = (fn) => {
			holds.add(fn)
			return () => holds.delete(fn)
		}
		const fireHolds = () => {
			for (const fn of holds) {
				holds.delete(fn)
				fn()
			}
		}
		const { wing, console_, surface, calls, cleanup } = await setup(raw, holdTimer)
		const pageCalls = () => calls.filter((c) => c.startsWith('page'))
		const led = (path: string) => Number(wing.values.get(`/$ctl/user/${path}/led`))
		const configure = (extra: Record<string, unknown>) =>
			expect(console_.updateConfig(parseConnectionConfig({ ...BEFORE_DEFAULTS, ...raw, ...extra }))).toBe(true)
		try {
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')

			// A short press steps at once, and nothing more happens after it
			wing.press('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 3 >')
			wing.release('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(led('U4/4')).toBe(0)
			expect(holds.size).toBe(0)
			expect(pageCalls()).toEqual(['page+'])

			// Held: the step comes at once, then the jump to the last page at 0.6 s, before the release
			wing.press('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 4 >')
			expect(led('U4/4')).toBe(1)
			fireHolds()
			await elapse(10)
			expect(name(wing, 'U4/3')).toBe('< PAGE 7')
			expect(name(wing, 'U4/4')).toBe('PAGE 1 >')
			expect(pageCalls()).toEqual(['page+', 'page+', 'page+', 'page+', 'page+', 'page+', 'page+'])
			expect(led('U4/4')).toBe(1)
			wing.release('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(led('U4/4')).toBe(0)

			// Jump by N, applied without a reconnect: back 3 from page 8 is page 5, not 7 - 3
			configure({ compactHold: 'jump', compactHoldPages: 3 })
			wing.press('/$ctl/user/U4/3/bu')
			await elapse(10)
			expect(name(wing, 'U4/3')).toBe('< PAGE 6')
			fireHolds()
			await elapse(10)
			expect(name(wing, 'U4/3')).toBe('< PAGE 4')
			wing.release('/$ctl/user/U4/3/bu')

			// Nothing: a hold is a step
			configure({ compactHold: 'none' })
			wing.press('/$ctl/user/U4/3/bu')
			await elapse(10)
			expect(name(wing, 'U4/3')).toBe('< PAGE 3')
			fireHolds()
			wing.release('/$ctl/user/U4/3/bu')
			await elapse(100)
			expect(name(wing, 'U4/3')).toBe('< PAGE 3')

			// Without wrapping, back from the first page goes nowhere, and a hold there does not jump to the last
			configure({ compactWrap: false })
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await elapse(10)
			expect(name(wing, 'U4/3')).toBe(' ')
			configure({ compactWrap: false, compactHold: 'ends' })
			const before = pageCalls().length
			wing.press('/$ctl/user/U4/3/bu')
			fireHolds()
			wing.release('/$ctl/user/U4/3/bu')
			await elapse(100)
			expect(pageCalls()).toHaveLength(before)
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')
		} finally {
			await cleanup()
		}
	})

	it("starts on the WING page with Start on the WING's own buttons: only the page buttons are Companion's there", async () => {
		const { wing, console_, surface, calls, cleanup } = await setup({
			compactPageButtons: 'bottom',
			compactUserFirstPage: 1,
			compactUserLastPage: 3,
			compactWingPage: true,
		})
		const mode = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/mode`)
		const pageCalls = () => calls.filter((c) => c.startsWith('page'))
		const tap = (path: string) => {
			wing.press(`/$ctl/user/${path}/bu`)
			wing.release(`/$ctl/user/${path}/bu`)
		}
		try {
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 1 >')
			expect(name(wing, 'U4/3')).toBe('< PAGE 3')
			expect(mode('U4/4')).toBe('MIDICCP')
			expect(mode('U4/3')).toBe('MIDICCP')

			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await elapse(100)
			expect(mode('U1/1')).toBe('MUTE')
			expect(name(wing, 'U1/1')).toBe('Orig 1')
			expect(mode('U1/2')).toBe('MUTE')
			tap('U1/1')
			await elapse(100)
			expect(calls).toEqual([])

			tap('U4/4')
			await elapse(10)
			expect(mode('U1/1')).toBe('MIDICCP')
			expect(name(wing, 'U1/1')).toBe('One')
			await elapse(10)
			expect(mode('U1/2')).toBe('MIDICCP')
			expect(name(wing, 'U4/3')).toBe('< WING')
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')
			expect(pageCalls()).toEqual([])
			tap('U1/1')
			await elapse(10)
			expect(calls).toContain('down b1')

			tap('U4/3')
			await elapse(10)
			expect(mode('U1/1')).toBe('MUTE')
			expect(name(wing, 'U1/1')).toBe('Orig 1')
			await elapse(10)
			expect(mode('U1/2')).toBe('MUTE')
			expect(mode('U4/3')).toBe('MIDICCP')
			expect(name(wing, 'U4/4')).toBe('PAGE 1 >')
			expect(pageCalls()).toEqual([])

			tap('U4/3')
			await elapse(10)
			expect(pageCalls()).toHaveLength(2)
			expect(pageCalls()).toEqual(['page+', 'page+'])
			await surface.draw(signal, { controlId: 'b1', pageNumber: 3, text: 'Three', pressed: false })
			await elapse(10)
			expect(mode('U1/1')).toBe('MIDICCP')
			expect(name(wing, 'U4/4')).toBe('WING >')

			wing.consoleSet('/$ctl/cfg/cscmode', 'DCA')
			await elapse(10)
			expect(console_.activeView).toBe(null)
			wing.consoleSet('/$ctl/cfg/cscmode', 'USER')
			await elapse(10)
			expect(console_.activeView).toBe(0)
			await elapse(100)
			expect(name(wing, 'U4/4')).toBe('WING >')
			expect(mode('U1/1')).toBe('MIDICCP')
		} finally {
			await cleanup()
		}
	})

	it('with Take over only used buttons, leaving the WING page takes over only the used buttons', async () => {
		const raw = { compactPageButtons: 'bottom', compactWingPage: true, compactOnlyUsed: true }
		const { wing, console_, surface, cleanup } = await setup(raw)
		const mode = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/mode`)
		try {
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await surface.draw(signal, { controlId: 'b9', pageNumber: 1, text: '', color: '#000000', pressed: false })
			await elapse(10)
			expect(name(wing, 'U4/4')).toBe('PAGE 1 >')
			await elapse(100)
			expect(mode('U1/1')).toBe('MUTE')

			wing.press('/$ctl/user/U4/4/bu')
			wing.release('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(mode('U1/1')).toBe('MIDICCP')
			expect(name(wing, 'U1/1')).toBe('One')
			await elapse(100)
			expect(mode('U1/2')).toBe('MUTE')

			const config = (compactWingPage: boolean) =>
				parseConnectionConfig({
					model: 'compact',
					...BEFORE_DEFAULTS,
					...raw,
					compactWingPage,
				})
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await elapse(10)
			expect(mode('U1/1')).toBe('MUTE')
			expect(console_.updateConfig(config(false))).toBe(true)
			await elapse(10)
			expect(mode('U1/1')).toBe('MIDICCP')
			expect(name(wing, 'U1/1')).toBe('One')
			await elapse(10)
			expect(name(wing, 'U4/3')).toBe(' ')
			expect(console_.updateConfig(config(true))).toBe(true)
			await elapse(10)
			expect(name(wing, 'U4/3')).toBe('< WING')
			expect(mode('U1/1')).toBe('MIDICCP')
		} finally {
			await cleanup()
		}
	})

	it('uses the top buttons (U1/1, U1/2) with Top, and passes every button to Companion with None', async () => {
		const top = await setup({ compactPageButtons: 'top', compactUserFirstPage: 4, compactUserLastPage: 0 })
		try {
			await top.surface.draw(signal, { controlId: 'b2', pageNumber: 4, text: 'x', pressed: false })
			await elapse(10)
			expect(name(top.wing, 'U1/2')).toBe('PAGE 2 >')
			expect(name(top.wing, 'U1/1')).toBe(' ')
			top.wing.press('/$ctl/user/U1/2/bu')
			await elapse(10)
			expect(top.calls).toContain('page+')
			top.wing.press('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(top.calls).toContain('down b16')
		} finally {
			await top.cleanup()
		}

		const none = await setup({ compactPageButtons: 'none' })
		try {
			await none.surface.draw(signal, { controlId: 'b16', pageNumber: 1, text: 'Go', pressed: false })
			await elapse(10)
			expect(name(none.wing, 'U4/4')).toBe('Go')
			none.wing.press('/$ctl/user/U4/4/bu')
			await elapse(10)
			expect(none.calls).toContain('down b16')
			expect(none.calls.filter((c) => c.startsWith('page'))).toEqual([])
		} finally {
			await none.cleanup()
		}
	})
})

describe('WingSurface on a simulated WING Compact, with a host that pages like Companion', () => {
	it('flips one page per press of a page button, however quickly they come', async () => {
		const wing = new SimulatedWing('wing-compact', {
			...fakeInitialValues('wing-compact'),
			'/$ctl/cfg/cscmode': 'USER',
		})
		const config = parseConnectionConfig({
			model: 'compact',
			compactUserFirstPage: 3,
			compactWingPage: false,
			compactUserLastPage: 0,
			compactPageButtons: 'bottom',
		})
		const console_ = simulatedConsole(wing, config).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const pages: Record<number, PageContent> = {}
		for (let page = 1; page <= 30; page++) pages[page] = { b1: { text: `P${page}` }, b2: { text: '' } }
		const companion = new FakeCompanion(1, pages)
		const grid = createGrid('compact', { grid: config.compactGrid, pageButtons: config.compactPageButtons })
		const surface = new WingSurface(
			'wing-test',
			'WING Compact',
			console_,
			navigatorOf(console_),
			grid,
			companion.context,
		)
		companion.surface = surface
		const tap = async (button: string, held: number) => {
			wing.press(`/$ctl/user/${button}/bu`)
			await elapse(held)
			wing.release(`/$ctl/user/${button}/bu`)
		}
		try {
			await elapse(10)
			expect(ready).toBe(true)
			await surface.init()
			await companion.drawPage()
			await elapse(10)
			expect(companion.page).toBe(3)
			// Past the echo of the takeover's `val`, as in the setup above
			await elapse(300)

			// Forward and back, with gaps shorter and longer than the time a step takes to settle
			const gaps = [0, 30, 300, 0, 1600, 10, 200, 0]
			let expected = 3
			for (const [i, gap] of gaps.entries()) {
				const forward = i % 4 !== 3
				await tap(forward ? 'U4/4' : 'U4/3', i % 3 === 0 ? 0 : 60)
				expected += forward ? 1 : -1
				await elapse(gap)
			}
			await elapse(10)
			expect(companion.page).toBe(expected)
			await elapse(200)
			expect(companion.page).toBe(expected)
		} finally {
			await during(surface.close())
			await during(console_.stop())
		}
	}, 10000)
})

describe('WingSurface on a simulated WING Compact, User mode with sets Opener 21-23 and 31-33: the set menu', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let surface: WingSurface
	let companion: FakeCompanion
	const holds = new Set<() => void>()
	const holdTimer: SetTimer = (fn) => {
		holds.add(fn)
		return () => holds.delete(fn)
	}
	const fireHolds = () => {
		for (const fn of holds) {
			holds.delete(fn)
			fn()
		}
	}
	const raw = {
		model: 'compact',
		compactPageButtons: 'bottom',
		compactWrap: false,
		compactWingPage: true,
		sets: 'Opener 21-23, 31-33',
	}
	const value = (path: string) => wing.values.get(`/$ctl/user/${path}`)
	const name = (path: string) => value(`${path}/bu/name`)
	const labels = () => [name('U4/3'), name('U4/4')]
	const settle = async () => elapse(1600)
	const tap = (path: string) => {
		wing.press(`/$ctl/user/${path}/bu`)
		wing.release(`/$ctl/user/${path}/bu`)
	}
	const holdBack = async () => {
		wing.press('/$ctl/user/U4/3/bu')
		await elapse(10)
		expect(holds.size).toBeGreaterThan(0)
		fireHolds()
		wing.release('/$ctl/user/U4/3/bu')
	}

	async function start(extra: Record<string, unknown> = {}, surfaceConfig: Record<string, unknown> = {}) {
		wing = new SimulatedWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		console_ = simulatedConsole(wing, parseConnectionConfig({ ...raw, ...extra })).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const pages: Record<number, PageContent> = {}
		for (const page of [1, 5, 21, 22, 23, 31, 32, 33, 50]) pages[page] = { b1: { text: `P${page}` } }
		companion = new FakeCompanion(5, pages)
		const grid = createGrid('compact', { grid: '2x8', pageButtons: 'bottom' })
		surface = new WingSurface(
			'wing-test',
			'WING Compact',
			console_,
			navigatorOf(console_, holdTimer),
			grid,
			companion.context,
		)
		await surface.updateConfig(surfaceConfig)
		companion.surface = surface
		await elapse(10)
		expect(ready).toBe(true)
		await surface.init()
		await companion.drawPage()
	}

	async function companionGoesTo(page: number): Promise<void> {
		companion.page = page
		await companion.drawPage()
	}

	afterEach(async () => {
		holds.clear()
		await during(surface.close())
		await during(console_.stop())
	})

	it('holding back on the WING page shows the menu: one grey button per set, the current one lit, the rest blank', async () => {
		await start()
		await elapse(10)
		expect(companion.page).toBe(21)
		expect(labels().join()).toBe('HOLD HOME,Opener >')
		await settle()
		await holdBack()
		await elapse(10)
		expect(name('U1/1')).toBe('Opener')
		expect(name('U1/2')).toBe('SET 2')
		expect(labels().join()).toBe(' ,Opener >')
		expect(value('U1/1/col')).toBe(value('U4/4/col'))
		expect(value('U1/2/col')).toBe(value('U4/4/col'))
		expect(value('U1/1/led')).toBe('1')
		expect(value('U1/2/led')).toBe('0')
		await elapse(10)
		expect(['U1/3', 'U2/4', 'U4/2'].map(name)).toEqual([' ', ' ', ' '])
		for (const free of ['U1/3', 'U2/4', 'U4/2']) {
			expect(value(`${free}/bu/mode`), free).toBe('MIDICCP')
			expect(value(`${free}/col`), free).toBe('18')
			expect(value(`${free}/led`), free).toBe('0')
		}
		expect(companion.page).toBe(21)
	}, 10000)

	async function onMenu(extra: Record<string, unknown> = {}, surfaceConfig: Record<string, unknown> = {}) {
		await start(extra, surfaceConfig)
		await elapse(10)
		expect(companion.page).toBe(21)
		expect(labels().join()).toBe('HOLD HOME,Opener >')
		await settle()
		await holdBack()
		await elapse(10)
		expect(name('U1/1')).toBe('Opener')
		await settle()
	}

	it('a press on a free button does nothing and never reaches Companion', async () => {
		await onMenu()
		tap('U1/3')
		await elapse(300)
		expect(name('U1/1')).toBe('Opener')
		expect(companion.page).toBe(21)
		expect(companion.calls.filter((c) => c.startsWith('down') || c.startsWith('up'))).toEqual([])
	}, 15000)

	it.each([
		{ which: 'another set', button: 'U1/2', original: 'Orig 2', first: 31, label: 'SET 2 >' },
		{ which: 'the current set', button: 'U1/1', original: 'Orig 1', first: 21, label: 'Opener >' },
	])(
		'choosing $which opens its WING page, and gives the button back only after its release',
		async ({ button, original, first, label }) => {
			await onMenu()
			const buttons = ['U1', 'U2', 'U3', 'U4'].flatMap((u) => [1, 2, 3, 4].map((n) => `${u}/${n}`))
			const taken = () => buttons.filter((path) => value(`${path}/bu/mode`) === 'MIDICCP')
			wing.press(`/$ctl/user/${button}/bu`)
			await elapse(3000)
			expect(taken()).toEqual(buttons)
			expect(name('U1/1')).toBe('Opener')
			wing.release(`/$ctl/user/${button}/bu`)
			await elapse(20)
			expect(taken()).toEqual(['U4/3', 'U4/4'])
			expect(name(button)).toBe(original)
			expect(value(`${button}/bu/mode`)).toBe('MUTE')
			expect(value(`${button}/col`)).toBe('3')
			expect(labels().join()).toBe(`HOLD HOME,${label}`)
			expect(companion.page).toBe(first)
			expect(companion.calls.filter((c) => c.startsWith('down') || c.startsWith('up'))).toEqual([])
			await settle()
			tap('U4/4')
			await elapse(20)
			expect(name('U1/1')).toBe(`P${first}`)
			expect(companion.page).toBe(first)
		},
		15000,
	)

	it('gives no button back while another one is still held', async () => {
		await onMenu()
		wing.press('/$ctl/user/U1/1/bu')
		tap('U1/2')
		await elapse(3000)
		expect(['U1/1', 'U1/2'].map((path) => value(`${path}/bu/mode`))).toEqual(['MIDICCP', 'MIDICCP'])
		wing.release('/$ctl/user/U1/1/bu')
		await elapse(20)
		expect(['U1/1', 'U1/2'].map((path) => value(`${path}/bu/mode`))).toEqual(['MUTE', 'MUTE'])
		expect(labels().join()).toBe('HOLD HOME,SET 2 >')
	}, 15000)

	it('holding back on the WING page of the chosen set opens the menu again, with that set lit', async () => {
		await onMenu()
		tap('U1/2')
		await settle()
		expect(labels().join()).toBe('HOLD HOME,SET 2 >')
		await holdBack()
		await elapse(20)
		expect(name('U1/1')).toBe('Opener')
		expect([value('U1/1/led'), value('U1/2/led')]).toEqual(['0', '1'])
	}, 15000)

	it('without the WING page, a press on a set enters it at its first page, gives the menu back, and never reaches Companion', async () => {
		await start({ compactWingPage: false })
		await settle()
		expect(name('U1/1')).toBe('Opener')
		wing.press('/$ctl/user/U1/2/bu')
		await elapse(10)
		expect(companion.page).toBe(31)
		wing.release('/$ctl/user/U1/2/bu')
		await elapse(10)
		expect(labels().join()).toBe('HOLD HOME,PAGE 2 >')
		await elapse(10)
		expect(name('U1/1')).toBe('P31')
		expect(name('U1/2')).toBe('Orig 2')
		expect(companion.calls.filter((c) => c.startsWith('down') || c.startsWith('up'))).toEqual([])
		await settle()
		tap('U1/1')
		await elapse(10)
		expect(companion.calls).toContain('down b1')
	}, 15000)

	it('with native events, which report the takeover back: the menu stays up past the release, and choosing a set opens its WING page', async () => {
		await start()
		await elapse(10)
		expect(companion.page).toBe(21)
		expect(labels().join()).toBe('HOLD HOME,Opener >')
		await settle()
		wing.press('/$ctl/user/U4/3/bu')
		await elapse(10)
		expect(holds.size).toBeGreaterThan(0)
		fireHolds()
		await elapse(10)
		expect(wing.setsTo('/$ctl/user/U1/2/bu/name')).toContain('SET 2')
		await elapse(600)
		wing.release('/$ctl/user/U4/3/bu')
		await settle()
		expect([name('U1/1'), name('U1/2'), value('U1/3/bu/mode')]).toEqual(['Opener', 'SET 2', 'MIDICCP'])
		expect(labels().join()).toBe(' ,Opener >')
		tap('U1/2')
		await elapse(10)
		expect(companion.page).toBe(31)
		expect(labels().join()).toBe('HOLD HOME,SET 2 >')
		await elapse(10)
		expect(name('U1/1')).toBe('Orig 1')
		expect(name('U1/2')).toBe('Orig 2')
		expect(companion.calls.filter((c) => c.startsWith('down') || c.startsWith('up'))).toEqual([])
	}, 15000)

	it('forward on the menu names the current set and goes back to it; back is blank and does nothing', async () => {
		await onMenu()
		expect(value('U4/3/led')).toBe('0')
		tap('U4/3')
		await elapse(200)
		expect(name('U1/1')).toBe('Opener')
		tap('U4/4')
		await elapse(10)
		expect(labels().join()).toBe('HOLD HOME,Opener >')
		expect(name('U1/1')).toBe('Orig 1')
		await elapse(10)
		expect(name('U1/3')).toBe('Orig 3')
		expect(value('U1/3/bu/mode')).toBe('MUTE')
		expect(companion.page).toBe(21)
	}, 15000)

	it('with colours off, writes the menu grey anyway and gives the WING its colour back on leaving', async () => {
		await start({ compactWingPage: false }, { writeColors: false })
		await elapse(10)
		expect(name('U1/1')).toBe('Opener')
		await settle()
		expect(value('U1/1/col')).toBe(value('U4/4/col'))
		expect(value('U1/1/col')).not.toBe('3')
		tap('U1/1')
		await elapse(10)
		expect(name('U1/1')).toBe('P21')
		expect(value('U1/1/col')).toBe('3')
		expect(value('U1/2/col')).toBe('3')
		expect(name('U1/2')).toBe('Orig 2')
	}, 15000)

	it('a Companion jump to a set page enters that set; any other page is pulled back to the menu', async () => {
		await onMenu()
		await companionGoesTo(50)
		await elapse(10)
		expect(companion.page).toBe(21)
		await settle()
		expect(name('U1/1')).toBe('Opener')
		await companionGoesTo(32)
		await settle()
		expect(companion.page).toBe(32)
		await elapse(10)
		expect(name('U1/1')).toBe('P32')
		expect(labels().join()).toBe('< PAGE 1,PAGE 3 >')
		expect(name('U1/2')).toBe('Orig 2')
	}, 15000)

	it('gives the menu back on close, even without restoring', async () => {
		await onMenu({ restoreOnClose: false })
		await during(surface.close())
		await during(console_.stop())
		expect(name('U1/1')).toBe('Orig 1')
		expect(value('U1/1/col')).toBe('3')
		expect(value('U1/1/bu/mode')).toBe('MUTE')
		expect(name('U1/3')).toBe('Orig 3')
		expect(value('U1/3/col')).toBe('3')
		expect(value('U1/3/bu/mode')).toBe('MUTE')
	}, 15000)

	it('without the WING page, starts on the menu', async () => {
		await start({ compactWingPage: false })
		await elapse(10)
		expect(name('U1/1')).toBe('Opener')
		expect(labels().join()).toBe(' ,Opener >')
		expect(companion.page).toBe(21)
	}, 10000)

	it('writes a space to back, which goes nowhere, and to a free button, so the WING shows them blank', async () => {
		await start({ compactWingPage: false })
		await elapse(10)
		expect(name('U1/1')).toBe('Opener')
		expect(name('U4/3')).toBe(' ')
		expect(name('U1/3')).toBe(' ')
		expect(wing.shownName('/$ctl/user/U4/3/bu')).toBe('')
		expect(wing.shownName('/$ctl/user/U1/3/bu')).toBe('')
	}, 10000)

	it('keeps the set names on the menu when Companion blanks the surface after the menu is shown', async () => {
		await start({ compactWingPage: false })
		await elapse(10)
		expect(name('U1/1')).toBe('Opener')
		await surface.blank()
		wing.consoleSet('/$ctl/user/U1/1/bu/name', 'EDIT')
		await elapse(6020)
		expect(['EDIT', 'IN USE']).not.toContain(name('U1/1'))
		await settle()
		expect(name('U1/1')).toBe('Opener')
		expect(name('U1/2')).toBe('SET 2')
	}, 20000)

	it('ignores a stored Home page: the menu is still home', async () => {
		await start({ compactWingPage: false, homePage: '1' })
		await elapse(10)
		expect(name('U1/1')).toBe('Opener')
		expect(labels().join()).toBe(' ,Opener >')
		expect(companion.page).not.toBe(1)
	}, 10000)
})

describe('WingSurface on a simulated WING Compact, flipping from a full page to an empty one', () => {
	async function flipToEmpty(compactOnlyUsed: boolean, empty: { text?: string; color?: string }) {
		const wing = new SimulatedWing('wing-compact', {
			...fakeInitialValues('wing-compact'),
			'/$ctl/cfg/cscmode': 'USER',
		})
		const config = parseConnectionConfig({
			model: 'compact',
			...BEFORE_DEFAULTS,
			compactOnlyUsed,
		})
		const console_ = simulatedConsole(wing, config).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const full: PageContent = {}
		const blank: PageContent = {}
		for (let b = 1; b <= 16; b++) {
			full[`b${b}`] = { text: `Full ${b}`, color: '#ff0000' }
			blank[`b${b}`] = empty as { text: string }
		}
		const companion = new FakeCompanion(1, { 1: full, 2: blank })
		const grid = createGrid('compact', { grid: config.compactGrid, pageButtons: config.compactPageButtons })
		const surface = new WingSurface(
			'wing-test',
			'WING Compact',
			console_,
			navigatorOf(console_),
			grid,
			companion.context,
		)
		companion.surface = surface
		const name = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/name`)
		try {
			await elapse(10)
			expect(ready).toBe(true)
			await surface.init()
			await companion.drawPage()
			const checked = ['U1/3', 'U2/1', 'U3/2', 'U4/4']
			await elapse(10)
			expect(checked.every((p) => name(p)?.startsWith('Full') && wing.values.get(`/$ctl/user/${p}/led`) === '1')).toBe(
				true,
			)
			wing.press('/$ctl/user/U1/2/bu')
			wing.release('/$ctl/user/U1/2/bu')
			await elapse(10)
			expect(companion.pagesDrawn).toContain(2)
			await elapse(300)
			const value = (path: string) => wing.values.get(`/$ctl/user/${path}`)
			return Object.fromEntries(
				checked.map((p) => [
					p,
					{ name: name(p), mode: value(`${p}/bu/mode`), col: value(`${p}/col`), led: value(`${p}/led`) },
				]),
			)
		} finally {
			await during(surface.close())
			await during(console_.stop())
		}
	}

	it.each([
		['blank text and black', { text: '', color: '#000000' }],
		['no text and no colour', {}],
	])('writes empty names with Take over only used buttons unticked (%s)', async (_label, empty) => {
		const shown = await flipToEmpty(false, empty)
		for (const control of Object.values(shown)) {
			expect(control).toEqual({ name: ' ', mode: 'MIDICCP', col: '18', led: '0' })
		}
	})

	it.each([
		['blank text and black', { text: '', color: '#000000' }],
		['no text and no colour', {}],
	])('gives the originals back with Take over only used buttons ticked (%s)', async (_label, empty) => {
		const shown = await flipToEmpty(true, empty)
		for (const [path, control] of Object.entries(shown)) {
			expect(control).toEqual({ name: `Orig ${path.split('/')[1]}`, mode: 'MUTE', col: '3', led: '0' })
		}
	})
})

describe('WingSurface on a simulated WING Compact: a setup hold for SETUP? on the WING page', () => {
	it('does not pass its presses to Companion', async () => {
		const wing = new SimulatedWing('wing-compact', {
			...fakeInitialValues('wing-compact'),
			'/$ctl/cfg/cscmode': 'USER',
		})
		const console_ = simulatedConsole(
			wing,
			parseConnectionConfig({
				model: 'compact',
				compactPageButtons: 'bottom',
				compactWingPage: true,
				// Overlapping sets: a setup problem
				sets: '21-23, 22-24',
			}),
		).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const companion = new FakeCompanion(21, { 21: { b1: { text: 'GO', color: '#00ff00' } } })
		const surface = new WingSurface(
			'wing-test',
			'WING Compact',
			console_,
			navigatorOf(console_),
			createGrid('compact', { grid: '2x8', pageButtons: 'bottom' }),
			companion.context,
		)
		companion.surface = surface
		try {
			await elapse(10)
			expect(ready).toBe(true)
			await surface.init()
			await companion.drawPage()
			await elapse(10)
			expect(wing.values.get('/$ctl/user/U1/1/bu/name')).toBe('SETUP?')
			wing.press('/$ctl/user/U1/1/bu')
			wing.release('/$ctl/user/U1/1/bu')
			await elapse(200)
			expect(companion.calls.filter((c) => c.endsWith(' b1'))).toEqual([])
		} finally {
			await during(surface.close())
			await during(console_.stop())
		}
	})
})

describe('WingSurface with a wrong setup, where the plugin itself draws column 1', () => {
	it.each([
		{
			where: 'the left page button of a Compact',
			modelString: 'wing-compact',
			shown: ['/$ctl/cfg/cscmode', 'USER'],
			raw: { model: 'compact', sets: 'Opener 11-15, abc' },
			column: 'U1/1',
			label: 'HOLD HOME',
		},
		{
			where: 'the set menu on the Home layer',
			modelString: 'ngc-full',
			shown: ['/$ctl/user/sel', '16'],
			raw: { model: 'full', layers: '1-2, 16', homeLayer: '16', sets: 'Opener 11-12, Encore 21-22' },
			column: '16/1',
			label: '|Opener',
		},
	])('shows SETUP? at start on $where for 6 s, then its label', async (c) => {
		const wing = new SimulatedWing(c.modelString, { ...fakeInitialValues(c.modelString), [c.shown[0]]: c.shown[1] })
		const config = parseConnectionConfig(c.raw)
		const console_ = simulatedConsole(wing, config).console_
		console_.start()
		await elapse(10)
		const companion = new FakeCompanion(11, {})
		const grid = createGrid(config.model, { grid: config.compactGrid, pageButtons: config.compactPageButtons })
		const surface = new WingSurface('wing-test', 'WING', console_, navigatorOf(console_), grid, companion.context)
		companion.surface = surface
		const value = (setting: string) => wing.values.get(`/$ctl/user/${c.column}/${setting}`)
		try {
			await surface.init()
			await elapse(100)
			expect(value('bu/name')).toBe('SETUP?')
			expect(value('col')).toBe('9')
			await elapse(6500)
			expect(value('bu/name')).toBe(c.label)
			expect(value('col')).toBe('18')
		} finally {
			await during(surface.close())
			await during(console_.stop())
		}
	})
})

describe('WingSurface on a simulated WING that cannot change page: PAGE LOCK? after a Save', () => {
	it('shows PAGE LOCK? again after a Save while the surface still cannot change page', async () => {
		const wing = new SimulatedWing('ngc-full', { ...fakeInitialValues('ngc-full'), '/$ctl/user/sel': '2' })
		const console_ = simulatedConsole(wing, {
			...DEFAULT_CONNECTION_CONFIG,
			views: ['2', '5'],
			startPage: 20,
		}).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const companion = new FakeCompanion(5, { 5: { 'bu-1': { text: 'Wrong page' } } }, false)
		const surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			navigatorOf(console_),
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		const NAME = '/$ctl/user/2/1/bu/name'
		const shown = () => wing.setsTo(NAME).filter((n) => n === 'PAGE LOCK?').length
		try {
			await elapse(10)
			expect(ready).toBe(true)
			await surface.init()
			await companion.drawPage()
			await elapse(1520)
			expect(shown()).toBe(1)
			await elapse(6010)
			expect(wing.values.get(NAME)).toBe('Wrong page')
			expect(console_.updateConfig({ ...console_.config, restoreOnClose: false })).toBe(true)
			await elapse(1600)
			await companion.drawPage()
			await elapse(300)
			expect(shown()).toBe(2)
		} finally {
			await during(surface.close())
			await during(console_.stop())
		}
	}, 20000)
})

describe('WingSurface on a simulated full WING, layers 1-3 with sets 21-23 and Headliner 31-33, Home layer 8: the set menu', () => {
	let wing: SimulatedWing
	let console_: WingConsole
	let surface: WingSurface
	let companion: FakeCompanion
	const raw = {
		model: 'full',
		layers: '1-3',
		sets: '21-23, Headliner 31-33',
		homeLayer: '8',
	}
	const value = (path: string) => wing.values.get(`/$ctl/user/${path}`)
	const settle = async () => elapse(1600)
	const tap = (path: string) => {
		wing.press(`/$ctl/user/${path}`)
		wing.release(`/$ctl/user/${path}`)
	}
	const presses = () => companion.calls.filter((c) => /^(down|up|rotate) /.test(c))

	async function start(selected: string, extra: Record<string, unknown> = {}) {
		wing = new SimulatedWing('ngc-full', { ...fakeInitialValues('ngc-full'), '/$ctl/user/sel': selected })
		console_ = simulatedConsole(wing, parseConnectionConfig({ ...raw, ...extra })).console_
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const pages: Record<number, PageContent> = {}
		for (const page of [5, 21, 22, 23, 31, 32, 33, 43, 50]) {
			pages[page] = { 'bu-1': { text: `P${page}` }, 'bd-1': { text: `D${page}` }, 'enc-1': { text: `E${page}` } }
		}
		companion = new FakeCompanion(5, pages)
		const grid = createGrid('full', { grid: '2x8', pageButtons: 'none' })
		surface = new WingSurface('wing-test', 'WING', console_, navigatorOf(console_), grid, companion.context)
		companion.surface = surface
		await elapse(10)
		expect(ready).toBe(true)
		await surface.init()
		await companion.drawPage()
	}

	async function companionGoesTo(page: number): Promise<void> {
		companion.page = page
		await companion.drawPage()
	}

	afterEach(async () => {
		await during(surface.close())
		await during(console_.stop())
	})

	it('at start on the Home layer, shows the menu: upper row then lower row, the current set inverted, LEDs off, all else blank', async () => {
		await start('8', { sets: '21-23, Headliner 31-33, 41, 42, 43, 44' })
		await elapse(10)
		expect(value('8/1/bu/name')).toBe('|SET 1')
		expect(value('8/1/bd/name')).toBe('SET 5')
		expect([1, 2, 3, 4].map((c) => value(`8/${c}/bu/name`))).toEqual(['|SET 1', 'Headliner', 'SET 3', 'SET 4'])
		expect([1, 2, 3, 4].map((c) => value(`8/${c}/bd/name`))).toEqual(['SET 5', 'SET 6', ' ', ' '])
		for (const column of [1, 2, 3, 4]) expect(value(`8/${column}/led`)).toBe('0')
		expect(value('8/1/col')).toBe('18')
		for (const column of [3, 4]) expect(value(`8/${column}/bd/mode`)).toBe('MIDICCP')
		await settle()
		expect(companion.page).toBe(21)
	}, 10000)

	it('with neither another layer nor a set, shows SETUP? on column 1 for 6 s and then what was there', async () => {
		await start('8', { layers: '', sets: '' })
		await elapse(200)
		expect(value('8/1/bu/name')).toBe('SETUP?')
		expect(value('8/1/col')).toBe('9')
		await elapse(6200)
		expect(value('8/1/bu/name')).toBe(fakeInitialValues('ngc-full')['/$ctl/user/8/1/bu/name'])
		expect(value('8/1/bu/mode')).toBe(fakeInitialValues('ngc-full')['/$ctl/user/8/1/bu/mode'])
	}, 10000)

	it('on another layer at start, Companion pages never reach the Home layer, which keeps the menu', async () => {
		await start('2')
		await elapse(280)
		expect(companion.page).toBe(22)
		expect(value('2/1/bu/name')).toBe('P22')
		await settle()
		expect(companion.pagesDrawn.filter((page) => page === 21)).toHaveLength(1)
		expect(wing.setsTo('/$ctl/user/8/1/bu/name').filter((name) => name !== '|SET 1')).toEqual([])
		expect(value('8/1/bu/name')).toBe('|SET 1')
	}, 10000)

	async function onMenu(extra: Record<string, unknown> = {}) {
		await start('8', extra)
		await elapse(10)
		expect(value('8/2/bu/name')).toBe('Headliner')
		await settle()
	}

	it('a press on a set enters it at its first page and selects the first layer, never reaching Companion', async () => {
		await onMenu()
		tap('8/2/bu')
		await elapse(10)
		expect(value('sel')).toBe('1')
		expect(companion.page).toBe(31)
		await elapse(10)
		expect(value('1/1/bu/name')).toBe('P31')
		expect(presses()).toEqual([])
		wing.consoleSet('/$ctl/user/sel', 8)
		await elapse(10)
		expect(value('8/2/bu/name')).toBe('|Headliner')
		expect(value('8/1/bu/name')).toBe('SET 1')
		expect(value('8/2/led')).toBe('0')
	}, 15000)

	it('a set on a lower button is marked by its inverted label, with every LED off, as the WING has one LED per column', async () => {
		await onMenu({ sets: '21-23, Headliner 31-33, 41, 42, 43, 44' })
		tap('8/1/bd')
		await elapse(10)
		expect(value('sel')).toBe('1')
		expect(companion.page).toBe(43)
		wing.consoleSet('/$ctl/user/sel', 8)
		await elapse(10)
		expect(value('8/1/bd/name')).toBe('|SET 5')
		expect(value('8/1/bu/name')).toBe('SET 1')
		for (const column of [1, 2, 3, 4]) expect(value(`8/${column}/led`)).toBe('0')
	}, 15000)

	it('free buttons and the encoders are blank, and their presses and turns are ignored', async () => {
		await onMenu()
		for (const column of [1, 2, 3, 4]) {
			expect(value(`8/${column}/enc/name`)).toBe(' ')
			expect(value(`8/${column}/enc/mode`)).toBe('MIDICC')
		}
		tap('8/3/bu')
		tap('8/1/bd')
		tap('8/1/enc')
		wing.consoleSet('/$ctl/user/8/2/enc/val', 70)
		await elapse(500)
		expect(presses()).toEqual([])
		expect(companion.page).toBe(21)
		expect(value('sel')).toBe('8')
	}, 15000)

	it('a Companion jump to a set page enters that set and selects its layer; any other page is pulled back', async () => {
		await onMenu()
		await companionGoesTo(50)
		await elapse(10)
		expect(companion.page).toBe(21)
		await settle()
		expect(value('sel')).toBe('8')
		expect(value('8/1/bu/name')).toBe('|SET 1')
		await companionGoesTo(32)
		await elapse(10)
		expect(value('sel')).toBe('2')
		expect(value('2/1/bu/name')).toBe('P32')
		await settle()
		expect(companion.page).toBe(32)
		expect(value('8/2/bu/name')).toBe('|Headliner')
		expect(value('8/1/bu/name')).toBe('SET 1')
	}, 15000)

	it('gives every set menu control back on close, encoders included, even without restoring', async () => {
		await onMenu({ restoreOnClose: false })
		await during(surface.close())
		await during(console_.stop())
		for (const column of [1, 2, 3, 4]) {
			expect(value(`8/${column}/bu/name`)).toBe(`Orig ${column}`)
			expect(value(`8/${column}/bu/mode`)).toBe('MUTE')
			expect(value(`8/${column}/bd/mode`)).toBe('OFF')
			expect(value(`8/${column}/enc/mode`)).toBe('OFF')
			expect(value(`8/${column}/col`)).toBe('3')
		}
	}, 15000)

	it('gives the Home layer back when Sets is emptied', async () => {
		await onMenu()
		console_.updateConfig(parseConnectionConfig({ ...raw, sets: '' }))
		await elapse(10)
		expect(value('8/1/bu/name')).toBe('Orig 1')
		expect(value('8/1/enc/mode')).toBe('OFF')
		expect(value('8/1/bd/mode')).toBe('OFF')
	}, 15000)
})

describe('WingSurface: a Companion page change within 1.5 s of a step of its own', () => {
	it('shows the page it is on, without PAGE LOCK?, if a page button is pressed right after that change', async () => {
		const host = compactHost()
		await host.start()
		await elapse(2000)
		await tap(host.wing, 'U4/4')
		await elapse(200)
		host.goTo(21)
		await elapse(100)
		await tap(host.wing, 'U4/4')
		await elapse(3000)
		expect(warnedPageLock(host.wing)).toBe(false)
		expect(shownName(host.wing, 'U1/1')).toBe(`P${host.page} b1`)
	})

	it('on a Compact, shows the page Companion went back to', async () => {
		const host = compactHost()
		await host.start()
		await elapse(2000)
		await tap(host.wing, 'U4/4')
		await elapse(200)
		expect([host.page, shownName(host.wing, 'U1/1')]).toEqual([22, 'P22 b1'])
		host.goTo(21)
		await elapse(1000)
		expect(host.page).toBe(21)
		expect([shownName(host.wing, 'U1/1'), shownName(host.wing, 'U4/4')]).toEqual(['P21 b1', 'PAGE 2 >'])
	})

	it('selects the layer of the page of the set Companion went to', async () => {
		const host = fullHost({ layers: '1-3', sets: '21-23' }, '1')
		await host.start()
		await elapse(3000)
		host.wing.consoleSet('/$ctl/user/sel', 3)
		await elapse(300)
		expect(host.page).toBe(23)
		host.goTo(22)
		await elapse(1000)
		expect([host.wing.values.get('/$ctl/user/sel'), host.page]).toEqual(['2', 22])
	})

	it('while page changes are not allowed, shows the page Companion went to during a retry', async () => {
		const host = fullHost({ layers: '1-4', startPage: 21 }, '1')
		await host.start()
		await elapse(3000)
		host.canChangePage = false
		host.wing.consoleSet('/$ctl/user/sel', 4)
		await elapse(10000)
		expect(shownName(host.wing, '4/1')).toBe('P21 bu-1')
		host.drawPage()
		await elapse(300)
		host.goTo(22)
		await elapse(3000)
		expect(shownName(host.wing, '4/1')).toBe('P22 bu-1')
	})

	it('without sets, pulls Companion back to the page of the layer', async () => {
		const host = fullHost({ layers: '1-3', startPage: 21 }, '1')
		await host.start()
		await elapse(3000)
		host.wing.consoleSet('/$ctl/user/sel', 3)
		await elapse(300)
		host.goTo(22)
		await elapse(1000)
		expect(host.page).toBe(23)
	})
})

describe('WingSurface during the start scan', () => {
	it('passes no press or turn to Companion, which is on the page of another layer', async () => {
		const host = fullHost({ layers: '1-8', startPage: 21 }, '1')
		await host.start()
		await elapse(700)
		expect(host.page).toBeGreaterThan(21)
		expect(shownName(host.wing, '1/1')).toBe('P21 bu-1')
		await tap(host.wing, '1/1')
		host.wing.consoleSet('/$ctl/user/1/1/enc/val', 66)
		await elapse(5000)
		expect(host.keys).toEqual([])
		await tap(host.wing, '1/1')
		await elapse(100)
		expect(host.keys).toEqual(['down bu-1@21', 'up bu-1@21'])
	})

	it('follows a Companion page change, without PAGE LOCK?', async () => {
		const host = fullHost({ layers: '1-4', sets: '21-24, 31-34' }, '1')
		await host.start()
		await elapse(400)
		expect(host.page).toBe(22)
		host.goTo(32)
		await elapse(10000)
		expect(warnedPageLock(host.wing)).toBe(false)
		expect([host.wing.values.get('/$ctl/user/sel'), host.page]).toEqual(['2', 32])
	})
})

describe('WingSurface: a button held while its connection stops', () => {
	it.each(['a Save that restarts', 'disabling'])('is released in Companion: %s', async (how) => {
		const host = compactHost()
		await host.start()
		await elapse(2000)
		host.wing.press('/$ctl/user/U1/1/bu')
		await elapse(100)
		if (how === 'disabling') await during(host.remote.stopConnections(['c']))
		else await host.save({ midiChannel: 5 })
		await elapse(1000)
		host.wing.release('/$ctl/user/U1/1/bu')
		await elapse(3000)
		expect(host.keys).toEqual(['down b1@21', 'up b1@21'])
	})
})

describe('WingSurface: settings and buttons of the set menu', () => {
	it.each([60, 100, 150])(
		'lights the coloured button under the finger that chose a set, after a tap of %i ms',
		async (ms) => {
			const host = compactHost({ sets: '21-23, 31-33' })
			await host.start()
			await elapse(2000)
			expect(host.navigator.isOnMenu(0)).toBe(true)
			await tap(host.wing, 'U1/2', ms)
			await elapse(3000)
			expect(shownName(host.wing, 'U1/2')).toBe('P31 b9')
			expect(host.wing.ledLit('/$ctl/user/U1/2/bu')).toBe(true)
		},
	)

	it.each<{ how: string; end: (host: CompanionHost) => Promise<void>; onMenu: boolean }>([
		{
			how: 'the WING was lost',
			end: async ({ wing }) => {
				wing.silent = true
				await elapse(20000)
				wing.release('/$ctl/user/U1/2/bu')
				wing.silent = false
			},
			onMenu: true,
		},
		{
			how: 'the engineer changed the button',
			end: async ({ wing }) => {
				wing.consoleSet('/$ctl/user/U1/2/bu/mode', 'MUTE')
				await elapse(3000)
				wing.release('/$ctl/user/U1/2/bu')
			},
			onMenu: true,
		},
		{
			how: 'the WING left USER mode and came back',
			end: async ({ wing }) => {
				wing.consoleSet('/$ctl/cfg/cscmode', 'DCA')
				await elapse(1000)
				wing.consoleSet('/$ctl/cfg/cscmode', 'USER')
				await elapse(1000)
				wing.release('/$ctl/user/U1/2/bu')
			},
			onMenu: true,
		},
		{
			how: 'a Save restarted the connection',
			end: async (host) => {
				await host.save({ midiChannel: 5 })
				await elapse(1000)
				host.wing.release('/$ctl/user/U1/2/bu')
			},
			onMenu: false,
		},
	])('chooses no set when $how while its button was held', async ({ end, onMenu }) => {
		const host = compactHost({ sets: '21-23, 31-33', compactWingPage: true })
		await host.start()
		await elapse(2000)
		await tap(host.wing, 'U4/3', 700)
		await elapse(2000)
		expect(host.navigator.isOnMenu(0)).toBe(true)
		host.wing.press('/$ctl/user/U1/2/bu')
		await elapse(100)
		await end(host)
		await elapse(20000)
		expect(host.navigator.isOnMenu(0)).toBe(onMenu)
		expect(host.page).toBe(21)
		expect(shownName(host.wing, 'U4/4')).toBe('SET 1 >')
		expect(host.keys).toEqual([])
		if (!onMenu) await tap(host.wing, 'U4/3', 700)
		await elapse(2000)
		await tap(host.wing, 'U1/2')
		await elapse(3000)
		expect(host.navigator.isOnMenu(0)).toBe(false)
		expect(shownName(host.wing, 'U4/4')).toBe('SET 2 >')
	})

	it.each([true, false])(
		'keeps the WING page of a set chosen while Companion was locked, with Wrap around %s',
		async (compactWrap) => {
			const host = compactHost({ sets: '21-23, 31-33', compactWingPage: true, compactWrap })
			await host.start()
			await elapse(2000)
			await tap(host.wing, 'U4/3', 700)
			await elapse(2000)
			await host.lock(true)
			await tap(host.wing, 'U1/2')
			await elapse(3000)
			expect(shownName(host.wing, 'U4/4')).toBe('SET 2 >')
			await host.lock(false)
			await elapse(3000)
			expect(host.page).toBe(31)
			expect(host.navigator.isGivenBack(0)).toBe(true)
			expect(shownName(host.wing, 'U4/4')).toBe('SET 2 >')
		},
	)

	it('gives the buttons back on the WING page after its setting was unticked and ticked on the menu', async () => {
		const host = compactHost({ sets: '21-23, 31-33', compactWingPage: true })
		await host.start()
		await elapse(2000)
		await tap(host.wing, 'U4/3', 700)
		await elapse(2000)
		expect(host.navigator.isOnMenu(0)).toBe(true)
		await host.save({ compactWingPage: false })
		await elapse(2000)
		await host.save({ compactWingPage: true })
		await elapse(2000)
		await tap(host.wing, 'U4/4')
		await elapse(3000)
		expect(shownName(host.wing, 'U4/4')).toBe('SET 1 >')
		const taken = [...host.wing.values].filter(([path, v]) => /\/U\d\/\d\/bu\/mode$/.test(path) && v === 'MIDICCP')
		expect(taken.map(([path]) => path)).toEqual(['/$ctl/user/U4/3/bu/mode', '/$ctl/user/U4/4/bu/mode'])
	})
})

describe('WingSurface locked in Companion', () => {
	it('does the start scan after the unlock, also if the WING was lost in between', async () => {
		const host = fullHost({ layers: '1-4', startPage: 21 }, '1')
		host.locked = true
		await host.start()
		await elapse(3000)
		host.wing.silent = true
		await elapse(14000)
		host.wing.silent = false
		await elapse(3000)
		await host.lock(false)
		await elapse(5000)
		const modes = [1, 2, 3, 4].map((layer) => host.wing.values.get(`/$ctl/user/${layer}/1/bu/mode`))
		expect(modes).toEqual(['MIDICCP', 'MIDICCP', 'MIDICCP', 'MIDICCP'])
	})

	it.each([300, 1000, 4000])('goes on with the start scan when unlocked %i ms after a lock during it', async (ms) => {
		const host = fullHost({ layers: '1-4', startPage: 21 }, '1')
		await host.start()
		await elapse(400)
		await host.lock(true)
		await elapse(ms)
		await host.lock(false)
		await elapse(6000)
		expect(warnedPageLock(host.wing)).toBe(false)
		const modes = [1, 2, 3, 4].map((layer) => host.wing.values.get(`/$ctl/user/${layer}/1/bu/mode`))
		expect([host.page, ...modes]).toEqual([21, 'MIDICCP', 'MIDICCP', 'MIDICCP', 'MIDICCP'])
		await tap(host.wing, '1/1')
		await elapse(100)
		expect(host.keys).toEqual(['down bu-1@21', 'up bu-1@21'])
	})

	it('goes to the page of a layer selected while locked, also if a step came just before the lock', async () => {
		const host = fullHost({ layers: '1-3', startPage: 21 }, '1')
		await host.start()
		await elapse(3000)
		host.wing.consoleSet('/$ctl/user/sel', 2)
		await elapse(300)
		await host.lock(true)
		await elapse(200)
		host.wing.consoleSet('/$ctl/user/sel', 3)
		await elapse(300)
		await host.lock(false)
		await elapse(5000)
		await tap(host.wing, '3/1')
		await elapse(100)
		expect([shownName(host.wing, '3/1'), host.keys]).toEqual(['P23 bu-1', ['down bu-1@23', 'up bu-1@23']])
	})

	it('shows no PAGE LOCK? on a layer change, and goes to the page of the layer once unlocked', async () => {
		const host = fullHost({ layers: '1-3', startPage: 21 }, '1')
		await host.start()
		await elapse(3000)
		await host.lock(true)
		host.wing.consoleSet('/$ctl/user/sel', 2)
		await elapse(3000)
		await host.lock(false)
		await elapse(1000)
		expect(warnedPageLock(host.wing)).toBe(false)
		expect([host.page, shownName(host.wing, '2/1')]).toEqual([22, 'P22 bu-1'])
	})

	it.each([500, 1200])('shows no PAGE LOCK? if unlocked %i ms after a layer change', async (ms) => {
		const host = fullHost({ layers: '1-3', startPage: 21 }, '1')
		await host.start()
		await elapse(3000)
		await host.lock(true)
		host.wing.consoleSet('/$ctl/user/sel', 2)
		await elapse(ms)
		await host.lock(false)
		await elapse(3000)
		expect(warnedPageLock(host.wing)).toBe(false)
		expect(host.page).toBe(22)
	})
})
