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

describe('WingSurface on a fake full WING, layers 2 and 5 chosen, on pages 20-21', () => {
	let wing: FakeWing
	let console_: WingConsole
	let surface: WingSurface
	let calls: string[]
	const signal = new AbortController().signal

	beforeEach(async () => {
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

		const fake = fakeContext()
		calls = fake.calls
		surface = new WingSurface('wing-test', 'WING', console_, createGrid('full', '8x2'), fake.context)
		await surface.init()
	})

	afterEach(async () => {
		await surface.close()
		await console_.stop()
		wing.stop()
	})

	it('moves to the page of the shown layer, and only writes that page', async () => {
		// Companion first draws the page the surface is on (5), with a different label
		await surface.draw(signal, { controlId: 'bu-1', pageNumber: 5, text: 'Wrong page', pressed: false })
		expect(calls.filter((c) => c.startsWith('page'))).toHaveLength(15) // 5 -> 20
		await surface.draw(signal, { controlId: 'bu-1', pageNumber: 20, text: 'Layer 2', color: '#ff0000', pressed: false })
		await waitFor(() => wing.values.get('/$ctl/user/2/1/bu/name') === 'Layer 2')
		expect(wing.setsTo('/$ctl/user/2/1/bu/name')).toEqual(['Layer 2'])

		// The engineer selects layer 5, the next chosen layer: one page forward, and its known labels are written
		await surface.draw(signal, { controlId: 'enc-4', pageNumber: 21, text: 'Gain', pressed: false })
		calls.length = 0
		wing.consoleSet('/$ctl/user/sel', 5)
		await waitFor(() => calls.includes('page+'))
		await waitFor(() => wing.values.get('/$ctl/user/5/4/enc/name') === 'Gain')
		expect(calls.filter((c) => c.startsWith('page'))).toEqual(['page+'])
	})

	it("takes over the shown layer's used buttons from its page's draws, and leaves the empty ones alone", async () => {
		await surface.draw(signal, { controlId: 'bu-1', pageNumber: 20, text: 'Go', color: '#ff0000', pressed: false })
		await surface.draw(signal, { controlId: 'bu-2', pageNumber: 20, text: '', color: '#000000', pressed: false })
		// Layer 5's page is not shown, so its draw takes nothing over yet
		await surface.draw(signal, { controlId: 'bu-3', pageNumber: 21, text: 'Later', color: '#ff0000', pressed: false })
		await waitFor(() => wing.values.get('/$ctl/user/2/1/bu/mode') === 'MIDICCP')
		await new Promise((r) => setTimeout(r, 100))
		const written = (prefix: string) => wing.received.some((m) => m.address.startsWith(prefix) && m.args.length > 0)
		expect(written('/$ctl/user/2/2/')).toBe(false)
		expect(written('/$ctl/user/5/')).toBe(false)

		// The engineer selects layer 5: its known draws take it over
		wing.consoleSet('/$ctl/user/sel', 5)
		await waitFor(() => wing.values.get('/$ctl/user/5/3/bu/name') === 'Later')
		expect(wing.values.get('/$ctl/user/5/3/bu/mode')).toBe('MIDICCP')
	})

	it('sends presses and turns of the shown layer to the grid, and ignores other layers', async () => {
		for (const controlId of ['bd-3', 'enc-1']) {
			await surface.draw(signal, { controlId, pageNumber: 20, text: 'Used', pressed: false })
		}
		await waitFor(() => wing.values.get('/$ctl/user/2/1/enc/mode') === 'MIDICC')
		await waitFor(() => wing.values.get('/$ctl/user/2/3/bd/mode') === 'MIDICCP')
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
		const fake = fakeContext()
		const surface = new WingSurface('wing-test', 'WING', console_, createGrid('full', '8x2'), fake.context)
		const signal = new AbortController().signal
		const pageCalls = () => fake.calls.filter((c) => c.startsWith('page'))
		try {
			await waitFor(() => ready)
			expect(console_.views.map((v) => v.id)).toEqual(['1', '2', '3', '4', '9'])
			await surface.init()

			// Layer 9 is shown: from page 10 to page 14
			await surface.draw(signal, { controlId: 'bu-1', pageNumber: 10, text: '', pressed: false })
			expect(pageCalls()).toEqual(['page+', 'page+', 'page+', 'page+'])

			// Layer 1 is selected: back to page 10
			fake.calls.length = 0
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
