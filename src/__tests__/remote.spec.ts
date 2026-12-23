import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
	DetectionSurfaceInfo,
	OptionsObject,
	SurfaceContext,
	SurfaceInstance,
	SurfaceSchemaLayoutDefinition,
} from '@companion-surface/base'
import WingPlugin from '../main.js'
import { WingRemoteService, type WingSurfaceInfo } from '../remote.js'
import { defaultConnectionOptions, parseConnectionConfig, type ConnectionConfig } from '../config.js'
import type { WingConsole } from '../console.js'
import { WingLink } from '../wing/link.js'
import { fakeInitialValues, FakeWing } from './fake-wing.js'
import { SimulatedWing } from './simulated-wing.js'
import { during, elapse, SimulatedAdapter, useSimulatedTime } from './simulated-adapter.js'

async function waitFor(check: () => boolean, timeout = 3000): Promise<void> {
	const start = performance.now()
	while (!check()) {
		if (performance.now() - start > timeout) throw new Error('Timed out')
		await new Promise((r) => setTimeout(r, 10))
	}
}

/**
 * What Companion 5.1.3 does with a remote surface plugin, cut down to what decides whether a surface is open:
 *
 * - `@companion-surface/host` 1.4.2 `PluginWrapper` (dist/plugin.js): on `surfacesConnected` it asks the host
 *   whether to open (`#offerOpenDevice`, l.137-160), refuses an id that is open in the plugin process (l.151),
 *   marks it opening (l.170), calls `openSurface` and `init`, and the context's `disconnect` removes it and tells
 *   the host (`#cleanupSurfaceById`, l.255-275; a disconnect while opening aborts the open, l.183).
 * - Companion `Instance/Surface/ChildHandler.ts`: `shouldOpen` is false for an id that already has a panel
 *   (l.497-505, and `Surface/Controller.ts` `#shouldOpenSurface` l.1745); a disconnect removes the panel
 *   (l.470-485); an opened surface becomes a panel with the layout it reported (`#setupSurfacePanel`, l.407-441).
 * - Saving a remote connection (`Surface/Outbound.ts` `saveConfig`, l.302-317) sends stop, then start, through
 *   `#startStopConnections` (ChildHandler l.198-222), neither waiting for the other.
 */
class FakeCompanion {
	readonly panels = new Map<string, SurfaceSchemaLayoutDefinition>()
	readonly #open = new Map<string, SurfaceInstance | null>()
	readonly #closedWhileOpening = new Set<string>()
	readonly log: string[] = []

	constructor() {
		WingPlugin.remote!.on('surfacesConnected', (infos) => {
			for (const info of infos) this.#offer(info).catch((e) => this.log.push(`error ${e}`))
		})
	}

	async #offer(info: DetectionSurfaceInfo<WingSurfaceInfo>): Promise<void> {
		const id = info.surfaceId
		// shouldOpenDiscoveredSurface is a round trip to Companion's main process
		await new Promise((r) => setTimeout(r, 5))
		if (this.panels.has(id) || this.#open.has(id)) {
			this.log.push(`refused ${id}`)
			WingPlugin.remote!.rejectSurface(info)
			return
		}
		this.#open.set(id, null)
		const context = {
			disconnect: () => this.#cleanup(id),
			changePage: () => undefined,
			keyDownById: () => undefined,
			keyUpById: () => undefined,
			rotateById: () => undefined,
		} as unknown as SurfaceContext
		const opened = await WingPlugin.openSurface(id, info.pluginInfo, context)
		await opened.surface.init()
		if (this.#closedWhileOpening.delete(id)) {
			this.#open.delete(id)
			await opened.surface.close()
			return
		}
		this.#open.set(id, opened.surface)
		this.panels.set(id, opened.registerProps.surfaceLayout)
		this.log.push(`opened ${id}`)
	}

	#cleanup(id: string): void {
		const surface = this.#open.get(id)
		if (surface === null) {
			this.#closedWhileOpening.add(id)
			return
		}
		if (!surface) return
		this.#open.delete(id)
		this.panels.delete(id)
		this.log.push(`closed ${id}`)
		surface.close().catch(() => undefined)
	}

	async save(connectionId: string, config: OptionsObject): Promise<unknown> {
		return Promise.all([
			WingPlugin.remote!.stopConnections([connectionId]),
			WingPlugin.remote!.startConnections([{ connectionId, config }]),
		])
	}
}

describe('saving a remote connection', () => {
	let wing: FakeWing
	let companion: FakeCompanion
	let config: OptionsObject

	beforeEach(async () => {
		wing = new FakeWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
		await wing.start()
		companion = new FakeCompanion()
		config = {
			...defaultConnectionOptions(),
			model: 'compact',
			address: '127.0.0.1',
			oscPort: wing.port,
			compactGrid: '2x8',
			compactPageButtons: 'bottom',
			compactWingPage: false,
		}
		await WingPlugin.remote!.startConnections([{ connectionId: 'c1', config }])
		await waitFor(() => companion.panels.has('wing-S0001'))
	})

	afterEach(async () => {
		await WingPlugin.remote!.stopConnections(['c1'])
		WingPlugin.remote!.removeAllListeners('surfacesConnected')
		wing.stop()
	})

	it('re-opens the surface with the new grid and page buttons', async () => {
		const before = companion.panels.get('wing-S0001')
		await companion.save('c1', { ...config, compactGrid: '8x2', compactPageButtons: 'top' })
		await waitFor(
			() => companion.panels.get('wing-S0001') !== undefined && companion.panels.get('wing-S0001') !== before,
		)
		expect(companion.panels.get('wing-S0001')).not.toEqual(before)
	})

	it('closes a surface whose connection stopped while Companion was opening it', async () => {
		await WingPlugin.remote!.stopConnections(['c1'])
		await waitFor(() => !companion.panels.has('wing-S0001'))
		// Start, and save again as soon as the console is ready: Companion is still asking whether to open it
		const ready = new Promise<void>((resolve) => WingPlugin.remote!.once('surfacesConnected', () => resolve()))
		await WingPlugin.remote!.startConnections([{ connectionId: 'c1', config }])
		await ready
		await WingPlugin.remote!.stopConnections(['c1'])
		await new Promise((r) => setTimeout(r, 100))
		expect(companion.panels.has('wing-S0001')).toBe(false)
		await WingPlugin.remote!.startConnections([{ connectionId: 'c1', config: { ...config, compactGrid: '8x2' } }])
		await waitFor(() => companion.panels.has('wing-S0001'))
	})

	it('warns that a connection stored by an earlier version cannot be saved, and must be added again', async () => {
		const warnings: string[] = []
		const global_ = globalThis as { SURFACE_LOGGER?: unknown }
		global_.SURFACE_LOGGER = (_source: string, level: string, message: string) => {
			if (level === 'warn') warnings.push(message)
		}
		try {
			// The connections added or discovered now have every setting
			expect(warnings).toEqual([])
			// As Companion 5.1 kept a connection saved before the page range and page button fields existed
			const { compactUserFirstPage: _f, compactUserLastPage: _l, compactPageButtons: _b, ...stored } = config
			await companion.save('c1', stored)
			await waitFor(() => warnings.some((w) => w.includes('add it again')))
			const warning = warnings.find((w) => w.includes('add it again'))!
			expect(warning).toContain('"User mode First page", "User mode Last page", "Page buttons"')
		} finally {
			delete global_.SURFACE_LOGGER
		}
	})

	it("names the WING Compact's page settings as User mode's, so a WING connection does not seem to lack its own First page", async () => {
		const warnings: string[] = []
		const global_ = globalThis as { SURFACE_LOGGER?: unknown }
		global_.SURFACE_LOGGER = (_source: string, level: string, message: string) => {
			if (level === 'warn') warnings.push(message)
		}
		const { compactUserFirstPage: _a, compactUserLastPage: _b, ...stored } = defaultConnectionOptions()
		try {
			await WingPlugin.remote!.startConnections([
				{ connectionId: 'c6', config: { ...stored, model: 'full', address: '127.0.0.9', startPage: 20 } },
			])
			const warning = warnings.find((w) => w.includes('add it again'))!
			expect(warning).not.toContain('"First page"')
			expect(warning).toContain('"User mode First page", "User mode Last page"')
		} finally {
			await WingPlugin.remote!.stopConnections(['c6'])
			delete global_.SURFACE_LOGGER
		}
	})

	it('does not say that a First page stored past page 99 stays at its default, as page 99 is used', async () => {
		const warnings: string[] = []
		const global_ = globalThis as { SURFACE_LOGGER?: unknown }
		global_.SURFACE_LOGGER = (_source: string, level: string, message: string) => {
			if (level === 'warn') warnings.push(message)
		}
		const stored = { ...defaultConnectionOptions(), model: 'full', address: '127.0.0.9', startPage: 150 }
		try {
			await WingPlugin.remote!.startConnections([{ connectionId: 'c7', config: stored }])
			expect(warnings).toEqual([
				expect.stringContaining('page 99 is used'),
				expect.stringContaining('no valid value for "First page"'),
			])
			expect(warnings.join()).not.toContain('default')
		} finally {
			await WingPlugin.remote!.stopConnections(['c7'])
			delete global_.SURFACE_LOGGER
		}
	})

	it('logs each setup problem, on start and on a live change of Sets, not on a Save that changes nothing of it', async () => {
		const warnings: string[] = []
		const global_ = globalThis as { SURFACE_LOGGER?: unknown }
		global_.SURFACE_LOGGER = (_source: string, level: string, message: string) => {
			if (level === 'warn') warnings.push(message)
		}
		const full = { ...defaultConnectionOptions(), model: 'full', address: '127.0.0.9', layers: '1-4', homeLayer: '16' }
		try {
			await WingPlugin.remote!.startConnections([
				{ connectionId: 'c2', config: { ...full, sets: '11-15, abc, 14-18' } },
			])
			expect(warnings).toEqual([
				'c2: Set "abc" is not a page 1–99 or a range such as 11-15, with or without a name before it, so it is ignored.',
				'c2: Set "14-18" overlaps set 11-15, so it is ignored.',
			])
			warnings.length = 0
			await WingPlugin.remote!.startConnections([{ connectionId: 'c2', config: { ...full, sets: '11-15, 15-16' } }])
			expect(warnings).toEqual(['c2: Set "15-16" overlaps set 11-15, so it is ignored.'])
			warnings.length = 0
			await WingPlugin.remote!.startConnections([
				{ connectionId: 'c2', config: { ...full, sets: '11-15, 15-16', startPage: 3 } },
			])
			expect(warnings).toEqual([])
		} finally {
			await WingPlugin.remote!.stopConnections(['c2'])
			delete global_.SURFACE_LOGGER
		}
	})

	it('logs a Home layer that is also in Layers, and uses it as the Home layer only', async () => {
		const warnings: string[] = []
		const global_ = globalThis as { SURFACE_LOGGER?: unknown }
		global_.SURFACE_LOGGER = (_source: string, level: string, message: string) => {
			if (level === 'warn') warnings.push(message)
		}
		const full = {
			...defaultConnectionOptions(),
			model: 'full',
			address: '127.0.0.9',
			layers: '1-4',
			startPage: 10,
		}
		try {
			await WingPlugin.remote!.startConnections([{ connectionId: 'c3', config: { ...full, homeLayer: '4' } }])
			expect(warnings).toEqual([
				'c3: Layer 4 is the Home layer and is also in "Layers", so it is used as the Home layer only.',
			])
			warnings.length = 0
			await WingPlugin.remote!.startConnections([{ connectionId: 'c3', config: { ...full, homeLayer: '5' } }])
			expect(warnings).toEqual([])
		} finally {
			await WingPlugin.remote!.stopConnections(['c3'])
			delete global_.SURFACE_LOGGER
		}
	})

	it('logs a Home layer it cannot read, as it does for Layers and Sets', async () => {
		const warnings: string[] = []
		const global_ = globalThis as { SURFACE_LOGGER?: unknown }
		global_.SURFACE_LOGGER = (_source: string, level: string, message: string) => {
			if (level === 'warn') warnings.push(message)
		}
		const full = { ...defaultConnectionOptions(), model: 'full', address: '127.0.0.9', layers: '1-4' }
		try {
			await WingPlugin.remote!.startConnections([{ connectionId: 'c5', config: { ...full, homeLayer: '17' } }])
			expect(warnings.filter((w) => w.includes('Home layer'))).toHaveLength(1)
		} finally {
			await WingPlugin.remote!.stopConnections(['c5'])
			delete global_.SURFACE_LOGGER
		}
	})

	it('logs Layers that are all skipped, as typed on a full WING with a Home layer', async () => {
		const warnings: string[] = []
		const global_ = globalThis as { SURFACE_LOGGER?: unknown }
		global_.SURFACE_LOGGER = (_source: string, level: string, message: string) => {
			if (level === 'warn') warnings.push(message)
		}
		const full = { ...defaultConnectionOptions(), model: 'full', address: '127.0.0.9', homeLayer: '16' }
		try {
			await WingPlugin.remote!.startConnections([{ connectionId: 'c4', config: { ...full, layers: '1000' } }])
			expect(warnings).toEqual(['c4: "1000" in "Layers" is not a layer 1–16 or a range such as 1-4, so it is skipped.'])
		} finally {
			await WingPlugin.remote!.stopConnections(['c4'])
			delete global_.SURFACE_LOGGER
		}
	})

	it('applies a changed live setting (Sets, Wrap around) on Save without closing the surface', async () => {
		await companion.save('c1', { ...config, sets: '21-25', compactWrap: true })
		await new Promise((r) => setTimeout(r, 300))
		expect(companion.log).not.toContain('closed wing-S0001')
	})

	it('closes the surface and gives the controls back when the connection is disabled', async () => {
		await waitFor(() => wing.values.get('/$ctl/user/U1/1/bu/mode') === 'MIDICCP')
		await WingPlugin.remote!.stopConnections(['c1'])
		expect(companion.log).toContain('closed wing-S0001')
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
	})

	it('gives the controls back at once when Companion shuts down', async () => {
		await waitFor(() => wing.values.get('/$ctl/user/U1/1/bu/mode') === 'MIDICCP')
		WingPlugin.remote!.stopConnections(['c1']).catch(() => undefined)
		const start = performance.now()
		await WingPlugin.destroy()
		expect(performance.now() - start).toBeLessThan(600)
		expect(companion.log).toContain('closed wing-S0001')
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MUTE')
	})

	it('keeps the controls taken over after the restart', async () => {
		await companion.save('c1', { ...config, compactGrid: '8x2' })
		await waitFor(() => companion.log.filter((l) => l === 'opened wing-S0001').length === 2)
		await new Promise((r) => setTimeout(r, 500))
		expect(wing.values.get('/$ctl/user/U1/1/bu/mode')).toBe('MIDICCP')
	})
})

describe('starting and stopping while a connection restarts', () => {
	const MODE = '/$ctl/user/U1/1/bu/mode'
	const RESTARTS = { compactGrid: '8x2' }

	let wing: SimulatedWing
	let otherWing: SimulatedWing
	let originals: Record<string, string>
	let remote: WingRemoteService
	let running: Set<ConnectionConfig>
	let mostOnOneConsole: number
	let latest: WingConsole | undefined
	let config: OptionsObject

	const compact = () =>
		new SimulatedWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
	const settings = (of = wing) =>
		Object.fromEntries([...of.values].filter(([path]) => /\/(mode|name|col|led)$/.test(path)))
	const start = async (connectionId: string, saved: OptionsObject) =>
		remote.startConnections([{ connectionId, config: saved }])
	const save = async (connectionId: string, saved: OptionsObject) =>
		Promise.all([remote.stopConnections([connectionId]), start(connectionId, saved)])

	beforeEach(() => {
		useSimulatedTime()
		wing = compact()
		otherWing = compact()
		originals = settings()
		running = new Set()
		mostOnOneConsole = 0
		latest = undefined
		remote = new WingRemoteService({
			linkTo: (linkConfig) => {
				const link = new WingLink(new SimulatedAdapter(linkConfig.address === '127.0.0.2' ? otherWing : wing))
				const stop = link.stop.bind(link)
				link.stop = () => {
					running.delete(linkConfig)
					stop()
				}
				running.add(linkConfig)
				const onThisConsole = [...running].filter(({ address }) => address === linkConfig.address)
				mostOnOneConsole = Math.max(mostOnOneConsole, onThisConsole.length)
				return link
			},
		})
		remote.on('surfacesConnected', ([info]) => (latest = info.pluginInfo.console))
		config = {
			...defaultConnectionOptions(),
			model: 'compact',
			address: '127.0.0.1',
			compactWingPage: false,
		}
	})

	afterEach(async () => {
		await during(remote.destroy())
		vi.useRealTimers()
	})

	async function started(): Promise<void> {
		await start('c', config)
		await elapse(500)
		expect(wing.values.get(MODE)).toBe('MIDICCP')
	}

	it('runs only the last of three quick Saves, and gives the controls back when stopped', async () => {
		await started()
		const saves = [save('c', { ...config, ...RESTARTS })]
		for (const midiChannel of [5, 6]) {
			await elapse(60)
			saves.push(save('c', { ...config, ...RESTARTS, midiChannel }))
		}
		await during(Promise.all(saves))
		await elapse(500)
		expect([...running].map((c) => c.midiChannel)).toEqual([6])
		expect(mostOnOneConsole).toBe(1)
		await during(remote.stopConnections(['c']))
		expect(settings()).toEqual(originals)
	})

	it('stays stopped when it is disabled during the restart, and says so once the controls are given back', async () => {
		await started()
		const saving = save('c', { ...config, ...RESTARTS })
		await elapse(100)
		await during(remote.stopConnections(['c']))
		expect(running.size).toBe(0)
		await during(saving)
		await elapse(3000)
		expect(running.size).toBe(0)
		expect(settings()).toEqual(originals)
	})

	it('leaves the controls given back when Companion shuts down during the restart', async () => {
		await started()
		const saving = save('c', { ...config, ...RESTARTS })
		await elapse(100)
		await during(remote.destroy())
		expect(running.size).toBe(0)
		await during(saving)
		await elapse(3000)
		expect(running.size).toBe(0)
		expect(settings()).toEqual(originals)
	})

	it('waits for the controls to be given back when it is enabled again right after it was disabled', async () => {
		await started()
		const stopping = remote.stopConnections(['c'])
		await elapse(1010)
		await during(Promise.all([stopping, start('c', config)]))
		await elapse(500)
		expect(running.size).toBe(1)
		expect(mostOnOneConsole).toBe(1)
		await during(remote.stopConnections(['c']))
		expect(settings()).toEqual(originals)
	})

	it.each([0, 300, 900, 1100])('keeps the originals of a console removed and added again after %i ms', async (ms) => {
		await started()
		const removing = remote.stopConnections(['c'])
		await elapse(ms)
		await during(Promise.all([removing, start('added again', config)]))
		await elapse(500)
		expect(running.size).toBe(1)
		expect(mostOnOneConsole).toBe(1)
		expect(wing.values.get(MODE)).toBe('MIDICCP')
		await during(remote.stopConnections(['added again']))
		expect(settings()).toEqual(originals)
	})

	it.each([[['c', 'new']], [['new', 'c']]])(
		'keeps the originals when one call moves a connection away and another to its console (%j)',
		async (ids) => {
			await started()
			const configs: Record<string, OptionsObject> = { c: { ...config, address: '127.0.0.2' }, new: config }
			await during(
				remote.startConnections(ids.map((connectionId) => ({ connectionId, config: configs[connectionId] }))),
			)
			await elapse(500)
			expect([...running].map((c) => c.address).sort()).toEqual(['127.0.0.1', '127.0.0.2'])
			expect(mostOnOneConsole).toBe(1)
			await during(remote.stopConnections(['c', 'new']))
			expect(settings()).toEqual(originals)
			expect(settings(otherWing)).toEqual(originals)
		},
	)

	it('keeps the originals of two consoles whose connections swap addresses', async () => {
		const other = { ...config, address: '127.0.0.2' }
		await started()
		await start('d', other)
		await elapse(500)
		await during(Promise.all([save('c', other), save('d', config)]))
		await elapse(500)
		expect(running.size).toBe(2)
		expect(mostOnOneConsole).toBe(1)
		await during(remote.stopConnections(['c', 'd']))
		expect(settings()).toEqual(originals)
		expect(settings(otherWing)).toEqual(originals)
	})

	it.each(Array.from({ length: 20 }, (_, seed) => seed))(
		'ends as last asked after a random order (%i)',
		async (seed) => {
			let state = seed
			const random = (below: number) => {
				state = (Math.imul(state, 1664525) + 1013904223) >>> 0
				return Math.floor((state / 2 ** 32) * below)
			}
			let wanted: OptionsObject | null = null
			const calls: Array<Promise<unknown>> = []
			const orders: string[] = []
			for (let step = 0; step < 12; step++) {
				const order = ['start', 'save', 'save', 'saveLive', 'stop', 'destroy'][random(6)]
				orders.push(order)
				if (order === 'stop') {
					wanted = null
					calls.push(remote.stopConnections(['c']))
				} else if (order === 'destroy') {
					wanted = null
					await during(remote.destroy())
					expect(running.size, orders.join()).toBe(0)
					expect(settings(), orders.join()).toEqual(originals)
				} else {
					const base: OptionsObject = wanted ?? config
					wanted =
						order === 'start'
							? base
							: order === 'save'
								? { ...base, midiChannel: 1 + random(16) }
								: { ...base, compactUserFirstPage: 1 + random(10) }
					calls.push(order === 'start' ? start('c', wanted) : save('c', wanted))
				}
				await elapse([0, 1, 5, 100, 260, 1005, 1100][random(7)])
			}
			await during(Promise.all(calls))
			await elapse(500)
			expect([...running].length, orders.join()).toBe(wanted ? 1 : 0)
			expect(mostOnOneConsole, orders.join()).toBeLessThanOrEqual(1)
			if (wanted) {
				const { midiChannel, compactUserPages } = parseConnectionConfig(wanted)
				expect(latest?.config, orders.join()).toMatchObject({ midiChannel, compactUserPages })
				expect(wing.values.get('/$ctl/user/U1/1/bu/ch'), orders.join()).toBe(String(midiChannel))
			}
			await during(remote.stopConnections(['c']))
			expect(settings(), orders.join()).toEqual(originals)
		},
	)
})
