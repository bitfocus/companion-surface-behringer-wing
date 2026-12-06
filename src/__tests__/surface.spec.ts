import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SurfaceContext } from '@companion-surface/base'
import { WingConsole } from '../console.js'
import { DEFAULT_CONNECTION_CONFIG, parseConnectionConfig } from '../config.js'
import { OscSubscriptionSource } from '../events/osc-subscription.js'
import { createGrid } from '../grid.js'
import { WingSurface } from '../surface.js'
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

	/** Draw every button of the page the surface is on, as Companion does after a page change */
	async drawPage(): Promise<void> {
		const page = this.page
		this.pagesDrawn.push(page)
		for (const [controlId, button] of Object.entries(this.#pages[page] ?? {})) {
			await this.surface?.draw(this.#signal, { controlId, pageNumber: page, pressed: false, ...button })
		}
	}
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
		surface = new WingSurface('wing-test', 'WING', console_, createGrid('full', '8x2'), companion.context)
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
		await waitFor(() => wing.values.get('/$ctl/user/2/1/bu/name') === 'Layer 2')
		await new Promise((r) => setTimeout(r, 300))
		expect(written('/$ctl/user/5/')).toBe(false)
		expect(warnings.filter((w) => w.includes(STUCK_WARNING))).toHaveLength(1)
	})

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
		const surface = new WingSurface('wing-test', 'WING', console_, createGrid('full', '8x2'), companion.context)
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
		const surface = new WingSurface('wing-test', 'WING Compact', console_, createGrid('compact', '8x2'), fake.context)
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
