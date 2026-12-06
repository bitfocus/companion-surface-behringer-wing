import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SurfaceContext } from '@companion-surface/base'
import { WingConsole } from '../console.js'
import { DEFAULT_CONNECTION_CONFIG, parseConnectionConfig, SURFACE_CONFIG_FIELDS } from '../config.js'
import { OscSubscriptionSource } from '../events/osc-subscription.js'
import { createGrid } from '../grid.js'
import { WingSurface } from '../surface.js'
import type { SetTimer } from '../page-follower.js'
import { fakeInitialValues, FakeWing } from './fake-wing.js'

async function waitFor(check: () => boolean, timeout = 3000): Promise<void> {
	const start = Date.now()
	while (!check()) {
		if (Date.now() - start > timeout) throw new Error('Timed out')
		await new Promise((r) => setTimeout(r, 10))
	}
}

function fakeContext() {
	const calls: string[] = []
	const context = {
		isLocked: false,
		capabilities: { supportsNonSquareButtons: undefined, supportsLeds: undefined },
		disconnect: () => calls.push('disconnect'),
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

const STUCK_WARNING = 'Follows the layer selected on the WING'

describe('WingSurface on a fake full WING, layers 2 and 5 chosen, on pages 20-21', () => {
	let wing: FakeWing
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
		wing = new FakeWing('ngc-full', { ...fakeInitialValues('ngc-full'), '/$ctl/user/sel': '2' })
		await wing.start()
		console_ = new WingConsole(
			{ ...DEFAULT_CONNECTION_CONFIG, address: '127.0.0.1', oscPort: wing.port, views: ['2', '5'], startPage: 20 },
			(_config, client) => new OscSubscriptionSource(client),
		)
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		await waitFor(() => ready)
	})

	afterEach(async () => {
		await surface?.close()
		surface = undefined
		await console_.stop()
		wing.stop()
		delete global_.SURFACE_LOGGER
	})

	async function open(companion: FakeCompanion): Promise<string[]> {
		surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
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

	it("visits every layer's page once at start, then ends on the shown layer's page", async () => {
		const companion = new FakeCompanion(5, pages)
		await open(companion)
		await waitFor(() => companion.pagesDrawn.filter((p) => p >= 20).length === 3)
		expect(companion.pagesDrawn.filter((p) => p >= 20)).toEqual([20, 21, 20])
		expect(companion.page).toBe(20)
		await waitFor(() => wing.values.get('/$ctl/user/2/1/bu/name') === 'Layer 2')
		expect(wing.setsTo('/$ctl/user/2/1/bu/name')).toEqual(['Layer 2'])
	})

	it("takes over every layer's used controls during the scan, but writes only the shown layer's labels", async () => {
		const companion = new FakeCompanion(5, pages)
		await open(companion)
		await waitFor(() => wing.values.get('/$ctl/user/5/3/bu/mode') === 'MIDICCP')
		await waitFor(() => wing.values.get('/$ctl/user/5/4/enc/mode') === 'MIDICC')
		await waitFor(() => wing.values.get('/$ctl/user/2/1/bu/mode') === 'MIDICCP')
		await new Promise((r) => setTimeout(r, 300))
		// Layer 5 is not shown: no labels, colours or LEDs written there
		for (const suffix of ['/name', '/col', '/led']) expect(written('/$ctl/user/5/', suffix)).toBe(false)
		// Empty controls stay the engineer's
		expect(written('/$ctl/user/2/2/')).toBe(false)
		expect(written('/$ctl/user/5/4/bu')).toBe(false)

		// Switching to layer 5 needs no takeover: only its labels are written
		const before = modeSets()
		wing.consoleSet('/$ctl/user/sel', 5)
		await waitFor(() => wing.values.get('/$ctl/user/5/3/bu/name') === 'Later')
		await waitFor(() => wing.values.get('/$ctl/user/5/4/enc/name') === 'Gain')
		expect(modeSets()).toBe(before)
	})

	it('takes over only the page it sees if page changes are not allowed, and warns', async () => {
		const companion = new FakeCompanion(20, pages, false)
		await open(companion)
		await waitFor(() => warnings.some((w) => w.includes(STUCK_WARNING)), 4000)
		// After the 6 s PAGE LOCK? warning
		await waitFor(() => wing.values.get('/$ctl/user/2/1/bu/name') === 'Layer 2', 8000)
		await new Promise((r) => setTimeout(r, 300))
		expect(written('/$ctl/user/5/')).toBe(false)
		expect(warnings.filter((w) => w.includes(STUCK_WARNING))).toHaveLength(1)
	}, 15000)

	it('shows PAGE LOCK? on the console once when page changes are not allowed, in red for 6 s', async () => {
		const companion = new FakeCompanion(5, pages, false)
		await open(companion)
		await waitFor(() => wing.values.get('/$ctl/user/2/1/bu/name') === 'PAGE LOCK?', 4000)
		expect(wing.values.get('/$ctl/user/2/1/col')).toBe('9')
		await new Promise((r) => setTimeout(r, 7000))
		expect(wing.values.get('/$ctl/user/2/1/bu/name')).toBe('Wrong page')
		const shown = wing.received.filter((m) => m.address.endsWith('/name') && m.args[0]?.value === 'PAGE LOCK?')
		expect(new Set(shown.map((m) => m.address))).toEqual(
			new Set(['/$ctl/user/2/1/enc/name', '/$ctl/user/2/1/bu/name', '/$ctl/user/2/1/bd/name']),
		)
		expect(shown).toHaveLength(3)
	}, 15000)

	it('sends presses and turns of the shown layer to the grid, and ignores other layers', async () => {
		const companion = new FakeCompanion(20, {
			20: { 'bd-3': { text: 'Used' }, 'enc-1': { text: 'Used' } },
			21: { 'bu-1': { text: 'Used' } },
		})
		const calls = await open(companion)
		await waitFor(() => wing.values.get('/$ctl/user/2/1/enc/mode') === 'MIDICC')
		await waitFor(() => wing.values.get('/$ctl/user/2/3/bd/mode') === 'MIDICCP')
		await waitFor(() => wing.values.get('/$ctl/user/5/1/bu/mode') === 'MIDICCP')
		wing.press('/$ctl/user/2/3/bd')
		wing.consoleSet('/$ctl/user/2/1/enc/val', 66)
		wing.press('/$ctl/user/5/1/bu') // layer 5 is not shown
		await waitFor(() => calls.includes('rotate enc-1 2'))
		wing.release('/$ctl/user/2/3/bd')
		await waitFor(() => calls.includes('up bd-3'))
		expect(calls.filter((c) => !c.startsWith('page'))).toEqual(['down bd-3', 'rotate enc-1 2', 'up bd-3'])
	})
})

describe('WingSurface on a fake full WING, layers typed as "9, 1-4" from page 10', () => {
	it('puts the layers in number order on pages 10-14: layer 1 on page 10, layer 9 on page 14', async () => {
		const wing = new FakeWing('ngc-full', { ...fakeInitialValues('ngc-full'), '/$ctl/user/sel': '9' })
		await wing.start()
		const config = parseConnectionConfig({
			model: 'full',
			address: '127.0.0.1',
			oscPort: wing.port,
			layers: '9, 1-4',
			startPage: 10,
		})
		const console_ = new WingConsole(config, (_config, client) => new OscSubscriptionSource(client))
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const empty = { 'bu-1': { text: '' } }
		const companion = new FakeCompanion(10, { 10: empty, 11: empty, 12: empty, 13: empty, 14: empty })
		const surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		const pageCalls = () => companion.calls.filter((c) => c.startsWith('page'))
		try {
			await waitFor(() => ready)
			expect(console_.views.map((v) => v.id)).toEqual(['1', '2', '3', '4', '9'])
			await surface.init()

			// Layer 9 is shown: the scan visits pages 10 to 14 and stays on 14
			await companion.drawPage()
			await waitFor(() => companion.pagesDrawn.length === 5)
			await new Promise((r) => setTimeout(r, 400))
			expect(companion.pagesDrawn).toEqual([10, 11, 12, 13, 14])
			expect(pageCalls()).toEqual(['page+', 'page+', 'page+', 'page+'])

			// Layer 1 is selected: back to page 10
			companion.calls.length = 0
			wing.consoleSet('/$ctl/user/sel', 1)
			await waitFor(() => pageCalls().length === 4)
			expect(pageCalls()).toEqual(['page-', 'page-', 'page-', 'page-'])
		} finally {
			await surface.close()
			await console_.stop()
			wing.stop()
		}
	})
})

describe('WingSurface on a fake full WING, layers "1-4, 9" with sets 21-25 and 31-33', () => {
	let wing: FakeWing
	let console_: WingConsole
	let surface: WingSurface
	let companion: FakeCompanion
	const raw = { model: 'full', address: '127.0.0.1', layers: '1-4, 9', sets: '21-25, 31-33', startPage: 5 }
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
	const settle = async () => new Promise((r) => setTimeout(r, 1600))

	/** As "Surface: Set to page" in Companion: the surface moves, and the new page is drawn */
	async function companionGoesTo(page: number): Promise<void> {
		companion.page = page
		await companion.drawPage()
	}

	beforeEach(async () => {
		wing = new FakeWing('ngc-full', fakeInitialValues('ngc-full'))
		await wing.start()
		console_ = new WingConsole(
			parseConnectionConfig({ ...raw, oscPort: wing.port }),
			(_config, client) => new OscSubscriptionSource(client),
		)
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		companion = new FakeCompanion(21, pages)
		surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		await waitFor(() => ready)
		await surface.init()
		await companion.drawPage()
		// The first set is current: the scan visits its pages and ends on layer 1's
		await waitFor(() => companion.pagesDrawn.at(-1) === 21 && companion.pagesDrawn.includes(25))
		await settle()
		companion.calls.length = 0
	})

	afterEach(async () => {
		await surface.close()
		await console_.stop()
		wing.stop()
	})

	it('enters the set of a page Companion goes to, and selects the layer that shows that page', async () => {
		expect(wing.values.get('/$ctl/user/9/1/bu/mode')).toBe('MIDICCP')
		await companionGoesTo(33)
		await waitFor(() => wing.values.get('/$ctl/user/sel') === '3')
		expect(console_.activeView).toBe(2)
		await waitFor(() => wing.values.get('/$ctl/user/3/1/bu/name') === 'Set 2, layer 3')
		expect(pageCalls()).toEqual([])
		expect(companion.page).toBe(33)

		wing.consoleSet('/$ctl/user/sel', 2)
		await waitFor(() => companion.page === 32)

		// Set 2 has no page for layer 9: it is given back to the engineer, and the surface stays where it is
		await waitFor(() => wing.values.get('/$ctl/user/9/1/bu/mode') === 'MUTE')
		await settle()
		companion.calls.length = 0
		wing.consoleSet('/$ctl/user/sel', 9)
		await waitFor(() => console_.activeView === 4)
		await new Promise((r) => setTimeout(r, 100))
		expect(pageCalls()).toEqual([])
		expect(wing.values.get('/$ctl/user/9/1/bu/name')).toBe('Orig 1')
	})

	it('selects the matching layer for a page of the current set too, and enters a set with no layer shown', async () => {
		await companionGoesTo(22)
		await waitFor(() => wing.values.get('/$ctl/user/sel') === '2')
		wing.consoleSet('/$ctl/user/sel', 7)
		await waitFor(() => console_.activeView === null)
		await settle()
		await companionGoesTo(31)
		await waitFor(() => wing.values.get('/$ctl/user/sel') === '1')
		expect(pageCalls()).toEqual([])
	})

	it('pulls a page outside every set back into the current set', async () => {
		await companionGoesTo(32)
		await waitFor(() => wing.values.get('/$ctl/user/sel') === '2')
		await settle()
		await companionGoesTo(7)
		await waitFor(() => companion.page === 32)
		expect(wing.values.get('/$ctl/user/sel')).toBe('2')
	})

	it('applies changed sets without a reconnect, back in the first set', async () => {
		await companionGoesTo(32)
		await waitFor(() => wing.values.get('/$ctl/user/sel') === '2')
		await settle()
		expect(console_.updateConfig(parseConnectionConfig({ ...raw, oscPort: wing.port, sets: '41-45, 51-55' }))).toBe(
			true,
		)
		await waitFor(() => companion.page === 42)
		expect(console_.updateConfig(parseConnectionConfig({ ...raw, oscPort: wing.port, sets: '' }))).toBe(true)
		await waitFor(() => companion.page === 6)
	})
})

describe('WingSurface on a fake full WING, layers 1-3 with sets 21-25 and 31-33, home page 10 on layer 8', () => {
	let wing: FakeWing
	let console_: WingConsole
	let surface: WingSurface
	let companion: FakeCompanion
	const raw = {
		model: 'full',
		address: '127.0.0.1',
		layers: '1-3',
		sets: '21-25, 31-33',
		homePage: '10',
		homeLayer: '8',
	}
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
	const settle = async () => new Promise((r) => setTimeout(r, 1600))

	async function companionGoesTo(page: number): Promise<void> {
		companion.page = page
		await companion.drawPage()
	}

	beforeEach(async () => {
		wing = new FakeWing('ngc-full', fakeInitialValues('ngc-full'))
		await wing.start()
		console_ = new WingConsole(
			parseConnectionConfig({ ...raw, oscPort: wing.port }),
			(_config, client) => new OscSubscriptionSource(client),
		)
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		companion = new FakeCompanion(5, pages)
		surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		await waitFor(() => ready)
		await surface.init()
		await companion.drawPage()
		await waitFor(() => companion.pagesDrawn.at(-1) === 10 && companion.pagesDrawn.includes(23))
		await settle()
	})

	afterEach(async () => {
		await surface.close()
		await console_.stop()
		wing.stop()
	})

	it('starts at home: the surface on the home page, the WING on the Home layer', async () => {
		expect(wing.values.get('/$ctl/user/sel')).toBe('8')
		expect(companion.page).toBe(10)
		await waitFor(() => wing.values.get('/$ctl/user/8/1/bu/name') === 'Home')
		// The first set's layers are taken over too, ready to be selected
		expect(wing.values.get('/$ctl/user/3/1/bu/mode')).toBe('MIDICCP')
	})

	it('shows the home page on the Home layer, and the current set on the other layers', async () => {
		wing.consoleSet('/$ctl/user/sel', 2)
		await waitFor(() => companion.page === 22)
		await settle()
		wing.consoleSet('/$ctl/user/sel', 8)
		await waitFor(() => companion.page === 10)
		await settle()
		expect(companion.page).toBe(10)
	})

	it('selects the Home layer when Companion goes home, and the matching layer when it goes into a set', async () => {
		await companionGoesTo(32)
		await waitFor(() => wing.values.get('/$ctl/user/sel') === '2')
		await settle()
		await companionGoesTo(10)
		await waitFor(() => wing.values.get('/$ctl/user/sel') === '8')
		await settle()
		expect(companion.page).toBe(10)
		// Set 2 is still current
		wing.consoleSet('/$ctl/user/sel', 3)
		await waitFor(() => companion.page === 33)
	})

	it('stays in the set it was in after a network drop', async () => {
		await companionGoesTo(32)
		await waitFor(() => wing.values.get('/$ctl/user/sel') === '2')
		await settle()
		// Companion closes the surface and opens a new one once the console is ready again
		await surface.close()
		Object.defineProperty(console_, 'reconnected', { get: () => true, configurable: true })
		surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		await surface.init()
		await companion.drawPage()
		await new Promise((r) => setTimeout(r, 3000))
		expect(wing.values.get('/$ctl/user/sel')).toBe('2')
		expect(companion.page).toBe(32)
	}, 20000)

	it('a Companion jump made while a layer change is settling is followed, not ignored or undone', async () => {
		wing.consoleSet('/$ctl/user/sel', 2)
		await waitFor(() => companion.page === 22)
		await new Promise((r) => setTimeout(r, 100))
		await companionGoesTo(31)
		await settle()
		await new Promise((r) => setTimeout(r, 500))
		await companion.drawPage()
		await new Promise((r) => setTimeout(r, 500))
		expect(companion.page).toBe(31)
		expect(wing.values.get('/$ctl/user/sel')).toBe('1')
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Set 2, layer 1', 1000)
	}, 15000)

	it('a Companion jump to a set page past the chosen layers does not select the Home layer', async () => {
		wing.consoleSet('/$ctl/user/sel', 1)
		await waitFor(() => companion.page === 21)
		await settle()
		await companionGoesTo(24)
		await new Promise((r) => setTimeout(r, 2000))
		expect(wing.values.get('/$ctl/user/sel')).toBe('1')
		expect(companion.page).toBe(21)
	}, 15000)
})

describe('WingSurface on a fake full WING, a home page without sets', () => {
	it('goes home on the Home layer, and to First page on the other layers', async () => {
		const wing = new FakeWing('ngc-full', fakeInitialValues('ngc-full'))
		await wing.start()
		const config = parseConnectionConfig({
			model: 'full',
			address: '127.0.0.1',
			oscPort: wing.port,
			layers: '1-2',
			startPage: 20,
			homePage: '1',
			homeLayer: '16',
		})
		const console_ = new WingConsole(config, (_config, client) => new OscSubscriptionSource(client))
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const used = (text: string) => ({ 'bu-1': { text } })
		const companion = new FakeCompanion(20, { 1: used('Home'), 20: used('Layer 1'), 21: used('Layer 2') })
		const surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		try {
			await waitFor(() => ready)
			expect(console_.views.map((v) => v.id)).toEqual(['1', '2', '16'])
			await surface.init()
			await companion.drawPage()
			await waitFor(() => companion.page === 1 && wing.values.get('/$ctl/user/16/1/bu/name') === 'Home')
			expect(wing.values.get('/$ctl/user/sel')).toBe('16')
			wing.consoleSet('/$ctl/user/sel', 2)
			await waitFor(() => companion.page === 21)
		} finally {
			await surface.close()
			await console_.stop()
			wing.stop()
		}
	})
})

describe('WingSurface on a fake full WING whose Layers "1000" left only the Home layer', () => {
	it('shows SETUP? on column 1 of the Home layer it starts on, and not again after a network drop', async () => {
		const wing = new FakeWing('ngc-full', fakeInitialValues('ngc-full'))
		await wing.start()
		const port = wing.port
		const config = parseConnectionConfig({
			model: 'full',
			address: '127.0.0.1',
			oscPort: port,
			layers: '1000',
			homePage: '1',
			homeLayer: '16',
		})
		const console_ = new WingConsole(config, (_config, client) => new OscSubscriptionSource(client))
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
				createGrid('full', { grid: '2x8', pageButtons: 'none' }),
				companion.context,
			)
			companion.surface = surface
			return surface
		}
		let surface = open()
		let again = wing
		const NAME = '/$ctl/user/16/1/bu/name'
		try {
			await waitFor(() => readyCount === 1)
			await surface.init()
			await companion.drawPage()
			await waitFor(() => wing.values.get(NAME) === 'SETUP?' && wing.values.get('/$ctl/user/16/1/col') === '9')
			expect(wing.values.get('/$ctl/user/sel')).toBe('16')
			await waitFor(() => wing.values.get(NAME) === 'Home', 8000)

			// The network drops, and the console answers again
			wing.stop()
			await new Promise((r) => setTimeout(r, 100))
			const realNow = Date.now
			const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 11000)
			await waitFor(() => lost, 8000)
			now.mockRestore()
			await surface.close()
			// The console kept what it showed through the drop
			again = new FakeWing('ngc-full', { ...Object.fromEntries(wing.values), '/$ctl/user/sel': '16' })
			await again.start(port)
			await waitFor(() => readyCount === 2, 8000)
			surface = open()
			await surface.init()
			await companion.drawPage()
			await waitFor(() => again.values.get(NAME) === 'Home')
			await new Promise((r) => setTimeout(r, 300))
			expect(again.setsTo(NAME)).not.toContain('SETUP?')
		} finally {
			await surface.close()
			await console_.stop()
			wing.stop()
			again.stop()
		}
	}, 30000)
})

describe('WingSurface on a fake WING Compact, User on pages 1-3 and DCA from page 10', () => {
	it("keeps Companion's page inside the mode's range, and goes back to the last used page of each mode", async () => {
		const wing = new FakeWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		await wing.start()
		const raw = {
			model: 'compact',
			address: '127.0.0.1',
			oscPort: wing.port,
			compactUser: true,
			compactUserFirstPage: 1,
			compactUserLastPage: 3,
			compactDca: true,
			compactDcaFirstPage: 10,
			compactDcaLastPage: 0,
		}
		const console_ = new WingConsole(parseConnectionConfig(raw), (_config, client) => new OscSubscriptionSource(client))
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const fake = fakeContext()
		const surface = new WingSurface(
			'wing-test',
			'WING Compact',
			console_,
			createGrid('compact', { grid: '8x2', pageButtons: 'none' }),
			fake.context,
		)
		const signal = new AbortController().signal
		const pageCalls = () => fake.calls.filter((c) => c.startsWith('page'))
		try {
			await waitFor(() => ready)
			await surface.init()

			// User mode is shown and the surface is on its first page; Companion pages forward to page 2: it sticks
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			expect(pageCalls()).toEqual([])
			await waitFor(() => wing.values.get('/$ctl/user/U1/1/bu/name') === 'Two')

			// DCA mode: its first page, 10
			wing.consoleSet('/$ctl/cfg/cscmode', 'DCA')
			await waitFor(() => pageCalls().length === 8)
			expect(new Set(pageCalls())).toEqual(new Set(['page+']))
			await surface.draw(signal, { controlId: 'b1', pageNumber: 10, text: 'DCA', pressed: false })

			// Back to User mode: page 2, where it was left
			fake.calls.length = 0
			wing.consoleSet('/$ctl/cfg/cscmode', 'USER')
			await waitFor(() => pageCalls().length === 8)
			expect(new Set(pageCalls())).toEqual(new Set(['page-']))

			// A new last page applies without a reconnect: page 2 is past it, so the surface goes to the first page
			fake.calls.length = 0
			expect(console_.updateConfig(parseConnectionConfig({ ...raw, compactUserLastPage: 1 }))).toBe(true)
			expect(pageCalls()).toEqual(['page-'])
		} finally {
			await surface.close()
			await console_.stop()
			wing.stop()
		}
	})
})

describe('WingSurface surface settings', () => {
	it('offers only the colours option', () => {
		expect(SURFACE_CONFIG_FIELDS.map((f) => f.id)).toEqual(['writeColors'])
	})
})

describe('WingSurface on a fake WING Compact with page buttons', () => {
	async function setup(raw: Record<string, unknown>, holdTimer?: SetTimer) {
		const wing = new FakeWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		await wing.start()
		const config = parseConnectionConfig({
			model: 'compact',
			address: '127.0.0.1',
			oscPort: wing.port,
			...BEFORE_DEFAULTS,
			...raw,
		})
		const console_ = new WingConsole(config, (_config, client) => new OscSubscriptionSource(client))
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const fake = fakeContext()
		const grid = createGrid('compact', { grid: config.compactGrid, pageButtons: config.compactPageButtons })
		const surface = new WingSurface('wing-test', 'WING Compact', console_, grid, fake.context, holdTimer)
		await waitFor(() => ready)
		await surface.init()
		const cleanup = async () => {
			await surface.close()
			await console_.stop()
			wing.stop()
		}
		return { wing, console_, surface, calls: fake.calls, cleanup }
	}
	const signal = new AbortController().signal
	const name = (wing: FakeWing, path: string) => wing.values.get(`/$ctl/user/${path}/bu/name`)

	it('writes button text as WING labels even when a stored setting turned labels off', async () => {
		const { wing, surface, cleanup } = await setup({ compactPageButtons: 'none' })
		try {
			await surface.updateConfig({ writeNames: false, writeColors: false })
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', color: '#ff0000', pressed: false })
			await waitFor(() => name(wing, 'U1/1') === 'One')
			expect(wing.setsTo('/$ctl/user/U1/1/col')).toEqual([])
		} finally {
			await cleanup()
		}
	})

	it('flips pages with the bottom buttons, wrapping within the mode, and shows the page each goes to on its label', async () => {
		const { wing, console_, surface, calls, cleanup } = await setup({
			compactPageButtons: 'bottom',
			compactUserFirstPage: 1,
			compactUserLastPage: 3,
			compactDca: true,
			compactDcaFirstPage: 10,
			compactDcaLastPage: 0,
			compactMain: true,
		})
		const pageCalls = () => calls.filter((c) => c.startsWith('page'))
		try {
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 2 >')
			expect(name(wing, 'U4/3')).toBe('< PAGE 3')
			expect(Number(wing.values.get('/$ctl/user/U4/4/led'))).toBe(0)
			expect(Number(wing.values.get('/$ctl/user/U4/3/led'))).toBe(0)
			expect(wing.values.get('/$ctl/user/U4/4/col')).toBe('18')

			// Next: a page step, not a Companion press
			wing.press('/$ctl/user/U4/4/bu')
			await waitFor(() => pageCalls().length === 1)
			wing.release('/$ctl/user/U4/4/bu')
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 3 >')
			expect(name(wing, 'U4/3')).toBe('< PAGE 1')
			expect(pageCalls()).toEqual(['page+'])

			// Previous twice: page 1, then wraps to page 3
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 2 >')
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 1 >')
			expect(name(wing, 'U4/3')).toBe('< PAGE 2')
			expect(pageCalls()).toEqual(['page+', 'page-', 'page+', 'page+'])
			expect(calls.filter((c) => !c.startsWith('page'))).toEqual([])

			// A page change made in Companion updates the label too
			await new Promise((r) => setTimeout(r, 1600)) // let the step settle
			await surface.draw(signal, { controlId: 'b1', pageNumber: 3, text: 'Three', pressed: false })
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 3 >')

			// DCA mode has no limit: on its first page the previous button goes nowhere, so it has no label and no light
			wing.consoleSet('/$ctl/cfg/cscmode', 'DCA')
			await waitFor(() => name(wing, 'D4/4') === 'PAGE 2 >')
			expect(name(wing, 'D4/3')).toBe('')
			await waitFor(() => Number(wing.values.get('/$ctl/user/D4/3/led')) === 0)
			expect(Number(wing.values.get('/$ctl/user/D4/4/led'))).toBe(0)

			// Main/Matrix has only the top two rows: no bottom page buttons, so its 4 buttons stay Companion's
			wing.consoleSet('/$ctl/cfg/cscmode', 'MAIN')
			await waitFor(() => console_.activeView === 2)
			await new Promise((r) => setTimeout(r, 100))
			expect(
				wing.received.some((m) => m.address.startsWith('/$ctl/user/MM/') && String(m.args[0]?.value).includes('PAGE')),
			).toBe(false)
		} finally {
			await cleanup()
		}
	})

	it('stops at the first and last page with Wrap around unticked: no label, no light, a press does nothing', async () => {
		const raw = {
			model: 'compact',
			address: '127.0.0.1',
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
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 2 >')
			expect(name(wing, 'U4/3')).toBe('')
			await waitFor(() => led('U4/3') === 0)
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await new Promise((r) => setTimeout(r, 100))
			expect(pageCalls()).toEqual([])
			expect(calls).toEqual([])

			// On the last page: next goes nowhere
			wing.press('/$ctl/user/U4/4/bu')
			wing.release('/$ctl/user/U4/4/bu')
			await waitFor(() => pageCalls().length === 1)
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			await waitFor(() => name(wing, 'U4/3') === '< PAGE 1')
			expect(name(wing, 'U4/4')).toBe('')
			await waitFor(() => led('U4/4') === 0)
			expect(led('U4/3')).toBe(0)
			wing.press('/$ctl/user/U4/4/bu')
			wing.release('/$ctl/user/U4/4/bu')
			await new Promise((r) => setTimeout(r, 100))
			expect(pageCalls()).toEqual(['page+'])

			// A page change made in Companion past the last page is pulled back, not wrapped to the first
			await new Promise((r) => setTimeout(r, 1600)) // let the step settle
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			await surface.draw(signal, { controlId: 'b1', pageNumber: 3, text: 'Three', pressed: false })
			expect(pageCalls()).toEqual(['page+', 'page-'])

			// Ticking Wrap around applies without a reconnect: next goes round to page 1 again
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			expect(
				console_.updateConfig(
					parseConnectionConfig({ ...BEFORE_DEFAULTS, ...raw, oscPort: wing.port, compactWrap: true }),
				),
			).toBe(true)
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 1 >')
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
			await new Promise((r) => setTimeout(r, 100))
			const modesSet = wing.received.filter((m) => m.address.endsWith('/mode') && m.args.length > 0)
			expect([...new Set(modesSet.map((m) => m.address))].sort()).toEqual([
				'/$ctl/user/U4/3/bu/mode',
				'/$ctl/user/U4/4/bu/mode',
			])

			// Page 1: b1 (U1/1) used, b9 (U1/2) empty. The previous page button goes nowhere (no label, black), but is taken over
			await draw(1, 'b1', 'One')
			await draw(1, 'b9', '')
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 2 >')
			await waitFor(() => mode('U1/1') === 'MIDICCP' && mode('U4/3') === 'MIDICCP')
			expect(name(wing, 'U1/1')).toBe('One')
			expect(mode('U4/4')).toBe('MIDICCP')
			expect(name(wing, 'U4/3')).toBe('')
			expect(mode('U1/2')).toBe('MUTE')
			expect(name(wing, 'U1/2')).toBe('Orig 2')
			expect(wing.received.some((m) => m.address.startsWith('/$ctl/user/U1/2/') && m.args.length > 0)).toBe(false)

			// A press of an empty button is not Companion's; a used one is
			wing.press('/$ctl/user/U1/2/bu')
			wing.press('/$ctl/user/U1/1/bu')
			await waitFor(() => calls.includes('down b1'))
			expect(calls.some((c) => c.includes('b9'))).toBe(false)
			wing.release('/$ctl/user/U1/1/bu')
			wing.release('/$ctl/user/U1/2/bu')

			// Adding a button takes it over at once; emptying one gives it back at once
			await draw(1, 'b9', '', '#ff0000')
			await waitFor(() => mode('U1/2') === 'MIDICCP')
			await draw(1, 'b1', '  ')
			await waitFor(() => mode('U1/1') === 'MUTE' && name(wing, 'U1/1') === 'Orig 1')

			// Page 2: b1 (U1/1) used, b9 (U1/2) empty. Flipping gives b9 back and takes b1 over; the page buttons stay taken
			wing.press('/$ctl/user/U4/4/bu')
			wing.release('/$ctl/user/U4/4/bu')
			await waitFor(() => calls.includes('page+'))
			await draw(2, 'b1', 'Two')
			await draw(2, 'b9', '')
			await waitFor(() => mode('U1/1') === 'MIDICCP' && name(wing, 'U1/1') === 'Two')
			await waitFor(() => mode('U1/2') === 'MUTE' && name(wing, 'U1/2') === 'Orig 2')
			await waitFor(() => name(wing, 'U4/3') === '< PAGE 1')
			expect(name(wing, 'U4/4')).toBe('')
			expect(mode('U4/3')).toBe('MIDICCP')
			expect(mode('U4/4')).toBe('MIDICCP')
		} finally {
			await cleanup()
		}
	})

	it('applies Take over only used buttons without a reconnect, both ways', async () => {
		const raw = { compactPageButtons: 'bottom', compactDca: true }
		const { wing, console_, surface, cleanup } = await setup(raw)
		const mode = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/mode`)
		const config = (compactOnlyUsed: boolean) =>
			parseConnectionConfig({
				model: 'compact',
				address: '127.0.0.1',
				oscPort: wing.port,
				...BEFORE_DEFAULTS,
				...raw,
				compactOnlyUsed,
			})
		try {
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await surface.draw(signal, { controlId: 'b9', pageNumber: 1, text: '', color: '#000000', pressed: false })
			await waitFor(() => name(wing, 'U1/1') === 'One' && name(wing, 'U1/2') === '')
			expect(mode('D1/1')).toBe('MIDICCP')

			// Ticked: the empty buttons, and those of the mode not shown, get their own function back
			expect(console_.updateConfig(config(true))).toBe(true)
			await waitFor(() => mode('U1/2') === 'MUTE' && name(wing, 'U1/2') === 'Orig 2')
			await waitFor(() => mode('D1/1') === 'MUTE' && mode('U2/1') === 'MUTE')
			expect(mode('U1/1')).toBe('MIDICCP')
			expect(name(wing, 'U1/1')).toBe('One')
			expect(mode('U4/3')).toBe('MIDICCP')
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')

			// Unticked: every button of the used modes is Companion's again
			expect(console_.updateConfig(config(false))).toBe(true)
			await waitFor(() => mode('U1/2') === 'MIDICCP' && mode('D1/1') === 'MIDICCP' && mode('U2/1') === 'MIDICCP')
			await waitFor(() => name(wing, 'U1/2') === '')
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
			await waitFor(() => mode('U4/4') === 'MIDICCP')
			await new Promise((r) => setTimeout(r, 100))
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
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 2 >')
			expect(led('U4/4')).toBe(0)

			wing.press('/$ctl/user/U4/4/bu')
			await waitFor(() => led('U4/4') === 1)
			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two', pressed: false })
			await waitFor(() => name(wing, 'U4/3') === '< PAGE 1')
			wing.release('/$ctl/user/U4/4/bu')
			await waitFor(() => led('U4/4') === 0)

			await surface.draw(signal, { controlId: 'b1', pageNumber: 2, text: 'Two again', pressed: false })
			await console_.verifyNow()
			await new Promise((r) => setTimeout(r, 100))
			expect(led('U4/4')).toBe(0)
			expect(led('U4/3')).toBe(0)

			const before = ledSets('U4/4')
			wing.press('/$ctl/user/U4/4/bu')
			await new Promise((r) => setTimeout(r, 100))
			expect(led('U4/4')).toBe(0)
			expect(ledSets('U4/4')).toBe(before)
			wing.release('/$ctl/user/U4/4/bu')
		} finally {
			await cleanup()
		}
	})

	it('turns off the LED of a held page button released after the mode changed', async () => {
		const { wing, console_, surface, cleanup } = await setup({ compactPageButtons: 'bottom', compactDca: true })
		const led = (path: string) => Number(wing.values.get(`/$ctl/user/${path}/led`))
		try {
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 2 >')

			wing.press('/$ctl/user/U4/4/bu')
			await waitFor(() => led('U4/4') === 1)
			wing.consoleSet('/$ctl/cfg/cscmode', 'DCA')
			await waitFor(() => console_.activeView === 1)
			wing.release('/$ctl/user/U4/4/bu')
			await waitFor(() => led('U4/4') === 0)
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
			await waitFor(() => name(wing, 'U4/3') === '< PAGE 3')

			// Back from the WING page wraps to page 3, which Companion has not drawn yet
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await waitFor(() => name(wing, 'U4/4') === 'WING >')
			await new Promise((r) => setTimeout(r, 100))
			await surface.draw(signal, { controlId: 'b1', pageNumber: 3, text: '', color: '#000000', pressed: false })
			await surface.draw(signal, { controlId: 'b9', pageNumber: 3, text: 'Three', pressed: false })
			await waitFor(() => mode('U1/2') === 'MIDICCP' && name(wing, 'U1/2') === 'Three')
			await new Promise((r) => setTimeout(r, 100))
			expect(modeSets('U1/1')).toEqual([])
			expect(mode('U1/1')).toBe('MUTE')
		} finally {
			await cleanup()
		}
	})

	it('with Take over only used buttons, takes over the page buttons of the modes not shown too', async () => {
		const { wing, cleanup } = await setup({ compactPageButtons: 'bottom', compactDca: true, compactOnlyUsed: true })
		const mode = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/mode`)
		try {
			await waitFor(() => mode('D4/3') === 'MIDICCP' && mode('D4/4') === 'MIDICCP')
			expect(mode('D1/1')).toBe('MUTE')
		} finally {
			await cleanup()
		}
	})

	it('jumps when a page button is held for 0.6 s, from the page the press started on, instead of stepping', async () => {
		const raw = {
			model: 'compact',
			address: '127.0.0.1',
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
			expect(
				console_.updateConfig(parseConnectionConfig({ ...BEFORE_DEFAULTS, ...raw, oscPort: wing.port, ...extra })),
			).toBe(true)
		try {
			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 2 >')

			// A short press steps at once, and nothing more happens after it
			wing.press('/$ctl/user/U4/4/bu')
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 3 >')
			wing.release('/$ctl/user/U4/4/bu')
			await waitFor(() => led('U4/4') === 0)
			expect(holds.size).toBe(0)
			expect(pageCalls()).toEqual(['page+'])

			// Held: the step comes at once, then the jump to the last page at 0.6 s, before the release
			wing.press('/$ctl/user/U4/4/bu')
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 4 >')
			expect(led('U4/4')).toBe(1)
			fireHolds()
			await waitFor(() => name(wing, 'U4/3') === '< PAGE 7')
			expect(name(wing, 'U4/4')).toBe('PAGE 1 >')
			expect(pageCalls()).toEqual(['page+', 'page+', 'page+', 'page+', 'page+', 'page+', 'page+'])
			expect(led('U4/4')).toBe(1)
			wing.release('/$ctl/user/U4/4/bu')
			await waitFor(() => led('U4/4') === 0)

			// Jump by N, applied without a reconnect: back 3 from page 8 is page 5, not 7 - 3
			configure({ compactHold: 'jump', compactHoldPages: 3 })
			wing.press('/$ctl/user/U4/3/bu')
			await waitFor(() => name(wing, 'U4/3') === '< PAGE 6')
			fireHolds()
			await waitFor(() => name(wing, 'U4/3') === '< PAGE 4')
			wing.release('/$ctl/user/U4/3/bu')

			// Nothing: a hold is a step
			configure({ compactHold: 'none' })
			wing.press('/$ctl/user/U4/3/bu')
			await waitFor(() => name(wing, 'U4/3') === '< PAGE 3')
			fireHolds()
			wing.release('/$ctl/user/U4/3/bu')
			await new Promise((r) => setTimeout(r, 100))
			expect(name(wing, 'U4/3')).toBe('< PAGE 3')

			// Without wrapping, back from the first page goes nowhere, and a hold there does not jump to the last
			configure({ compactWrap: false })
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await waitFor(() => name(wing, 'U4/3') === '')
			configure({ compactWrap: false, compactHold: 'ends' })
			const before = pageCalls().length
			wing.press('/$ctl/user/U4/3/bu')
			fireHolds()
			wing.release('/$ctl/user/U4/3/bu')
			await new Promise((r) => setTimeout(r, 100))
			expect(pageCalls()).toHaveLength(before)
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')
		} finally {
			await cleanup()
		}
	})

	it("starts on the WING page with Start on the WING's own buttons: only the page buttons are Companion's there", async () => {
		const { wing, surface, calls, cleanup } = await setup({
			compactPageButtons: 'bottom',
			compactUserFirstPage: 1,
			compactUserLastPage: 3,
			compactDca: true,
			compactDcaFirstPage: 10,
			compactDcaLastPage: 0,
			compactWingPage: true,
		})
		const mode = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/mode`)
		const pageCalls = () => calls.filter((c) => c.startsWith('page'))
		const tap = (path: string) => {
			wing.press(`/$ctl/user/${path}/bu`)
			wing.release(`/$ctl/user/${path}/bu`)
		}
		try {
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 1 >')
			expect(name(wing, 'U4/3')).toBe('< PAGE 3')
			expect(mode('U4/4')).toBe('MIDICCP')
			expect(mode('U4/3')).toBe('MIDICCP')

			await surface.draw(signal, { controlId: 'b1', pageNumber: 1, text: 'One', pressed: false })
			await new Promise((r) => setTimeout(r, 100))
			expect(mode('U1/1')).toBe('MUTE')
			expect(name(wing, 'U1/1')).toBe('Orig 1')
			expect(mode('U1/2')).toBe('MUTE')
			tap('U1/1')
			await new Promise((r) => setTimeout(r, 100))
			expect(calls).toEqual([])

			tap('U4/4')
			await waitFor(() => mode('U1/1') === 'MIDICCP' && name(wing, 'U1/1') === 'One')
			await waitFor(() => mode('U1/2') === 'MIDICCP')
			expect(name(wing, 'U4/3')).toBe('< WING')
			expect(name(wing, 'U4/4')).toBe('PAGE 2 >')
			expect(pageCalls()).toEqual([])
			tap('U1/1')
			await waitFor(() => calls.includes('down b1'))

			tap('U4/3')
			await waitFor(() => mode('U1/1') === 'MUTE' && name(wing, 'U1/1') === 'Orig 1')
			await waitFor(() => mode('U1/2') === 'MUTE')
			expect(mode('U4/3')).toBe('MIDICCP')
			expect(name(wing, 'U4/4')).toBe('PAGE 1 >')
			expect(pageCalls()).toEqual([])

			tap('U4/3')
			await waitFor(() => pageCalls().length === 2)
			expect(pageCalls()).toEqual(['page+', 'page+'])
			await surface.draw(signal, { controlId: 'b1', pageNumber: 3, text: 'Three', pressed: false })
			await waitFor(() => mode('U1/1') === 'MIDICCP')
			expect(name(wing, 'U4/4')).toBe('WING >')

			wing.consoleSet('/$ctl/cfg/cscmode', 'DCA')
			await waitFor(() => name(wing, 'D4/4') === 'PAGE 1 >')
			expect(name(wing, 'D4/3')).toBe('')
			expect(mode('D1/1')).toBe('MUTE')

			await surface.draw(signal, { controlId: 'b1', pageNumber: 10, text: 'DCA', pressed: false })
			await new Promise((r) => setTimeout(r, 1600)) // a step still settling hides Companion's own page change
			await surface.draw(signal, { controlId: 'b1', pageNumber: 11, text: 'DCA 2', pressed: false })
			await waitFor(() => mode('D1/1') === 'MIDICCP' && name(wing, 'D1/1') === 'DCA 2')
			expect(name(wing, 'D4/3')).toBe('< PAGE 1')

			wing.consoleSet('/$ctl/cfg/cscmode', 'USER')
			await waitFor(() => name(wing, 'U4/4') === 'WING >')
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
			await waitFor(() => name(wing, 'U4/4') === 'PAGE 1 >')
			await new Promise((r) => setTimeout(r, 100))
			expect(mode('U1/1')).toBe('MUTE')

			wing.press('/$ctl/user/U4/4/bu')
			wing.release('/$ctl/user/U4/4/bu')
			await waitFor(() => mode('U1/1') === 'MIDICCP' && name(wing, 'U1/1') === 'One')
			await new Promise((r) => setTimeout(r, 100))
			expect(mode('U1/2')).toBe('MUTE')

			const config = (compactWingPage: boolean) =>
				parseConnectionConfig({
					model: 'compact',
					address: '127.0.0.1',
					oscPort: wing.port,
					...BEFORE_DEFAULTS,
					...raw,
					compactWingPage,
				})
			wing.press('/$ctl/user/U4/3/bu')
			wing.release('/$ctl/user/U4/3/bu')
			await waitFor(() => mode('U1/1') === 'MUTE')
			expect(console_.updateConfig(config(false))).toBe(true)
			await waitFor(() => mode('U1/1') === 'MIDICCP' && name(wing, 'U1/1') === 'One')
			await waitFor(() => name(wing, 'U4/3') === '')
			expect(console_.updateConfig(config(true))).toBe(true)
			await waitFor(() => name(wing, 'U4/3') === '< WING')
			expect(mode('U1/1')).toBe('MIDICCP')
		} finally {
			await cleanup()
		}
	})

	it('uses the top buttons (U1/1, U1/2) with Top, and passes every button to Companion with None', async () => {
		const top = await setup({ compactPageButtons: 'top', compactUserFirstPage: 4, compactUserLastPage: 0 })
		try {
			await top.surface.draw(signal, { controlId: 'b2', pageNumber: 4, text: 'x', pressed: false })
			await waitFor(() => name(top.wing, 'U1/2') === 'PAGE 2 >')
			expect(name(top.wing, 'U1/1')).toBe('')
			top.wing.press('/$ctl/user/U1/2/bu')
			await waitFor(() => top.calls.includes('page+'))
			top.wing.press('/$ctl/user/U4/4/bu')
			await waitFor(() => top.calls.includes('down b16'))
		} finally {
			await top.cleanup()
		}

		const none = await setup({ compactPageButtons: 'none' })
		try {
			await none.surface.draw(signal, { controlId: 'b16', pageNumber: 1, text: 'Go', pressed: false })
			await waitFor(() => name(none.wing, 'U4/4') === 'Go')
			none.wing.press('/$ctl/user/U4/4/bu')
			await waitFor(() => none.calls.includes('down b16'))
			expect(none.calls.filter((c) => c.startsWith('page'))).toEqual([])
		} finally {
			await none.cleanup()
		}
	})
})

describe('WingSurface on a fake WING Compact, with a host that pages like Companion', () => {
	it('flips one page per press of a page button, however quickly they come', async () => {
		const wing = new FakeWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		await wing.start()
		const config = parseConnectionConfig({
			model: 'compact',
			address: '127.0.0.1',
			oscPort: wing.port,
			compactUser: true,
			compactUserFirstPage: 3,
			compactWingPage: false,
			compactUserLastPage: 0,
			compactPageButtons: 'bottom',
		})
		const console_ = new WingConsole(config, (_config, client) => new OscSubscriptionSource(client))
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const pages: Record<number, PageContent> = {}
		for (let page = 1; page <= 30; page++) pages[page] = { b1: { text: `P${page}` }, b2: { text: '' } }
		const companion = new FakeCompanion(1, pages)
		const grid = createGrid('compact', { grid: config.compactGrid, pageButtons: config.compactPageButtons })
		const surface = new WingSurface('wing-test', 'WING Compact', console_, grid, companion.context)
		companion.surface = surface
		const tap = async (button: string, held: number) => {
			wing.press(`/$ctl/user/${button}/bu`)
			await new Promise((r) => setTimeout(r, held))
			wing.release(`/$ctl/user/${button}/bu`)
		}
		try {
			await waitFor(() => ready)
			await surface.init()
			await companion.drawPage()
			await waitFor(() => companion.page === 3)

			// Forward and back, with gaps shorter and longer than the time a step takes to settle
			const gaps = [0, 30, 300, 0, 1600, 10, 200, 0]
			let expected = 3
			for (const [i, gap] of gaps.entries()) {
				const forward = i % 4 !== 3
				await tap(forward ? 'U4/4' : 'U4/3', i % 3 === 0 ? 0 : 60)
				expected += forward ? 1 : -1
				await new Promise((r) => setTimeout(r, gap))
			}
			await waitFor(() => companion.page === expected)
			await new Promise((r) => setTimeout(r, 200))
			expect(companion.page).toBe(expected)
		} finally {
			await surface.close()
			await console_.stop()
			wing.stop()
		}
	}, 10000)
})

describe('WingSurface on a fake WING Compact, User mode with sets 21-23 and Encore 31-33 and home page 10', () => {
	let wing: FakeWing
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
		address: '127.0.0.1',
		compactUser: true,
		compactDca: true,
		compactDcaFirstPage: 50,
		compactDcaLastPage: 0,
		compactPageButtons: 'bottom',
		compactWrap: false,
		compactWingPage: true,
		sets: '21-23, Encore 31-33',
		homePage: '10',
	}
	const name = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/name`)
	const labels = () => [name('U4/3'), name('U4/4')]
	const settle = async () => new Promise((r) => setTimeout(r, 1600))
	const tap = (path: string) => {
		wing.press(`/$ctl/user/${path}/bu`)
		wing.release(`/$ctl/user/${path}/bu`)
	}

	async function start(extra: Record<string, unknown> = {}): Promise<void> {
		wing = new FakeWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		await wing.start()
		console_ = new WingConsole(
			parseConnectionConfig({ ...raw, ...extra, oscPort: wing.port }),
			(_config, client) => new OscSubscriptionSource(client),
		)
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const pages: Record<number, PageContent> = {}
		for (const page of [1, 2, 3, 5, 10, 21, 22, 23, 31, 32, 33, 50]) pages[page] = { b1: { text: `P${page}` } }
		companion = new FakeCompanion(5, pages)
		const grid = createGrid('compact', { grid: '2x8', pageButtons: 'bottom' })
		surface = new WingSurface('wing-test', 'WING Compact', console_, grid, companion.context, holdTimer)
		companion.surface = surface
		await waitFor(() => ready)
		await surface.init()
		await companion.drawPage()
	}

	async function companionGoesTo(page: number): Promise<void> {
		companion.page = page
		await companion.drawPage()
	}

	afterEach(async () => {
		holds.clear()
		await surface.close()
		await console_.stop()
		wing.stop()
	})

	const holdBack = async () => {
		wing.press('/$ctl/user/U4/3/bu')
		await waitFor(() => holds.size > 0)
		fireHolds()
		wing.release('/$ctl/user/U4/3/bu')
	}

	async function reopenAfterDrop(): Promise<void> {
		await surface.close()
		Object.defineProperty(console_, 'reconnected', { get: () => true, configurable: true })
		const grid = createGrid('compact', { grid: '2x8', pageButtons: 'bottom' })
		surface = new WingSurface('wing-test', 'WING Compact', console_, grid, companion.context, holdTimer)
		companion.surface = surface
		await surface.init()
		await companion.drawPage()
		await new Promise((r) => setTimeout(r, 2000))
	}

	it('stays on the set page it was on after a network drop', async () => {
		await start()
		await waitFor(() => companion.page === 10 && labels().join() === ',SET 1 >')
		await settle()
		await companionGoesTo(32)
		await waitFor(() => labels().join() === '< PAGE 1,PAGE 3 >')
		await settle()
		await reopenAfterDrop()
		expect(companion.page).toBe(32)
		expect(labels().join()).toBe('< PAGE 1,PAGE 3 >')
	}, 15000)

	it('stays at home after a network drop', async () => {
		await start()
		await waitFor(() => companion.page === 10 && labels().join() === ',SET 1 >')
		await settle()
		await reopenAfterDrop()
		expect(companion.page).toBe(10)
		expect(labels().join()).toBe(',SET 1 >')
	}, 15000)

	it('starts at home, pages into the set and home by holding back, and back from home to the page left', async () => {
		await start()
		await waitFor(() => companion.page === 10 && name('U1/1') === 'P10')
		await waitFor(() => labels().join() === ',SET 1 >')

		// Forward from home: the set's WING page, then its pages, counted within the set
		tap('U4/4')
		await waitFor(() => labels().join() === 'HOLD HOME,PAGE 1 >')
		await waitFor(() => companion.page === 21)
		tap('U4/4')
		await waitFor(() => labels().join() === '< WING,PAGE 2 >')
		tap('U4/4')
		await waitFor(() => companion.page === 22 && labels().join() === '< PAGE 1,PAGE 3 >')
		await settle()

		// Companion goes home: it stays, and forward goes back to the page left
		await companionGoesTo(10)
		await waitFor(() => labels().join() === ',SET 1 >')
		await settle()
		expect(companion.page).toBe(10)
		tap('U4/4')
		await waitFor(() => companion.page === 22 && labels().join() === '< PAGE 1,PAGE 3 >')
		await settle()

		// Companion goes into the second set: it lands on that page
		await companionGoesTo(32)
		await waitFor(() => labels().join() === '< PAGE 1,PAGE 3 >' && name('U1/1') === 'P32')
		await settle()
		expect(companion.page).toBe(32)

		// Back through the set's first page to its WING page; a short back there stays, without Wrap around
		tap('U4/3')
		await waitFor(() => companion.page === 31)
		tap('U4/3')
		await waitFor(() => labels().join() === 'HOLD HOME,PAGE 1 >')
		await settle()
		tap('U4/3')
		await new Promise((r) => setTimeout(r, 100))
		expect(labels().join()).toBe('HOLD HOME,PAGE 1 >')
		expect(holds.size).toBe(0)
		await holdBack()
		await waitFor(() => companion.page === 10 && labels().join() === ',Encore >')
		// On home, back goes nowhere
		await settle()
		tap('U4/3')
		await new Promise((r) => setTimeout(r, 100))
		expect(companion.page).toBe(10)
		expect(Number(wing.values.get('/$ctl/user/U4/3/led'))).toBe(0)

		// A page outside every set is pulled back
		await companionGoesTo(5)
		await waitFor(() => companion.page === 31)

		// DCA keeps its own pages in every set
		wing.consoleSet('/$ctl/cfg/cscmode', 'DCA')
		await waitFor(() => name('D4/4') === 'PAGE 1 >')
		expect(name('D4/3')).toBe('')
		await waitFor(() => companion.page === 50)
	}, 15000)

	it('holds back to the WING page, then home, and forward from home to the last page of the set', async () => {
		await start({ compactHold: 'ends' })
		await waitFor(() => companion.page === 10 && labels().join() === ',SET 1 >')
		wing.press('/$ctl/user/U4/4/bu')
		await waitFor(() => labels().join() === 'HOLD HOME,PAGE 1 >')
		fireHolds()
		wing.release('/$ctl/user/U4/4/bu')
		await waitFor(() => companion.page === 23 && labels().join() === '< PAGE 2,')
		await settle()
		await holdBack()
		await waitFor(() => companion.page === 21 && labels().join() === 'HOLD HOME,PAGE 1 >')
		await settle()
		await holdBack()
		await waitFor(() => companion.page === 10 && labels().join() === ',SET 1 >')
	}, 10000)

	it('with Wrap around, a short back on the WING page goes to the last page, not home', async () => {
		await start({ compactWrap: true })
		await waitFor(() => companion.page === 10 && labels().join() === ',SET 1 >')
		tap('U4/4')
		await waitFor(() => labels().join() === 'HOLD HOME,PAGE 1 >')
		await settle()
		tap('U4/3')
		await waitFor(() => companion.page === 23 && labels().join() === '< PAGE 2,WING >')
	}, 10000)

	it('with Wrap around and no WING page, forward from home goes back to the first page the hold home started on', async () => {
		await start({ compactWrap: true, compactWingPage: false })
		await waitFor(() => companion.page === 10 && labels().join() === ',SET 1 >')
		tap('U4/4')
		await waitFor(() => companion.page === 21)
		await settle()
		await holdBack()
		await waitFor(() => companion.page === 10 && labels().join() === ',SET 1 >')
		await settle()
		tap('U4/4')
		await new Promise((r) => setTimeout(r, 300))
		await settle()
		expect(companion.page).toBe(21)
	}, 15000)

	it('with Wrap around, forward from home goes back to the WING page the hold home started on', async () => {
		await start({ compactWrap: true })
		await waitFor(() => companion.page === 10 && labels().join() === ',SET 1 >')
		tap('U4/4')
		await waitFor(() => companion.page === 21 && labels().join() === 'HOLD HOME,PAGE 1 >')
		await settle()
		await holdBack()
		await waitFor(() => companion.page === 10 && labels().join() === ',SET 1 >')
		await settle()
		tap('U4/4')
		await new Promise((r) => setTimeout(r, 300))
		await settle()
		expect(labels().join()).toBe('HOLD HOME,PAGE 1 >')
	}, 15000)

	async function onPage22(): Promise<void> {
		await start()
		await waitFor(() => companion.page === 10 && labels().join() === ',SET 1 >')
		await settle()
		tap('U4/4')
		tap('U4/4')
		await waitFor(() => companion.page === 21)
		await settle()
		tap('U4/4')
		await waitFor(() => companion.page === 22)
	}

	it('a Companion jump to home right after a page-button press is shown on the WING', async () => {
		await onPage22()
		await new Promise((r) => setTimeout(r, 100))
		await companionGoesTo(10)
		await settle()
		await new Promise((r) => setTimeout(r, 500))
		expect(labels().join()).toBe(',SET 1 >')
		expect(name('U1/1')).toBe('P10')
	}, 15000)

	it('a Companion jump into another set right after a page-button press is followed, not undone', async () => {
		await onPage22()
		await new Promise((r) => setTimeout(r, 100))
		await companionGoesTo(32)
		await settle()
		await companion.drawPage()
		await new Promise((r) => setTimeout(r, 500))
		expect(companion.page).toBe(32)
		expect(name('U1/1')).toBe('P32')
	}, 15000)

	it('a forward hold never goes home, even when the sets were changed during the hold', async () => {
		await start({ compactHold: 'jump', compactHoldPages: 5 })
		await waitFor(() => companion.page === 10 && labels().join() === ',SET 1 >')
		tap('U4/4')
		tap('U4/4')
		tap('U4/4')
		await waitFor(() => companion.page === 22)
		await settle()
		wing.press('/$ctl/user/U4/4/bu')
		await waitFor(() => companion.page === 23)
		const sets = parseConnectionConfig({
			...raw,
			compactHold: 'jump',
			compactHoldPages: 5,
			sets: '41-45',
			oscPort: wing.port,
		})
		expect(console_.updateConfig(sets)).toBe(true)
		await new Promise((r) => setTimeout(r, 100))
		fireHolds()
		wing.release('/$ctl/user/U4/4/bu')
		await settle()
		expect(companion.page).toBe(45)
		expect(labels().join()).not.toBe(',SET 1 >')
	}, 15000)

	it('without sets, goes home from User mode and back to it', async () => {
		await start({ sets: '', compactUserFirstPage: 1, compactUserLastPage: 3, compactWingPage: false })
		await waitFor(() => companion.page === 10 && labels().join() === ',USER >')
		tap('U4/4')
		await waitFor(() => companion.page === 1 && labels().join() === 'HOLD HOME,PAGE 2 >')
		await settle()
		tap('U4/3')
		await new Promise((r) => setTimeout(r, 100))
		expect(companion.page).toBe(1)
		await holdBack()
		await waitFor(() => companion.page === 10 && labels().join() === ',USER >')
	}, 10000)
})

describe('WingSurface on a fake WING Compact, User mode with sets Opener 21-23 and 31-33 and no home page: the set menu', () => {
	let wing: FakeWing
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
		address: '127.0.0.1',
		compactUser: true,
		compactPageButtons: 'bottom',
		compactWrap: false,
		compactWingPage: true,
		sets: 'Opener 21-23, 31-33',
	}
	const value = (path: string) => wing.values.get(`/$ctl/user/${path}`)
	const name = (path: string) => value(`${path}/bu/name`)
	const labels = () => [name('U4/3'), name('U4/4')]
	const settle = async () => new Promise((r) => setTimeout(r, 1600))
	const tap = (path: string) => {
		wing.press(`/$ctl/user/${path}/bu`)
		wing.release(`/$ctl/user/${path}/bu`)
	}
	const holdBack = async () => {
		wing.press('/$ctl/user/U4/3/bu')
		await waitFor(() => holds.size > 0)
		fireHolds()
		wing.release('/$ctl/user/U4/3/bu')
	}

	async function start(extra: Record<string, unknown> = {}, surfaceConfig: Record<string, unknown> = {}) {
		wing = new FakeWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		await wing.start()
		console_ = new WingConsole(
			parseConnectionConfig({ ...raw, ...extra, oscPort: wing.port }),
			(_config, client) => new OscSubscriptionSource(client),
		)
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const pages: Record<number, PageContent> = {}
		for (const page of [1, 5, 21, 22, 23, 31, 32, 33, 50]) pages[page] = { b1: { text: `P${page}` } }
		companion = new FakeCompanion(5, pages)
		const grid = createGrid('compact', { grid: '2x8', pageButtons: 'bottom' })
		surface = new WingSurface('wing-test', 'WING Compact', console_, grid, companion.context, holdTimer)
		await surface.updateConfig(surfaceConfig)
		companion.surface = surface
		await waitFor(() => ready)
		await surface.init()
		await companion.drawPage()
	}

	async function companionGoesTo(page: number): Promise<void> {
		companion.page = page
		await companion.drawPage()
	}

	afterEach(async () => {
		holds.clear()
		await surface.close()
		await console_.stop()
		wing.stop()
	})

	it('holding back on the WING page shows the menu: one grey button per set, the current one lit, the rest left alone', async () => {
		await start()
		await waitFor(() => companion.page === 21 && labels().join() === 'HOLD HOME,PAGE 1 >')
		await settle()
		await holdBack()
		await waitFor(() => name('U1/1') === 'Opener' && name('U1/2') === 'SET 2')
		expect(labels().join()).toBe(',Opener >')
		expect(value('U1/1/col')).toBe(value('U4/4/col'))
		expect(value('U1/2/col')).toBe(value('U4/4/col'))
		expect(value('U1/1/led')).toBe('1')
		expect(value('U1/2/led')).toBe('0')
		expect(value('U1/3/bu/mode')).toBe('MUTE')
		expect(name('U1/3')).toBe('Orig 3')
		expect(companion.page).toBe(21)
	}, 10000)

	async function onMenu(extra: Record<string, unknown> = {}, surfaceConfig: Record<string, unknown> = {}) {
		await start(extra, surfaceConfig)
		await waitFor(() => companion.page === 21 && labels().join() === 'HOLD HOME,PAGE 1 >')
		await settle()
		await holdBack()
		await waitFor(() => name('U1/1') === 'Opener')
		await settle()
	}

	it('a press on a set enters it at its first page, gives the menu back, and never reaches Companion', async () => {
		await onMenu()
		tap('U1/2')
		await waitFor(() => companion.page === 31 && labels().join() === '< WING,PAGE 2 >')
		await waitFor(() => name('U1/1') === 'P31' && name('U1/2') === 'Orig 2')
		expect(companion.calls.filter((c) => c.startsWith('down') || c.startsWith('up'))).toEqual([])
		await settle()
		tap('U1/1')
		await waitFor(() => companion.calls.includes('down b1'))
	}, 15000)

	it('forward on the menu names the current set and goes back to it; back is blank and does nothing', async () => {
		await onMenu()
		expect(value('U4/3/led')).toBe('0')
		tap('U4/3')
		await new Promise((r) => setTimeout(r, 200))
		expect(name('U1/1')).toBe('Opener')
		tap('U4/4')
		await waitFor(() => labels().join() === 'HOLD HOME,PAGE 1 >' && name('U1/1') === 'Orig 1')
		expect(companion.page).toBe(21)
	}, 15000)

	it('with colours off, writes the menu grey anyway and gives the WING its colour back on leaving', async () => {
		await start({ compactWingPage: false }, { writeColors: false })
		await waitFor(() => name('U1/1') === 'Opener')
		await settle()
		expect(value('U1/1/col')).toBe(value('U4/4/col'))
		expect(value('U1/1/col')).not.toBe('3')
		tap('U1/1')
		await waitFor(() => name('U1/1') === 'P21' && value('U1/1/col') === '3' && value('U1/2/col') === '3')
		expect(name('U1/2')).toBe('Orig 2')
	}, 15000)

	it('a Companion jump to a set page enters that set; any other page is pulled back to the menu', async () => {
		await onMenu()
		await companionGoesTo(50)
		await waitFor(() => companion.page === 21)
		await settle()
		expect(name('U1/1')).toBe('Opener')
		await companionGoesTo(32)
		await settle()
		expect(companion.page).toBe(32)
		await waitFor(() => name('U1/1') === 'P32' && labels().join() === '< PAGE 1,PAGE 3 >')
		expect(name('U1/2')).toBe('Orig 2')
	}, 15000)

	it('gives the menu back on close, even without restoring', async () => {
		await onMenu({ restoreOnClose: false })
		await surface.close()
		await console_.stop()
		expect(name('U1/1')).toBe('Orig 1')
		expect(value('U1/1/col')).toBe('3')
		expect(value('U1/1/bu/mode')).toBe('MUTE')
	}, 15000)

	it('without the WING page, starts on the menu', async () => {
		await start({ compactWingPage: false })
		await waitFor(() => name('U1/1') === 'Opener' && labels().join() === ',Opener >')
		expect(companion.page).toBe(21)
	}, 10000)

	it('with a Home page, goes to the Companion page instead of the menu', async () => {
		await start({ homePage: '1' })
		await waitFor(() => companion.page === 1 && name('U1/1') === 'P1' && labels().join() === ',Opener >')
	}, 10000)
})

describe('WingSurface on a fake WING Compact, flipping from a full page to an empty one', () => {
	async function flipToEmpty(compactOnlyUsed: boolean, empty: { text?: string; color?: string }) {
		const wing = new FakeWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		await wing.start()
		const config = parseConnectionConfig({
			model: 'compact',
			address: '127.0.0.1',
			oscPort: wing.port,
			...BEFORE_DEFAULTS,
			compactOnlyUsed,
		})
		const console_ = new WingConsole(config, (_config, client) => new OscSubscriptionSource(client))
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
		const surface = new WingSurface('wing-test', 'WING Compact', console_, grid, companion.context)
		companion.surface = surface
		const name = (path: string) => wing.values.get(`/$ctl/user/${path}/bu/name`)
		try {
			await waitFor(() => ready)
			await surface.init()
			await companion.drawPage()
			const checked = ['U1/3', 'U2/1', 'U3/2', 'U4/4']
			await waitFor(() =>
				checked.every((p) => name(p)?.startsWith('Full') && wing.values.get(`/$ctl/user/${p}/led`) === '1'),
			)
			wing.press('/$ctl/user/U1/2/bu')
			wing.release('/$ctl/user/U1/2/bu')
			await waitFor(() => companion.pagesDrawn.includes(2))
			await new Promise((r) => setTimeout(r, 300))
			const value = (path: string) => wing.values.get(`/$ctl/user/${path}`)
			return Object.fromEntries(
				checked.map((p) => [
					p,
					{ name: name(p), mode: value(`${p}/bu/mode`), col: value(`${p}/col`), led: value(`${p}/led`) },
				]),
			)
		} finally {
			await surface.close()
			await console_.stop()
			wing.stop()
		}
	}

	it.each([
		['blank text and black', { text: '', color: '#000000' }],
		['no text and no colour', {}],
	])('writes empty names with Take over only used buttons unticked (%s)', async (_label, empty) => {
		const shown = await flipToEmpty(false, empty)
		for (const control of Object.values(shown)) {
			expect(control).toEqual({ name: '', mode: 'MIDICCP', col: '18', led: '0' })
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

describe('WingSurface on a fake WING Compact: a button borrowed for SETUP? on the WING page', () => {
	it('does not pass its presses to Companion', async () => {
		const wing = new FakeWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		await wing.start()
		const console_ = new WingConsole(
			parseConnectionConfig({
				model: 'compact',
				address: '127.0.0.1',
				oscPort: wing.port,
				compactPageButtons: 'bottom',
				compactWingPage: true,
				// Overlapping sets: a setup problem
				sets: '21-23, 22-24',
			}),
			(_config, client) => new OscSubscriptionSource(client),
		)
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const companion = new FakeCompanion(21, { 21: { b1: { text: 'GO', color: '#00ff00' } } })
		const surface = new WingSurface(
			'wing-test',
			'WING Compact',
			console_,
			createGrid('compact', { grid: '2x8', pageButtons: 'bottom' }),
			companion.context,
		)
		companion.surface = surface
		try {
			await waitFor(() => ready)
			await surface.init()
			await companion.drawPage()
			await waitFor(() => wing.values.get('/$ctl/user/U1/1/bu/name') === 'SETUP?')
			wing.press('/$ctl/user/U1/1/bu')
			wing.release('/$ctl/user/U1/1/bu')
			await new Promise((r) => setTimeout(r, 200))
			expect(companion.calls.filter((c) => c.endsWith(' b1'))).toEqual([])
		} finally {
			await surface.close()
			await console_.stop()
			wing.stop()
		}
	})
})

describe('WingSurface on a fake WING that cannot change page: PAGE LOCK? after a Save', () => {
	it('shows PAGE LOCK? again after a Save while the surface still cannot change page', async () => {
		const wing = new FakeWing('ngc-full', { ...fakeInitialValues('ngc-full'), '/$ctl/user/sel': '2' })
		await wing.start()
		const console_ = new WingConsole(
			{ ...DEFAULT_CONNECTION_CONFIG, address: '127.0.0.1', oscPort: wing.port, views: ['2', '5'], startPage: 20 },
			(_config, client) => new OscSubscriptionSource(client),
		)
		let ready = false
		console_.on('ready', () => (ready = true))
		console_.start()
		const companion = new FakeCompanion(5, { 5: { 'bu-1': { text: 'Wrong page' } } }, false)
		const surface = new WingSurface(
			'wing-test',
			'WING',
			console_,
			createGrid('full', { grid: '2x8', pageButtons: 'none' }),
			companion.context,
		)
		companion.surface = surface
		const NAME = '/$ctl/user/2/1/bu/name'
		const shown = () => wing.setsTo(NAME).filter((n) => n === 'PAGE LOCK?').length
		try {
			await waitFor(() => ready)
			await surface.init()
			await companion.drawPage()
			await waitFor(() => shown() === 1, 4000)
			await waitFor(() => wing.values.get(NAME) === 'Wrong page', 8000)
			expect(console_.updateConfig({ ...console_.config, restoreOnClose: false })).toBe(true)
			await new Promise((r) => setTimeout(r, 1600))
			await companion.drawPage()
			await new Promise((r) => setTimeout(r, 300))
			expect(shown()).toBe(2)
		} finally {
			await surface.close()
			await console_.stop()
			wing.stop()
		}
	}, 20000)
})
