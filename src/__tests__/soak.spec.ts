/**
 * Randomized soak test: a fake WING (full, Rack, Compact) and a fake Companion 5.1.3 host, driven by a seeded
 * random sequence of presses, holds, turns, layer and mode changes, Companion page jumps and redraws, engineer
 * edits, snapshot-like recalls, live config changes, Save cycles, network drops and close. Invariants are checked
 * after every step, at every settle point, and at the end. A failing sequence is shrunk and printed.
 *
 * Everything runs in memory under fake timers, so a seed reproduces exactly:
 *   SOAK_SEED=1234 npx vitest run src/__tests__/soak.spec.ts
 *   SOAK_SEEDS=50 SOAK_STEPS=200 npx vitest run src/__tests__/soak.spec.ts
 *   SOAK_FIRST=5000 SOAK_SEEDS=50 npx vitest run src/__tests__/soak.spec.ts   (seeds 5000 to 5049)
 *
 * SOAK_WIDE=1 draws other scenarios and actions from the same seeds (it does not change what a seed gives without it):
 * the OSC Subscription, wrong settings, colours off, live Saves, whole snapshots, quick layer changes, buttons held
 * and the link cut across other actions. Its settles also press and turn every control Companion holds.
 *
 * The WING is simulated behind the in-memory link, with native semantics; a network drop silences it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OptionsObject, SurfaceContext } from '@companion-surface/base'
import { WingRemoteService } from '../remote.js'
import { WingSurface } from '../surface.js'
import { createGrid, type SurfaceGrid } from '../grid.js'
import type { WingConsole } from '../console.js'
import { viewsForModel, type Bank, type ControlPart } from '../wing/banks.js'
import { toWingName } from '../wing/display.js'
import { defaultConnectionOptions, parseConnectionConfig, type ConnectionConfig } from '../config.js'
import { hasSetMenu, setMenuOf, setNames } from '../navigator/ranges.js'
import type { Navigator } from '../navigator/navigator.js'
import { WingLink } from '../wing/link.js'
import { settingsOf } from './control-modes.js'
import { fakeInitialValues } from './fake-wing.js'
import { SimulatedWing } from './simulated-wing.js'
import { SimulatedAdapter, type EventSemantics } from './simulated-adapter.js'
import { isUsedDisplay } from '../wing/display.js'
import { colorSource } from '../wing/column.js'
import { toWingColor } from '../wing/palette.js'

const WIDE = Boolean(process.env.SOAK_WIDE)

// ---------------------------------------------------------------------------------------------------------------
// Random
// ---------------------------------------------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
	let a = seed >>> 0
	return () => {
		a = (a + 0x6d2b79f5) >>> 0
		let t = a
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

class Rng {
	readonly next: () => number
	constructor(seed: number) {
		this.next = mulberry32(seed)
	}
	int(min: number, max: number): number {
		return min + Math.floor(this.next() * (max - min + 1))
	}
	pick<T>(items: readonly T[]): T {
		return items[Math.floor(this.next() * items.length)]
	}
	chance(p: number): boolean {
		return this.next() < p
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Scenario: the connection config, the WING's initial state and Companion's pages
// ---------------------------------------------------------------------------------------------------------------

type Model = 'full' | 'rack' | 'compact'
type Raw = OptionsObject
type Button = { text: string; color: string }

export interface Scenario {
	model: Model
	raw: Raw
	/** Initial WING values beyond fakeInitialValues */
	wing: Record<string, string>
	/** Companion's content: page -> controlId -> button. Missing: an empty slot */
	pages: Record<number, Record<string, Button>>
	startPage: number
	canChangePage: boolean
	/** Default 'native' */
	semantics?: EventSemantics
	/** Whether the Subscription reports our own Sets; the native stream always does */
	echoRemoteSets?: boolean
	/** The surface setting, default true */
	writeColors?: boolean
}

const MODEL_STRING: Record<Model, string> = { full: 'ngc-full', rack: 'wing-rack', compact: 'wing-compact' }
const COLORS = ['#ff0000', '#00ff00', '#0000ff', '#ffffff', '#ffff00', '#000000']
const WING_MODES_BU = ['MUTE', 'OFF', 'SPILL', 'CHPAGE', 'SHOWCTL', 'FXPAR']
const WING_MODES_ENC = ['OFF', 'FDR', 'FX', 'SSND']
const ENGINEER_MODES_BU = [...WING_MODES_BU, 'MIDINP', 'MIDICCT']
const ENGINEER_MODES_ENC = [...WING_MODES_ENC, 'MIDICC']

function layoutIds(model: Model, raw: Raw): string[] {
	return Object.keys(gridOf(model, raw).layout.controls)
}

function gridOf(model: Model, raw: Raw): SurfaceGrid {
	const config = parseConnectionConfig({ ...raw, model })
	return createGrid(model, { grid: config.compactGrid, pageButtons: config.compactPageButtons })
}

export function randomScenario(rng: Rng): Scenario {
	const model = rng.pick<Model>(['full', 'rack', 'compact'])
	const raw: Raw = {
		...defaultConnectionOptions(),
		eventSource: 'native',
		model,
		address: '127.0.0.1',
		restoreOnClose: true,
	}
	if (model === 'compact') {
		// Saved by a version that had DCA and Main/Matrix modes: read as User mode only
		raw.compactUser = rng.chance(0.85)
		raw.compactDca = rng.chance(0.4)
		raw.compactMain = rng.chance(0.3)
		raw.compactUserFirstPage = rng.int(1, 20)
		raw.compactUserLastPage = rng.pick([0, raw.compactUserFirstPage + rng.int(0, 4)])
		raw.compactDcaFirstPage = rng.int(30, 40)
		raw.compactDcaLastPage = rng.pick([0, raw.compactDcaFirstPage + rng.int(0, 3)])
		raw.compactMainFirstPage = rng.int(50, 55)
		raw.compactMainLastPage = rng.pick([0, raw.compactMainFirstPage + rng.int(0, 2)])
		raw.compactWrap = rng.chance(0.5)
		raw.compactHold = rng.pick(['ends', 'jump', 'none'])
		raw.compactHoldPages = rng.int(1, 5)
		raw.compactWingPage = rng.chance(0.6)
		raw.compactOnlyUsed = rng.chance(0.5)
		raw.compactPageButtons = rng.pick(['top', 'top', 'bottom', 'none'])
		raw.compactGrid = rng.pick(['2x8', '8x2'])
	} else {
		const layers = new Set<number>()
		const count = rng.int(1, 4)
		while (layers.size < count) layers.add(rng.int(1, 8))
		raw.layers = [...layers].join(', ')
		raw.startPage = rng.int(1, 30)
		if (rng.chance(0.4)) raw.homeLayer = String(rng.int(9, 16))
	}
	if (rng.chance(0.5)) raw.sets = randomSets(rng)

	const wing: Record<string, string> = {}
	const initial = fakeInitialValues(MODEL_STRING[model])
	for (const path of Object.keys(initial)) {
		if (path.endsWith('/name')) wing[path] = rng.chance(0.5) ? `E${rng.int(1, 99)}` : ''
		else if (path.endsWith('/col')) wing[path] = String(rng.int(1, 12))
		else if (path.endsWith('/led')) wing[path] = String(rng.int(0, 1))
		else if (path.endsWith('/bu/mode') || path.endsWith('/bd/mode')) wing[path] = rng.pick(WING_MODES_BU)
		else if (path.endsWith('/enc/mode')) wing[path] = rng.pick(WING_MODES_ENC)
		if (path.endsWith('/mode')) Object.assign(wing, randomSettings(rng, path, wing[path]))
	}
	if (model === 'compact') wing['/$ctl/cfg/cscmode'] = rng.pick(['USER', 'USER', 'DCA', 'MAIN', 'BUS'])
	else wing['/$ctl/user/sel'] = String(rng.int(1, 16))

	const ids = layoutIds(model, raw)
	const pages: Scenario['pages'] = {}
	for (let page = 1; page <= 99; page++) {
		const content: Record<string, Button> = {}
		for (const id of ids) if (rng.chance(0.45)) content[id] = randomButton(rng, page, id)
		pages[page] = content
	}
	return {
		model,
		raw,
		wing,
		pages,
		startPage: rng.int(1, 99),
		canChangePage: rng.chance(0.9),
	}
}

/** `randomScenario` with the settings it leaves out. */
export function wideScenario(rng: Rng): Scenario {
	const s = randomScenario(rng)
	const raw = { ...s.raw }
	if (s.model === 'compact') {
		if (rng.chance(0.15)) raw.compactUserFirstPage = rng.int(95, 99)
	} else {
		if (rng.chance(0.5)) raw.homeLayer = String(rng.int(9, 16))
		if (rng.chance(0.15)) raw.layers = `${String(raw.layers)}, 1000`
		if (rng.chance(0.15)) raw.startPage = rng.int(96, 99)
	}
	if (raw.homeLayer && !raw.sets && rng.chance(0.7)) raw.sets = randomSets(rng)
	if (rng.chance(0.1)) raw.sets = [raw.sets, 'abc'].filter(Boolean).join(', ')
	const subscription = rng.chance(0.35)
	if (subscription) raw.eventSource = 'osc-subscription'
	return {
		...s,
		raw,
		semantics: subscription ? 'subscription' : 'native',
		echoRemoteSets: !subscription || rng.chance(0.5),
		writeColors: rng.chance(0.85),
	}
}

function randomSets(rng: Rng): string {
	const sets: string[] = []
	let first = rng.int(10, 20)
	for (let i = rng.int(1, 3); i > 0; i--) {
		const last = first + rng.int(0, 4)
		sets.push(first === last ? String(first) : `${first}-${last}`)
		first = last + rng.int(1, 8)
	}
	return sets.join(', ')
}

function randomButton(rng: Rng, page: number, id: string): Button {
	const used = rng.chance(0.8)
	if (!used) return { text: '', color: '#000000' }
	return { text: rng.chance(0.85) ? `P${page} ${id}` : '', color: rng.pick(COLORS) }
}

// ---------------------------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------------------------

export type Action =
	| { t: 'wait'; ms: number }
	| { t: 'press'; bankIndex: number; column: number; part: ControlPart; holdMs: number }
	| { t: 'pageButton'; index: number; holdMs: number }
	| { t: 'turn'; column: number; delta: number }
	| { t: 'view'; value: string }
	// Without waiting for the surface to settle
	| { t: 'viewNow'; value: string }
	// `after`: ms to wait first
	| { t: 'jump'; page: number; after?: number }
	| { t: 'companionEdit'; page: number; id: string; button: Button | null }
	| { t: 'redraw' }
	| { t: 'engineer'; path: string; value: string }
	| { t: 'recall'; bank: string; values: Record<string, string> }
	| { t: 'config'; patch: Raw }
	| { t: 'save' }
	// As Companion saves: a stop and at once a start, then only `ms` until the next action
	| { t: 'liveSave'; patch: Raw; ms: number }
	// A recall of every custom control of the console at once
	| { t: 'snapshot'; values: Record<string, string>; view?: string }
	| { t: 'drop'; ms: number }
	// Only the press or only the release of a button of the shown view (for hand-written sequences)
	| { t: 'edge'; bankIndex: number; column: number; part: ControlPart; down: boolean }
	| { t: 'releaseAll' }
	// Cut or restore the link without waiting
	| { t: 'link'; up: boolean }
	// `probe`: then press and turn every control Companion holds in the view shown
	| { t: 'settle'; ms?: number; probe?: boolean }

/**
 * The banks the Compact's buttons drive in each mode, by `bankIndex`, as the console has them: in MAIN the top four
 * buttons are the console's own mains. The plugin uses USER only.
 */
const COMPACT_MODE_BANKS: Record<string, Array<string | null>> = {
	USER: ['U1', 'U2', 'U3', 'U4'],
	DCA: ['D1', 'D2', 'D3', 'D4'],
	MAIN: [null, 'MM'],
}

function compactBank(id: string): Bank {
	return { id, label: id, path: `/$ctl/user/${id}`, parts: ['bu'] }
}

/** Every bank of the console, also those the plugin never uses. */
function physicalBanks(model: Model): Bank[] {
	if (model !== 'compact') return viewsForModel(model).flatMap((v) => v.banks)
	return Object.values(COMPACT_MODE_BANKS).flatMap((ids) => ids.flatMap((id) => (id === null ? [] : [compactBank(id)])))
}

function randomAction(rng: Rng, s: Scenario): Action {
	const banks = physicalBanks(s.model)
	const r = rng.next()
	const ids = layoutIds(s.model, s.raw)
	if (r < 0.18)
		return {
			t: 'press',
			bankIndex: s.model === 'compact' ? rng.int(0, 3) : 0,
			column: rng.int(1, 4),
			part: s.model === 'compact' ? 'bu' : rng.pick<ControlPart>(['bu', 'bd']),
			holdMs: rng.pick([20, 100, 400, 900]),
		}
	if (r < 0.3 && s.model === 'compact')
		return { t: 'pageButton', index: rng.int(0, 1), holdMs: rng.pick([20, 100, 400, 700, 1300]) }
	if (r < 0.3) return { t: 'turn', column: rng.int(1, 4), delta: rng.pick([-3, -1, 1, 2, 5]) }
	if (r < 0.4)
		return {
			t: 'view',
			value:
				s.model === 'compact' ? rng.pick(['USER', 'DCA', 'MAIN', 'BUS']) : String(rng.pick(viewCandidates(s, rng))),
		}
	if (r < 0.5) return { t: 'jump', page: rng.pick(pageCandidates(s, rng)) }
	if (r < 0.58) {
		const page = rng.chance(0.6) ? rng.pick(pageCandidates(s, rng)) : rng.int(1, 99)
		return {
			t: 'companionEdit',
			page,
			id: rng.pick(ids),
			button: rng.chance(0.3) ? null : randomButton(rng, page, rng.pick(ids)),
		}
	}
	if (r < 0.61) return { t: 'redraw' }
	if (r < 0.7) {
		const bank = rng.pick(banks)
		const column = rng.int(1, 4)
		const which = rng.int(0, 3)
		const part = rng.pick(bank.parts)
		const base = `${bank.path}/${column}`
		if (which === 0) return { t: 'engineer', path: `${base}/${part}/name`, value: `X${rng.int(1, 99)}` }
		if (which === 1)
			return {
				t: 'engineer',
				path: `${base}/${part}/mode`,
				value: rng.pick(part === 'enc' ? ENGINEER_MODES_ENC : ENGINEER_MODES_BU),
			}
		if (which === 2) return { t: 'engineer', path: `${base}/col`, value: String(rng.int(1, 12)) }
		return { t: 'engineer', path: `${base}/led`, value: String(rng.int(0, 1)) }
	}
	if (r < 0.74) {
		const bank = rng.pick(banks)
		return { t: 'recall', bank: bank.id, values: randomBankValues(rng, bank) }
	}
	if (r < 0.8) return { t: 'config', patch: randomConfigPatch(rng, s) }
	if (r < 0.83) return { t: 'save' }
	if (r < 0.86 && process.env.SOAK_NODROP) return { t: 'wait', ms: 100 }
	if (r < 0.86) return { t: 'drop', ms: rng.pick([500, 3000, 12000, 20000]) }
	if (r < 0.9) return { t: 'settle' }
	return { t: 'wait', ms: rng.pick([5, 50, 300, 1000, 1600, 2500]) }
}

/** Until the plugin has read an edit, which takes 100 ms more while a write of its own may still be on its way */
const EDIT_MS = WIDE ? 150 : 30

/** Longer than a change found only by the 10 s check, and its warning */
const WIDE_SETTLE_MS = 18000

function wideActions(rng: Rng, s: Scenario): Action[] {
	const r = rng.next()
	const wait = (): Action => ({ t: 'wait', ms: rng.pick([1, 3, 10, 40, 150, 600, 1300]) })
	const settled: Action[] = [
		{ t: 'link', up: true },
		{ t: 'releaseAll' },
		{ t: 'settle', ms: WIDE_SETTLE_MS, probe: true },
	]
	if (r < 0.5) {
		const action = randomAction(rng, s)
		if (action.t === 'settle') return settled
		return [action.t === 'jump' ? { ...action, after: 1600 } : action]
	}
	if (r < 0.6)
		return [
			{
				t: 'edge',
				bankIndex: s.model === 'compact' ? rng.int(0, 3) : 0,
				column: rng.int(1, 4),
				part: s.model === 'compact' ? 'bu' : rng.pick<ControlPart>(['bu', 'bd']),
				down: true,
			},
			wait(),
		]
	if (r < 0.65) return [{ t: 'releaseAll' }, wait()]
	if (r < 0.72)
		return [{ t: 'viewNow', value: s.model === 'compact' ? rng.pick(['USER', 'DCA']) : wideView(s, rng) }, wait()]
	if (r < 0.77) return [{ t: 'liveSave', patch: widePatch(rng, s), ms: rng.pick([1, 20, 200, 1600]) }]
	if (r < 0.81) return [{ t: 'snapshot', ...randomSnapshot(rng, s) }, wait()]
	if (r < 0.88) return [{ t: 'link', up: false }, wait()]
	if (r < 0.94) return [{ t: 'link', up: true }, wait()]
	return settled
}

function wideView(s: Scenario, rng: Rng): string {
	return String(rng.pick(viewCandidates(s, rng)))
}

/** Also the settings that restart the connection */
function widePatch(rng: Rng, s: Scenario): Raw {
	if (rng.chance(0.5)) return randomConfigPatch(rng, s)
	if (rng.chance(0.2)) return {}
	if (rng.chance(0.3)) return { midiChannel: rng.int(1, 16) }
	if (s.model === 'compact') return { compactPageButtons: rng.pick(['top', 'bottom', 'none']) }
	const first = rng.int(1, 6)
	return rng.chance(0.5) ? { layers: `${first}-${first + rng.int(0, 2)}` } : { homeLayer: String(rng.int(9, 16)) }
}

function randomSnapshot(rng: Rng, s: Scenario): { values: Record<string, string>; view?: string } {
	const values: Record<string, string> = {}
	for (const bank of physicalBanks(s.model)) Object.assign(values, randomBankValues(rng, bank))
	if (rng.chance(0.5)) return { values }
	return { values, view: s.model === 'compact' ? rng.pick(['USER', 'DCA']) : wideView(s, rng) }
}

function randomSettings(rng: Rng, modePath: string, mode: string): Record<string, string> {
	const settings = settingsOf(mode, (count) => rng.int(0, count - 1))
	return Object.fromEntries(Object.entries(settings).map(([name, value]) => [modePath.replace(/mode$/, name), value]))
}

function randomBankValues(rng: Rng, bank: Bank): Record<string, string> {
	const values: Record<string, string> = {}
	for (let column = 1; column <= 4; column++) {
		const base = `${bank.path}/${column}`
		values[`${base}/col`] = String(rng.int(1, 12))
		values[`${base}/led`] = String(rng.int(0, 1))
		for (const part of bank.parts) {
			const mode = rng.pick(part === 'enc' ? WING_MODES_ENC : WING_MODES_BU)
			values[`${base}/${part}/mode`] = mode
			Object.assign(values, randomSettings(rng, `${base}/${part}/mode`, mode))
			values[`${base}/${part}/name`] = `R${rng.int(1, 99)}`
		}
	}
	return values
}

function viewCandidates(s: Scenario, rng: Rng): number[] {
	const config = parseConnectionConfig(s.raw)
	const chosen = config.views.map(Number)
	return [...chosen, ...(config.homeLayer ? [Number(config.homeLayer)] : []), rng.int(1, 16)]
}

function pageCandidates(s: Scenario, rng: Rng): number[] {
	const config = parseConnectionConfig(s.raw)
	const pages = [rng.int(1, 99), rng.int(1, 99)]
	for (const set of config.sets) pages.push(set.first, set.last, rng.int(set.first, set.last))
	if (config.model === 'compact') {
		const range = config.compactUserPages
		pages.push(range.first, range.last ?? range.first + 3)
	} else {
		pages.push(config.startPage, config.startPage + config.views.length - 1)
	}
	return pages.filter((p) => p >= 1 && p <= 99)
}

function randomConfigPatch(rng: Rng, s: Scenario): Raw {
	const which = rng.int(0, 7)
	if (which <= 1) return { sets: rng.chance(0.3) ? '' : randomSets(rng) }
	if (s.model !== 'compact') return { startPage: rng.int(1, 30) }
	if (which === 2) return { compactWrap: rng.chance(0.5) }
	if (which === 3) return { compactHold: rng.pick(['ends', 'jump', 'none']), compactHoldPages: rng.int(1, 4) }
	if (which === 4) return { compactOnlyUsed: rng.chance(0.5) }
	if (which === 5) return { compactWingPage: rng.chance(0.5) }
	return { compactUserFirstPage: rng.int(1, 20), compactUserLastPage: rng.pick([0, rng.int(1, 25)]) }
}

// ---------------------------------------------------------------------------------------------------------------
// The fake Companion 5.1.3 host
// ---------------------------------------------------------------------------------------------------------------

const EMPTY: Button = { text: '', color: '#000000' }
const PAGE_COUNT = 99
const DRAW_DELAY = 2

class FakeHost {
	page: number
	readonly pages: Record<number, Record<string, Button>>
	readonly canChangePage: boolean
	readonly #writeColors: boolean
	/** The page each held key was pressed on */
	readonly #pressedOn = new Map<string, number>()
	navigator: Navigator | undefined
	rotated = 0
	surface: WingSurface | undefined
	console: WingConsole | undefined
	grid: SurfaceGrid | undefined
	surfaceId: string | undefined
	readonly log: string[] = []
	readonly heldKeys = new Map<string, number>()
	keyDowns = 0
	opened = 0
	refused = 0
	#drawGeneration = 0
	readonly #signal = new AbortController().signal

	constructor(s: Scenario) {
		this.page = s.startPage
		this.pages = structuredClone(s.pages)
		this.canChangePage = s.canChangePage
		this.#writeColors = s.writeColors ?? true
	}

	async open(console_: WingConsole, navigator: Navigator, surfaceId: string): Promise<void> {
		if (this.surface) {
			// Companion refuses a second surface with the same id while the first is open
			this.refused++
			this.log.push(`refused ${surfaceId}`)
			return
		}
		const config = console_.config
		const grid = createGrid(config.model, { grid: config.compactGrid, pageButtons: config.compactPageButtons })
		// Assigned once, below: the context closes over it
		// eslint-disable-next-line prefer-const
		let surface: WingSurface | undefined
		const context: SurfaceContext = {
			isLocked: false,
			capabilities: { supportsNonSquareButtons: undefined, supportsLeds: undefined },
			disconnect: () => {
				setTimeout(() => {
					if (this.surface === surface) this.close().catch((e) => errors.push(`close: ${e}`))
				}, 0)
			},
			keyDownById: (id) => {
				this.log.push(`down ${id} at ${Date.now()}`)
				this.keyDowns++
				this.heldKeys.set(id, (this.heldKeys.get(id) ?? 0) + 1)
				this.#pressedOn.set(id, this.page)
				this.#drawSoon(this.page, id)
			},
			keyUpById: (id) => {
				this.log.push(`up ${id} at ${Date.now()}`)
				const n = (this.heldKeys.get(id) ?? 0) - 1
				if (n <= 0) this.heldKeys.delete(id)
				else this.heldKeys.set(id, n)
				const page = this.#pressedOn.get(id)
				this.#pressedOn.delete(id)
				if (page !== undefined) this.#drawSoon(page, id)
			},
			keyDownUpById: () => {},
			rotateLeftById: () => {},
			rotateRightById: () => {},
			rotateById: (_id, delta) => {
				this.rotated += delta
			},
			changePage: (forward) => {
				if (surface !== this.surface) return
				this.log.push(`${forward ? 'page+' : 'page-'} ${this.page} at ${Date.now()}`)
				if (!this.canChangePage) return
				this.page = forward ? (this.page % PAGE_COUNT) + 1 : ((this.page + PAGE_COUNT - 2) % PAGE_COUNT) + 1
				this.drawAll()
			},
			sendVariableValue: () => {},
		}
		surface = new WingSurface(surfaceId, 'WING', console_, navigator, grid, context)
		this.surface = surface
		this.console = console_
		this.navigator = navigator
		this.grid = grid
		this.surfaceId = surfaceId
		this.opened++
		await surface.init()
		if (this.surface !== surface) return
		await surface.updateConfig({ writeColors: this.#writeColors })
		await surface.ready()
		this.drawAll()
	}

	async close(): Promise<void> {
		const surface = this.surface
		this.surface = undefined
		this.console = undefined
		this.navigator = undefined
		this.heldKeys.clear()
		this.#pressedOn.clear()
		await surface?.close()
	}

	button(page: number, id: string): Button {
		return this.pages[page]?.[id] ?? EMPTY
	}

	/** Draw every control of the current page, a little later (over the host's IPC), in layout order */
	drawAll(): void {
		const surface = this.surface
		const grid = this.grid
		if (!surface || !grid) return
		const generation = ++this.#drawGeneration
		const page = this.page
		Object.keys(grid.layout.controls).forEach((id, i) => {
			setTimeout(
				() => {
					if (this.surface !== surface || generation !== this.#drawGeneration) return
					this.drawOne(page, id)
				},
				DRAW_DELAY + Math.floor(i / 8),
			)
		})
	}

	/** Companion draws a button again when it is pressed and released, if its page is shown. */
	#drawSoon(page: number, id: string): void {
		const surface = this.surface
		setTimeout(() => {
			if (surface === this.surface && page === this.page) this.drawOne(page, id)
		}, DRAW_DELAY)
	}

	drawOne(page: number, id: string): void {
		const surface = this.surface
		if (!surface) return
		const button = this.button(page, id)
		surface
			.draw(this.#signal, {
				controlId: id,
				pageNumber: page,
				pressed: this.#pressedOn.get(id) === page,
				text: button.text,
				color: button.color,
			})
			.catch((e) => errors.push(`draw: ${e}`))
	}

	jump(page: number): void {
		this.page = page
		this.drawAll()
	}

	edit(page: number, id: string, button: Button | null): void {
		if (button) this.pages[page][id] = button
		else delete this.pages[page][id]
		if (page === this.page && this.surface) setTimeout(() => this.drawOne(page, id), DRAW_DELAY)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------------------------

const errors: string[] = []
const CONNECTION_ID = 'conn-1'
const FUNCTION_SETTING = /\/(?:enc|bu|bd)\/(?!mode$|name$|val$|\$)[^/]+$/
const SETTING = new RegExp(`/(mode|name|col|led)$|${FUNCTION_SETTING.source}`)
const MIDI_MODE = /^MIDICC[P]?$/
const OUR_NAMES = new Set(['PAGE LOCK?', 'SETUP?', 'COMPANION'])
const MAX_SETS_PER_STEP = 1500

export interface Violation {
	key: string
	step: number
	message: string
}

interface RunResult {
	/** The WING's values at the end, after close */
	values: Map<string, string>
	/** How many key downs Companion got */
	keyDowns: number
	/** Every Set the WING got, as `path=value` */
	sets: string[]
	stats: string
	violations: Violation[]
	log: string[]
}

/** The engineer's truth: what each setting would be if the plugin had never touched the WING. */
function settingPaths(values: Map<string, string>): string[] {
	return [...values.keys()].filter((p) => p.startsWith('/$ctl/user/') && SETTING.test(p))
}

export async function run(
	s: Scenario,
	actions: readonly Action[],
	options: { stopAtFirst?: boolean } = {},
): Promise<RunResult> {
	errors.length = 0
	const violations: Violation[] = []
	const log: string[] = []
	const fail = (key: string, step: number, message: string) => {
		if (violations.some((v) => v.key === key)) return
		violations.push({ key, step, message })
	}
	const global_ = globalThis as { SURFACE_LOGGER?: unknown }
	global_.SURFACE_LOGGER = (source: string, level: string, message: string) => {
		if (level === 'error') errors.push(`log error ${source}: ${message}`)
		if (process.env.SOAK_LOG) log.push(`[${Date.now()}] ${level} ${source}: ${message}`)
	}
	const onRejection = (reason: unknown) => errors.push(`unhandled rejection: ${String(reason)}`)
	process.on('unhandledRejection', onRejection)

	const wing = new SimulatedWing(MODEL_STRING[s.model], { ...fakeInitialValues(MODEL_STRING[s.model]), ...s.wing })
	if (process.env.SOAK_WIRE)
		wing.onChange = (path, value, source) => log.push(`[${Date.now()}] wing ${source} ${path}=${value}`)
	wing.echoRemoteSets = s.echoRemoteSets ?? true
	const truth = new Map([...wing.values].filter(([p]) => SETTING.test(p)))
	let raw: Raw = s.raw
	const host = new FakeHost(s)
	const remote = new WingRemoteService({
		linkTo: () => new WingLink(new SimulatedAdapter(wing, { semantics: s.semantics })),
	})
	let latestConsole: WingConsole | undefined
	remote.on('surfacesConnected', (surfaces) => {
		for (const info of surfaces) {
			latestConsole = info.pluginInfo.console
			host
				.open(info.pluginInfo.console, info.pluginInfo.navigator, info.surfaceId)
				.catch((e) => errors.push(`open: ${e}`))
		}
	})
	const configOf = (): ConnectionConfig => parseConnectionConfig(raw)
	/** Banks the plugin may ever touch: chosen in any config so far */
	const touchable = new Set<string>()
	const noteTouchable = () => {
		const c = configOf()
		const views = viewsForModel(s.model).filter((v) => c.views.includes(v.id) || v.id === c.homeLayer)
		for (const v of views) for (const b of v.banks) touchable.add(b.path)
	}
	noteTouchable()
	const physicallyHeld = new Set<string>()
	/** Held while the WING changed the control's mode, after which its release is no longer reported */
	const heldThroughRecall = new Set<string>()
	/**
	 * Settings changed where the plugin cannot tell: an LED while it blinked, or anything over a cut link, which a
	 * give-back or a stop may overwrite before it is read
	 */
	const uncertain = new Set<string>()
	/** Until writes lost over a cut link have been sent again, over whatever was changed since the link is back */
	let resentBy = -Infinity
	/** Pressed over a cut link, which turns the button's light off unseen */
	const pressedUnseen = new Set<string>()

	const advance = async (ms: number) => {
		if (process.env.SOAK_DEBUG) process.stderr.write(`advance ${ms} at ${Date.now()} timers=${vi.getTimerCount()}\n`)
		await vi.advanceTimersByTimeAsync(ms)
	}
	/** Await something that itself waits on timers, while time runs */
	const during = async <T>(promise: Promise<T>): Promise<T> => {
		let done = false
		const p = promise.finally(() => (done = true))
		for (let i = 0; !done && i < 10000; i++) await vi.advanceTimersByTimeAsync(10)
		return p
	}
	const setsSince = (from: number) => wing.received.slice(from).filter((m) => m.args.length > 0)

	await during(remote.startConnections([{ connectionId: CONNECTION_ID, config: raw }]))
	await advance(3000)

	const activeBanks = () => {
		const c = host.console
		const index = c?.activeView
		if (!c || index === null || index === undefined) return undefined
		return c.views[index]?.banks
	}
	/** Physical banks the WING shows now, by its own state */
	const shownBanks = () => {
		if (s.model === 'compact') {
			const mode = wing.values.get('/$ctl/cfg/cscmode') ?? ''
			return (COMPACT_MODE_BANKS[mode] ?? []).map((id) => (id === null ? undefined : compactBank(id)))
		}
		const sel = wing.values.get('/$ctl/user/sel')
		return viewsForModel(s.model).find((v) => v.id === String(Number(sel)))?.banks ?? []
	}

	const press = async (path: string, holdMs: number) => {
		const mode = wing.values.get(`${path}/mode`) ?? ''
		if (!/^MIDI/.test(mode)) {
			await advance(holdMs)
			return
		}
		physicallyHeld.add(path)
		if (wing.silent) pressedUnseen.add(path)
		wing.press(path)
		await advance(holdMs)
		if (wing.silent) pressedUnseen.add(path)
		physicallyHeld.delete(path)
		wing.release(path)
	}

	const checkStep = (step: number, setsBefore: number) => {
		for (const e of errors) fail(`error:${e.slice(0, 60)}`, step, e)
		errors.length = 0
		const sets = setsSince(setsBefore)
		if (sets.length > MAX_SETS_PER_STEP) fail('writes-per-step', step, `${sets.length} sets in one step`)
		for (const m of sets) {
			if (s.canChangePage && m.address.endsWith('/name') && m.args[0]?.value === 'PAGE LOCK?')
				fail('false-page-lock', step, `PAGE LOCK? shown on ${m.address} although page changes are allowed`)
			const bankPath = m.address.split('/').slice(0, 4).join('/')
			if (m.address.startsWith('/$ctl/user/') && !touchable.has(bankPath) && m.address !== '/$ctl/user/sel')
				fail(`untouchable-write:${bankPath}`, step, `write to a bank never chosen: ${m.address} = ${m.args[0]?.value}`)
		}
	}

	/** The strong invariants, once nothing has happened for a while */
	const checkSettled = (step: number) => {
		// What was given back over a cut link arrives once the WING answers again
		if (wing.silent) return
		const c = configOf()
		// Untaken parts and columns hold the engineer's values
		const taken = latestConsole?.controls.claimedPaths ?? []
		for (const path of settingPaths(wing.values)) {
			const parts = path.split('/')
			const owner = parts.slice(0, parts.length === 7 ? 6 : 5).join('/')
			const ours = taken.some((p) => p === owner || p.startsWith(`${owner}/`))
			if (ours) continue
			if (wing.values.get(path) !== truth.get(path) && !uncertain.has(path))
				fail(
					`untaken-changed:${path.replace(/\/\d\//, '/N/').replace(/user\/[^/]+/, 'user/B')}`,
					step,
					`${path} is ${wing.values.get(path)}, the engineer's value is ${truth.get(path)} (not taken over)`,
				)
		}
		// Nothing of a bank never chosen is in our mode
		for (const path of settingPaths(wing.values)) {
			if (!path.endsWith('/mode')) continue
			const bankPath = path.split('/').slice(0, 4).join('/')
			if (
				!touchable.has(bankPath) &&
				MIDI_MODE.test(wing.values.get(path) ?? '') &&
				wing.values.get(path) !== truth.get(path)
			)
				fail('untouchable-taken', step, `${path} is ours, but its bank was never chosen`)
		}
		const surface = host.surface
		const console_ = host.console
		if (!surface || !console_ || wing.silent) return
		// Companion holds no key that is not held on the WING
		if (physicallyHeld.size === 0 && host.heldKeys.size > 0)
			fail('stuck-key', step, `Companion still holds ${[...host.heldKeys.keys()].join(', ')}`)
		// A control still ours and held on the WING is held in Companion
		const heldOurs = [...physicallyHeld].filter(
			(path) => !heldThroughRecall.has(path) && MIDI_MODE.test(wing.values.get(`${path}/mode`) ?? ''),
		)
		if (heldOurs.length > 0 && host.heldKeys.size === 0)
			fail('released-while-held', step, `Companion released ${heldOurs.join(', ')}, still held on the WING`)
		const banks = activeBanks()
		const shown = shownBanks()
		if (!banks || shown.length === 0 || (banks[0] !== undefined && shown[0]?.id !== banks[0].id)) return
		const grid = host.grid!
		const pageButtonKeys = new Set(grid.pageButtons.map((b) => `${b.bankIndex}/${b.column}`))
		// Page agreement: Companion's page holds the view shown
		if (s.canChangePage) {
			const ok = pageFits(c, console_, host.page)
			if (!ok)
				fail(
					`page-mismatch`,
					step,
					`Companion is on page ${host.page}, which is not a page of view ${console_.views[console_.activeView!]?.id} (${JSON.stringify(c.sets)})`,
				)
		}
		// Labels of taken controls are Companion's current draw
		banks.forEach((bank, bankIndex) => {
			for (let column = 1; column <= 4; column++) {
				const base = `${bank.path}/${column}`
				for (const part of bank.parts) {
					const mode = wing.values.get(`${base}/${part}/mode`) ?? ''
					// The engineer may use our modes too
					if (!MIDI_MODE.test(mode) || !taken.includes(`${base}/${part}`)) continue
					const name = wing.shownName(`${base}/${part}`)
					if (part === 'bu' && pageButtonKeys.has(`${bankIndex}/${column}`)) {
						const led = wing.values.get(`${base}/led`)
						if (led !== '0') fail('page-button-led', step, `page button ${base} LED is ${led} while not held`)
						continue
					}
					const id = grid.idFor({ bankIndex, column, part })
					if (!id) continue
					const want = toWingName(host.button(host.page, id).text)
					// On the set menu, its buttons show the sets instead
					if (name !== want && menuLabels(c, bank.id, bankIndex, column, part).includes(name)) continue
					if (name !== want)
						fail(
							`label-mismatch`,
							step,
							`${base}/${part} shows "${name}", Companion page ${host.page} ${id} draws "${want}"`,
						)
				}
			}
		})
	}

	/** Every control Companion uses is claimed, no other is, and each claimed one shows Companion's colour and light */
	const checkClaims = (step: number) => {
		const navigator = host.navigator
		const view = host.console?.activeView
		const banks = activeBanks()
		if (!navigator || !banks || view === null || view === undefined || wing.silent) return
		if (shownBanks()[0]?.id !== banks[0]?.id || navigator.isGivenBack(view)) return
		const c = configOf()
		const claimed = new Set(host.console!.controls.claimedPaths)
		const takesAll = c.model === 'compact' && !c.compactOnlyUsed
		banks.forEach((bank, bankIndex) => {
			for (let column = 1; column <= 4; column++) {
				const base = `${bank.path}/${column}`
				const drawn = bank.parts.flatMap((part) => {
					const id = host.grid!.idFor({ bankIndex, column, part })
					return id ? [{ part, button: host.button(host.page, id) }] : []
				})
				for (const { part, button } of drawn) {
					const path = `${base}/${part}`
					const want = takesAll || isUsedDisplay(button)
					if (claimed.has(path) !== want)
						fail(want ? 'used-not-claimed' : 'empty-claimed', step, `${path} ${JSON.stringify(button)}`)
					if (!claimed.has(path)) continue
					const mode = wing.values.get(`${path}/mode`) ?? ''
					if (!MIDI_MODE.test(mode)) fail('claimed-not-ours', step, `${path} is claimed, but in mode ${mode}`)
					const lit = toWingColor(button.color).on
					if (part !== 'enc' && !pressedUnseen.has(path) && wing.ledLit(path) !== lit)
						fail('light-mismatch', step, `${path} is ${lit ? 'not lit' : 'lit'}, Companion draws ${button.color}`)
				}
				const source = colorSource(drawn.filter((d) => claimed.has(`${base}/${d.part}`)).map((d) => d.part))
				const button = drawn.find((d) => d.part === source)?.button
				const col = wing.values.get(`${base}/col`)
				if (button && (s.writeColors ?? true) && col !== String(toWingColor(button.color).index))
					fail('colour-mismatch', step, `${base} has col ${col}, Companion draws ${button.color}`)
			}
		})
	}

	const probe = async (step: number) => {
		const banks = activeBanks()
		const view = host.console?.activeView
		if (!banks || shownBanks()[0]?.id !== banks[0]?.id || host.navigator?.isGivenBack(view!) || wing.silent) return
		const claimed = new Set(host.console!.controls.claimedPaths)
		for (const [bankIndex, bank] of banks.entries()) {
			for (let column = 1; column <= 4; column++) {
				for (const part of bank.parts) {
					const path = `${bank.path}/${column}/${part}`
					const id = host.grid?.idFor({ bankIndex, column, part })
					if (!id || !claimed.has(path)) continue
					if (part === 'enc') {
						// What was turned over a cut link counts with the next turn
						wing.consoleSet(`${path}/val`, Number(wing.values.get(`${path}/val`) ?? 64) + 1)
						await advance(60)
						const before = host.rotated
						wing.consoleSet(`${path}/val`, Number(wing.values.get(`${path}/val`) ?? 64) + 2)
						await advance(60)
						if (host.rotated !== before + 2) fail('turn-lost', step, `${path}: ${host.rotated - before} steps, not 2`)
						continue
					}
					const before = host.keyDowns
					wing.press(path)
					await advance(60)
					if (host.keyDowns !== before + 1 || !host.heldKeys.has(id)) fail('press-lost', step, `${path} (${id})`)
					wing.release(path)
					await advance(60)
					if (host.heldKeys.size > 0) fail('release-lost', step, `${path} (${id})`)
				}
			}
		}
	}

	const release = (path: string) => {
		if (physicallyHeld.has(path) && wing.silent) pressedUnseen.add(path)
		physicallyHeld.delete(path)
		heldThroughRecall.delete(path)
		if (/^MIDI/.test(wing.values.get(`${path}/mode`) ?? '')) wing.release(path)
	}

	const engineerSets = (values: Record<string, string>) => {
		for (const [path, value] of Object.entries(values)) {
			// Setting what the WING already shows changes nothing, so the plugin may keep it or the value before
			if (wing.values.get(path) !== value) {
				truth.set(path, value)
				uncertain.delete(path)
				if (wing.silent || Date.now() < resentBy || (path.endsWith('/led') && isWarning(path.replace(/\/led$/, ''))))
					uncertain.add(path)
				const control = path.replace(/\/mode$/, '')
				if (physicallyHeld.has(control)) heldThroughRecall.add(control)
			} else if (truth.get(path) !== value) uncertain.add(path)
			const modeChanges = path.endsWith('/mode') && wing.values.get(path) !== value
			wing.consoleSet(path, consoleValue(path, value))
			if (modeChanges) followMode(path)
		}
	}
	/** The WING shows what its shared storage holds for the settings of the new mode. */
	const followMode = (modePath: string) => {
		const prefix = modePath.replace(/mode$/, '')
		for (const path of [...truth.keys()]) if (path.startsWith(prefix) && FUNCTION_SETTING.test(path)) truth.delete(path)
		for (const [path, value] of wing.values) {
			if (!path.startsWith(prefix) || !FUNCTION_SETTING.test(path)) continue
			truth.set(path, value)
			if (uncertain.has(modePath)) uncertain.add(path)
			else uncertain.delete(path)
		}
	}
	const isWarning = (column: string) =>
		['enc', 'bu', 'bd'].some((part) => OUR_NAMES.has(wing.values.get(`${column}/${part}/name`) ?? ''))
	const selectView = (value: string) =>
		wing.consoleSet(s.model === 'compact' ? '/$ctl/cfg/cscmode' : '/$ctl/user/sel', value)

	/** A stop over a cut link cannot restore, and nothing remembers the originals for the next start. */
	const setLink = (up: boolean) => {
		if (up && wing.silent) {
			resentBy = Date.now() + 1100
			// A short cut shows no sign, and an LED write lost in it cannot be told from an edit
			for (const path of truth.keys()) if (path.endsWith('/led')) uncertain.add(path)
		}
		wing.silent = !up
	}
	const linkBack = async () => {
		if (!wing.silent) return
		setLink(true)
		await advance(3000)
	}

	let step = 0
	for (const action of actions) {
		step++
		const before = wing.received.length
		if (process.env.SOAK_TRACE) log.push(`${step} ${JSON.stringify(action)} page=${host.page}`)
		switch (action.t) {
			case 'wait':
				await advance(action.ms)
				break
			case 'press': {
				const bank = shownBanks()[action.bankIndex]
				if (bank) await press(`${bank.path}/${action.column}/${action.part}`, action.holdMs)
				else await advance(action.holdMs)
				break
			}
			case 'pageButton': {
				const button = host.grid?.pageButtons[action.index]
				const bank = button && shownBanks()[button.bankIndex]
				if (bank && button) await press(`${bank.path}/${button.column}/bu`, action.holdMs)
				else await advance(action.holdMs)
				await advance(1600)
				break
			}
			case 'turn': {
				const bank = shownBanks()[0]
				const path = bank && `${bank.path}/${action.column}/enc`
				if (path && MIDI_MODE.test(wing.values.get(`${path}/mode`) ?? '')) {
					const value = Number(wing.values.get(`${path}/val`) ?? 64)
					wing.consoleSet(`${path}/val`, Math.max(0, Math.min(127, value + action.delta)))
				}
				await advance(20)
				break
			}
			case 'view':
				selectView(action.value)
				await advance(1600)
				break
			case 'viewNow':
				selectView(action.value)
				break
			case 'jump':
				if (action.after) await advance(action.after)
				host.jump(action.page)
				// Past the 1.5 s settle: a jump inside it is a known, reported problem
				await advance(1600)
				break
			case 'companionEdit':
				host.edit(action.page, action.id, action.button)
				await advance(30)
				break
			case 'redraw':
				host.drawAll()
				await advance(30)
				break
			case 'engineer':
				engineerSets({ [action.path]: action.value })
				await advance(EDIT_MS)
				break
			case 'recall':
				engineerSets(action.values)
				await advance(EDIT_MS)
				break
			case 'snapshot':
				engineerSets(action.values)
				await advance(EDIT_MS)
				if (action.view !== undefined) selectView(action.view)
				break
			case 'releaseAll':
				for (const path of [...physicallyHeld]) release(path)
				await advance(20)
				break
			case 'liveSave': {
				await linkBack()
				raw = { ...raw, ...action.patch }
				noteTouchable()
				const stopped = remote.stopConnections([CONNECTION_ID])
				await during(remote.startConnections([{ connectionId: CONNECTION_ID, config: raw }]))
				await during(stopped)
				await advance(action.ms)
				break
			}
			case 'config':
				raw = { ...raw, ...action.patch }
				noteTouchable()
				await during(remote.startConnections([{ connectionId: CONNECTION_ID, config: raw }]))
				await advance(1600)
				break
			case 'save':
				await linkBack()
				// Companion stops the connection and starts it again on every Save
				await during(remote.stopConnections([CONNECTION_ID]))
				await during(remote.startConnections([{ connectionId: CONNECTION_ID, config: raw }]))
				await advance(1600)
				break
			case 'edge': {
				const bank = shownBanks()[action.bankIndex]
				const path = bank && `${bank.path}/${action.column}/${action.part}`
				// The WING reports a press only while the control is in a MIDI mode
				if (path && !action.down) release(path)
				else if (path && /^MIDI/.test(wing.values.get(`${path}/mode`) ?? '')) {
					physicallyHeld.add(path)
					if (wing.silent) pressedUnseen.add(path)
					wing.press(path)
				}
				await advance(20)
				break
			}
			case 'link':
				setLink(action.up)
				break
			case 'drop':
				setLink(false)
				await advance(action.ms)
				setLink(true)
				await advance(3500)
				break
			case 'settle': {
				await advance(action.ms ?? 9000)
				const quietFrom = wing.received.length
				await advance(2500)
				checkStep(step, before)
				const late = setsSince(quietFrom).filter((m) => !m.address.endsWith('/val'))
				if (late.length > 0)
					fail(
						'not-quiet',
						step,
						`${late.length} sets after 7 s without input: ${late
							.slice(0, 4)
							.map((m) => `${m.address}=${m.args[0]?.value}`)
							.join(', ')}`,
					)
				checkSettled(step)
				if (!action.probe) break
				checkClaims(step)
				await probe(step)
				await advance(400)
				checkClaims(step)
				break
			}
		}
		if (action.t !== 'settle') checkStep(step, before)
		if (options.stopAtFirst && violations.length > 0) break
	}

	// The end: settle, check, then close the connection
	step++
	const endFrom = wing.received.length
	await advance(WIDE ? WIDE_SETTLE_MS : 9000)
	checkStep(step, endFrom)
	checkSettled(step)
	const restoring = configOf().restoreOnClose && !wing.silent
	const closeFrom = wing.received.length
	await during(remote.stopConnections([CONNECTION_ID]))
	await advance(2000)
	checkStep(step, closeFrom)
	if (host.surface) fail('surface-open-after-close', step, 'the surface is still open after the connection stopped')
	await during(host.close())
	await advance(2000)
	if (restoring) {
		for (const path of settingPaths(wing.values)) {
			const value = wing.values.get(path)
			if (value !== truth.get(path) && !uncertain.has(path))
				fail(
					`not-restored:${path.split('/').slice(-1)[0]}`,
					step,
					`after close ${path} is ${value}, the engineer's value is ${truth.get(path)}`,
				)
			if (path.endsWith('/name') && OUR_NAMES.has(value ?? '') && value !== truth.get(path))
				fail('warning-left', step, `${path} still shows ${value} after close`)
		}
	}
	const timers = vi.getTimerCount()
	if (timers > 0) fail('timers-after-close', step, `${timers} timers still pending after close`)
	process.off('unhandledRejection', onRejection)
	for (const e of errors) fail(`error:${e.slice(0, 60)}`, step, e)
	delete global_.SURFACE_LOGGER
	return {
		values: new Map(wing.values),
		keyDowns: host.keyDowns,
		sets: wing.received.filter((m) => m.args.length > 0).map((m) => `${m.address}=${m.args[0].value}`),
		violations,
		log: [...log, ...host.log.slice(-Number(process.env.SOAK_HOSTLOG ?? 40))],
		stats: `opened=${host.opened} refused=${host.refused} sets=${wing.received.filter((m) => m.args.length > 0).length} pageSteps=${host.log.length}`,
	}
}

// A Get reply also starts with the ascii text, so a text event for a number could pass for one
function consoleValue(path: string, value: string): string | number {
	return /\/(col|led)$/.test(path) ? Number(value) : value
}

/** With any set current, as the WING and Rack menu inverts the current set's label */
function menuLabels(c: ConnectionConfig, bankId: string, bankIndex: number, column: number, part: ControlPart) {
	const onMenu = c.model === 'compact' ? bankId.startsWith('U') : bankId === c.homeLayer
	if (!hasSetMenu(c) || !onMenu) return []
	const names = setNames(c)
	return names.flatMap((_, current) => {
		const button = setMenuOf(c)
			.buttons(names, current)
			.find((b) => b.bankIndex === bankIndex && b.column === column && b.part === part)
		return button ? [toWingName(button.display.text)] : []
	})
}

function pageFits(c: ConnectionConfig, console_: WingConsole, page: number): boolean {
	const index = console_.activeView
	if (index === null) return true
	const view = console_.views[index]
	if (c.model === 'compact') {
		const ranges = [c.compactUserPages, ...c.sets.map((a) => ({ first: a.first, last: a.last }))]
		return ranges.some((r) => r && page >= r.first && (r.last === null || page <= Math.max(r.first, r.last)))
	}
	if (view.id === c.homeLayer) return true
	const n = c.views.indexOf(view.id)
	if (c.sets.length === 0) return c.startPage + n > PAGE_COUNT || page === c.startPage + n
	// A layer with no page in the current set (which the harness cannot see) is left on any page
	if (c.sets.some((a) => a.first + n > a.last)) return true
	return c.sets.some((a) => page === a.first + n)
}

// ---------------------------------------------------------------------------------------------------------------
// Shrinking
// ---------------------------------------------------------------------------------------------------------------

async function fails(s: Scenario, actions: readonly Action[], key: string): Promise<boolean> {
	const result = await run(s, actions, { stopAtFirst: false })
	return result.violations.some((v) => v.key === key)
}

export async function shrink(s: Scenario, actions: Action[], key: string, budget = 150): Promise<Action[]> {
	let current = actions
	let chunk = Math.max(1, Math.floor(current.length / 2))
	while (chunk >= 1 && budget > 0) {
		let removed = false
		for (let i = 0; i < current.length && budget > 0;) {
			const candidate = [...current.slice(0, i), ...current.slice(i + chunk)]
			budget--
			if (await fails(s, candidate, key)) {
				current = candidate
				removed = true
			} else i += chunk
		}
		if (!removed) chunk = Math.floor(chunk / 2)
	}
	return shrinkValues(s, current, key)
}

/** Leaves out the columns of a recall or snapshot the failure does not need. */
async function shrinkValues(s: Scenario, actions: Action[], key: string): Promise<Action[]> {
	const current = [...actions]
	for (const [i, action] of actions.entries()) {
		if (action.t !== 'recall' && action.t !== 'snapshot') continue
		let values = action.values
		for (const depth of [5, 6, 7]) {
			const prefixOf = (path: string) => path.split('/').slice(0, depth).join('/')
			for (const prefix of new Set(Object.keys(values).map(prefixOf))) {
				const fewer = Object.fromEntries(Object.entries(values).filter(([path]) => prefixOf(path) !== prefix))
				const candidate = current.with(i, { ...action, values: fewer })
				if (!(await fails(s, candidate, key))) continue
				values = fewer
				current[i] = candidate[i]
			}
		}
	}
	return current
}

// ---------------------------------------------------------------------------------------------------------------
// The test
// ---------------------------------------------------------------------------------------------------------------

const scenarioFrom = (rng: Rng) => (WIDE ? wideScenario(rng) : randomScenario(rng))

// Random seeds only on request: they also find issues not fixed yet
describe.runIf(process.env.SOAK_SEED || process.env.SOAK_SEEDS || process.env.SOAK_ACTIONS)('soak', () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	if (process.env.SOAK_ACTIONS)
		it('replay', async () => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
			const scenario = scenarioFrom(new Rng(Number(process.env.SOAK_SEED)))
			const result = await run(scenario, JSON.parse(process.env.SOAK_ACTIONS!))
			console.log(
				result.violations.map((v) => `[${v.key}] ${v.step} ${v.message}`).join('\n') +
					'\n' +
					result.log.join('\n') +
					'\n' +
					result.stats,
			)
		})

	const seeds = process.env.SOAK_SEED
		? [Number(process.env.SOAK_SEED)]
		: Array.from({ length: Number(process.env.SOAK_SEEDS ?? 5) }, (_, i) => Number(process.env.SOAK_FIRST ?? 1000) + i)
	const steps = Number(process.env.SOAK_STEPS ?? 120)

	for (const seed of seeds) {
		it(`seed ${seed}`, async () => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
			const rng = new Rng(seed)
			const scenario = scenarioFrom(rng)
			const actions = WIDE
				? Array.from({ length: steps }, () => wideActions(rng, scenario)).flat()
				: Array.from({ length: steps }, () => randomAction(rng, scenario))
			if (WIDE) actions.push({ t: 'link', up: true }, { t: 'releaseAll' })
			actions.push(WIDE ? { t: 'settle', ms: WIDE_SETTLE_MS, probe: true } : { t: 'settle' })
			const result = await run(scenario, actions)
			if (result.violations.length > 0) {
				const lines = [
					`SEED ${seed} (${scenario.model}) ${JSON.stringify(scenario.raw)} canChangePage=${scenario.canChangePage} startPage=${scenario.startPage}`,
				]
				for (const v of result.violations) {
					lines.push(`  [${v.key}] step ${v.step}: ${v.message}`)
					if (process.env.SOAK_SHRINK && new RegExp(process.env.SOAK_SHRINK_KEYS ?? '.').test(v.key)) {
						const minimal = await shrink(scenario, actions.slice(0, v.step), v.key)
						lines.push(`    minimal (${minimal.length}): ${JSON.stringify(minimal)}`)
					}
				}
				console.log(lines.join('\n'))
				if (process.env.SOAK_LOG || process.env.SOAK_TRACE) console.log(result.log.join('\n'))
			} else console.log(`SEED ${seed} (${scenario.model}) ok: ${result.stats}`)
			expect(result.violations.map((v) => `${v.key}: ${v.message}`)).toEqual([])
		}, 600000)
	}
})

// ---------------------------------------------------------------------------------------------------------------
// Shrunk failures, as small deterministic tests
// ---------------------------------------------------------------------------------------------------------------

/** A hand-written scenario: every setting at its default unless given, Companion on `startPage`. */
function scenarioOf(model: Model, raw: Raw, pages: Scenario['pages'], extra: Partial<Scenario> = {}): Scenario {
	return {
		model,
		raw: { ...defaultConnectionOptions(), eventSource: 'native', model, address: '127.0.0.1', ...raw },
		wing: {},
		pages,
		startPage: 1,
		canChangePage: true,
		...extra,
	}
}

const messages = (violations: Violation[]) => violations.map((v) => `${v.key}: ${v.message}`)
const fakeTime = () =>
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
const RED = '#ff0000'

describe('soak: network blips', () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it('the setup warning ends during a network blip: the column is given back once the WING answers again', async () => {
		fakeTime()
		// A layer that cannot be read: the SETUP? warning on column 1 for 6 s; Companion uses nothing there
		const s = scenarioOf(
			'full',
			{ layers: '1, 1000', homeLayer: '11', startPage: 1 },
			{ 1: {} },
			{
				wing: { '/$ctl/user/sel': '1' },
			},
		)
		const { violations } = await run(s, [
			{ t: 'wait', ms: 2500 },
			{ t: 'link', up: false },
			{ t: 'wait', ms: 1500 },
			{ t: 'link', up: true },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it("a label write lost in a blip between keep-alives: the check writes it again, and keeps the engineer's original", async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'A', color: RED } } },
			{
				wing: { '/$ctl/user/sel': '1', '/$ctl/user/1/1/bu/name': 'Engineer' },
			},
		)
		const { violations } = await run(s, [
			{ t: 'settle' },
			{ t: 'link', up: false },
			{ t: 'companionEdit', page: 1, id: 'bu-1', button: { text: 'B', color: RED } },
			{ t: 'wait', ms: 200 },
			{ t: 'link', up: true },
			{ t: 'settle' },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it('a release lost in a network blip still releases the Companion key', async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Go', color: RED } } },
			{
				wing: { '/$ctl/user/sel': '1' },
			},
		)
		const { violations } = await run(s, [
			{ t: 'settle' },
			{ t: 'press', bankIndex: 0, column: 1, part: 'bu', holdMs: 100 },
			{ t: 'link', up: false },
			{ t: 'wait', ms: 2000 },
			{ t: 'link', up: true },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})
})

describe('soak findings', () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it('F1: a WING that reports our own Sets: taking a button over does not press it in Companion', async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Go', color: RED } } },
			{ wing: { '/$ctl/user/sel': '1' } },
		)
		const { violations } = await run(s, [{ t: 'settle' }])
		expect(messages(violations)).toEqual([])
	})

	it('F1: a WING that reports our own Sets: a press right after a take-back still reaches Companion', async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Go', color: RED } } },
			{ wing: { '/$ctl/user/sel': '1' } },
		)
		const { violations, keyDowns } = await run(s, [
			{ t: 'settle' },
			{ t: 'engineer', path: '/$ctl/user/1/1/bu/mode', value: 'SOF' },
			{ t: 'wait', ms: 400 },
			{ t: 'press', bankIndex: 0, column: 1, part: 'bu', holdMs: 100 },
			{ t: 'press', bankIndex: 0, column: 1, part: 'bu', holdMs: 100 },
		])
		expect(keyDowns).toBe(2)
		expect(messages(violations)).toEqual([])
	})

	it('F2:the setup warning ends during a network blip: the column is given back, at the latest on close', async () => {
		fakeTime()
		// A layer that cannot be read: the SETUP? warning on column 1 for 6 s; Companion uses nothing there
		const s = scenarioOf(
			'full',
			{ layers: '1, 1000', homeLayer: '11', startPage: 1 },
			{ 1: {} },
			{
				wing: { '/$ctl/user/sel': '1' },
			},
		)
		const { violations } = await run(s, [
			{ t: 'wait', ms: 2500 },
			{ t: 'link', up: false },
			{ t: 'wait', ms: 1500 },
			{ t: 'link', up: true },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it("F3: a label write lost in a network blip keeps the engineer's original", async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'A', color: RED } } },
			{
				wing: { '/$ctl/user/sel': '1', '/$ctl/user/1/1/bu/name': 'Engineer' },
			},
		)
		const { violations } = await run(s, [
			{ t: 'settle' },
			{ t: 'link', up: false },
			{ t: 'companionEdit', page: 1, id: 'bu-1', button: { text: 'B', color: RED } },
			{ t: 'wait', ms: 500 },
			{ t: 'link', up: true },
			{ t: 'settle' },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it('F4: a button held through one lost keep-alive reply stays held in Companion', async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Go', color: RED } } },
			{
				wing: { '/$ctl/user/sel': '1' },
			},
		)
		const { violations } = await run(s, [
			{ t: 'settle' },
			{ t: 'edge', bankIndex: 0, column: 1, part: 'bu', down: true },
			{ t: 'link', up: false },
			{ t: 'wait', ms: 2000 },
			{ t: 'link', up: true },
			{ t: 'settle' },
			{ t: 'edge', bankIndex: 0, column: 1, part: 'bu', down: false },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it('F4: a release lost in a network blip still releases the Companion button', async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Go', color: RED } } },
			{
				wing: { '/$ctl/user/sel': '1' },
			},
		)
		const { violations } = await run(s, [
			{ t: 'settle' },
			{ t: 'press', bankIndex: 0, column: 1, part: 'bu', holdMs: 100 },
			{ t: 'link', up: false },
			{ t: 'wait', ms: 2000 },
			{ t: 'link', up: true },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it("F5: an engineer's LED change during a warning is kept, and close restores it", async () => {
		fakeTime()
		// A layer that cannot be read: the SETUP? warning on column 1, which Companion also uses
		const s = scenarioOf(
			'full',
			{ layers: '1, 1000', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Go', color: RED } } },
			{
				wing: { '/$ctl/user/sel': '1', '/$ctl/user/1/1/led': '0' },
			},
		)
		const { violations } = await run(s, [
			{ t: 'wait', ms: 380 },
			{ t: 'recall', bank: '1', values: { '/$ctl/user/1/1/led': '1', '/$ctl/user/1/1/col': '10' } },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it("F6: an engineer's name, colour or LED edit on a layer taken over by the start scan survives close", async () => {
		fakeTime()
		// Layer 2 is taken over at the start scan, without labels or colours (it is not shown)
		const s = scenarioOf(
			'full',
			{ layers: '1, 2', startPage: 1 },
			{ 1: { 'bu-1': { text: 'A', color: RED } }, 2: { 'bu-1': { text: 'B', color: RED } } },
			{ wing: { '/$ctl/user/sel': '1', '/$ctl/user/2/1/bu/name': 'Old', '/$ctl/user/2/1/led': '0' } },
		)
		const { violations } = await run(s, [
			{ t: 'settle' },
			{ t: 'engineer', path: '/$ctl/user/2/1/bu/name', value: 'Mine' },
			{ t: 'engineer', path: '/$ctl/user/2/1/led', value: '1' },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it('F7: a button given back while held (its Companion button is cleared) is released in Companion', async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Go', color: RED } } },
			{
				wing: { '/$ctl/user/sel': '1' },
			},
		)
		const { violations } = await run(s, [
			{ t: 'settle' },
			{ t: 'edge', bankIndex: 0, column: 1, part: 'bu', down: true },
			// The press itself (or anything else) empties the button in Companion while it is held
			{ t: 'companionEdit', page: 1, id: 'bu-1', button: null },
			{ t: 'edge', bankIndex: 0, column: 1, part: 'bu', down: false },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it('F7: a button given back while held (an Sets change leaves its layer without a page) is released in Companion', async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1, 2', startPage: 1, homeLayer: '16' },
			{ 1: { 'bu-1': { text: 'One', color: RED } }, 2: { 'bu-1': { text: 'Two', color: RED } } },
			{ wing: { '/$ctl/user/sel': '2' }, startPage: 2 },
		)
		const { violations } = await run(s, [
			{ t: 'settle' },
			{ t: 'edge', bankIndex: 0, column: 1, part: 'bu', down: true },
			{ t: 'config', patch: { sets: '1' } },
			{ t: 'edge', bankIndex: 0, column: 1, part: 'bu', down: false },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it('F7b: the setup warning ends while its column is held: Companion gets the key up', async () => {
		fakeTime()
		// A layer that cannot be read: SETUP? holds column 1 for 6 s although Companion uses nothing there
		const s = scenarioOf(
			'full',
			{ layers: '1, 1000', startPage: 1 },
			{ 1: {} },
			{
				wing: { '/$ctl/user/sel': '1' },
			},
		)
		const { violations } = await run(s, [
			{ t: 'edge', bankIndex: 0, column: 1, part: 'bd', down: true },
			{ t: 'wait', ms: 4000 },
			{ t: 'edge', bankIndex: 0, column: 1, part: 'bd', down: false },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it("F8: page changes not allowed, Companion moves off the page: PAGE LOCK? and the labels of Companion's page", async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Page 1', color: RED } }, 2: { 'bu-1': { text: 'Page 2', color: RED } } },
			{ wing: { '/$ctl/user/sel': '1' }, canChangePage: false },
		)
		const { violations, sets } = await run(s, [
			{ t: 'settle' },
			{ t: 'jump', page: 2 },
			{ t: 'settle' },
			{ t: 'settle' },
		])
		expect(sets).toContain('/$ctl/user/1/1/bu/name=PAGE LOCK?')
		expect(messages(violations)).toEqual([])
	})

	it('F9: the start scan ends on the page it started from: no PAGE LOCK?, and page changes are followed', async () => {
		fakeTime()
		// Scan: page 1 (layer 1, where the connection starts), which is the target
		const s = scenarioOf(
			'full',
			{ layers: '1', homeLayer: '16', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Layer 1', color: RED } } },
			{ wing: { '/$ctl/user/sel': '1' }, startPage: 9 },
		)
		const { violations } = await run(s, [
			{ t: 'wait', ms: 1000 },
			// Companion moves to a page outside every layer (a trigger, another surface): it should be pulled back to 1
			{ t: 'jump', page: 21 },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it("F8b: Compact, page changes not allowed: PAGE LOCK? and the labels of Companion's page", async () => {
		fakeTime()
		const s = scenarioOf(
			'compact',
			{
				compactUserFirstPage: 11,
				compactUserLastPage: 0,
				compactWingPage: false,
				compactPageButtons: 'none',
			},
			{ 11: { b1: { text: 'P11', color: RED } }, 20: { b1: { text: 'P20', color: RED } } },
			{ wing: { '/$ctl/cfg/cscmode': 'USER' }, startPage: 20, canChangePage: false },
		)
		const { violations, sets } = await run(s, [{ t: 'settle' }, { t: 'settle' }])
		expect(sets).toContain('/$ctl/user/U1/1/bu/name=PAGE LOCK?')
		expect(messages(violations)).toEqual([])
	})

	it("F10: a control already in the engineer's own MIDICCP mode gets its label, channel and CC back", async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Go', color: RED } } },
			{
				wing: {
					'/$ctl/user/sel': '1',
					'/$ctl/user/1/1/bu/mode': 'MIDICCP',
					'/$ctl/user/1/1/bu/name': 'DAW PLAY',
					'/$ctl/user/1/1/bu/ch': '3',
					'/$ctl/user/1/1/bu/cc': '20',
				},
			},
		)
		const { violations, values } = await run(s, [{ t: 'settle' }])
		expect([values.get('/$ctl/user/1/1/bu/ch'), values.get('/$ctl/user/1/1/bu/cc')]).toEqual(['3', '20'])
		expect(messages(violations)).toEqual([])
	})

	it('F11: an edit made while the takeover is still reading originals survives close', async () => {
		fakeTime()
		const s = scenarioOf(
			'compact',
			{
				compactWingPage: false,
				compactPageButtons: 'none',
				compactUserFirstPage: 11,
			},
			{ 11: { b1: { text: 'Go', color: RED } } },
			{ wing: { '/$ctl/cfg/cscmode': 'USER', '/$ctl/user/U1/1/bu/mode': 'MIDINP' }, startPage: 11 },
		)
		const { violations } = await run(s, [
			{ t: 'save' },
			// The Save cycle is over for the harness (1.6 s), but the new connection is still claiming
			{ t: 'engineer', path: '/$ctl/user/U2/1/bu/name', value: 'Mine' },
			// Closed within the 10 s check
			{ t: 'wait', ms: 3000 },
		])
		expect(messages(violations)).toEqual([])
	})

	it('F12: two snapshot recalls in quick succession: the button is taken back and works for Companion', async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Go', color: RED } } },
			{ wing: { '/$ctl/user/sel': '1' } },
		)
		// Both snapshots have the engineer's SOF on the button (a snapshot often keeps custom controls as they were)
		const snapshot = (name: string) => ({ '/$ctl/user/1/1/bu/mode': 'SOF', '/$ctl/user/1/1/bu/name': name })
		const { keyDowns } = await run(s, [
			{ t: 'settle' },
			{ t: 'recall', bank: '1', values: snapshot('Snap A') },
			{ t: 'recall', bank: '1', values: snapshot('Snap B') },
			{ t: 'wait', ms: 1000 },
			// Pressed after both take-backs: Companion should get it
			{ t: 'press', bankIndex: 0, column: 1, part: 'bu', holdMs: 100 },
		])
		expect(keyDowns).toBe(1)
	})

	it('F13: page changes not allowed: a Companion edit on the page the surface is stuck on is written', async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1, 2', startPage: 1, homeLayer: '16' },
			{ 1: { 'bu-1': { text: 'One', color: RED } }, 2: { 'bu-1': { text: 'Two', color: RED } } },
			{ wing: { '/$ctl/user/sel': '1' }, canChangePage: false },
		)
		const { violations } = await run(s, [
			{ t: 'view', value: '2' },
			{ t: 'settle' },
			// More than 5 s after the last try to reach the layer's page: this draw starts another try
			{ t: 'companionEdit', page: 1, id: 'bu-1', button: { text: 'Edited', color: RED } },
		])
		expect(messages(violations)).toEqual([])
	})

	it("F14: Compact, an engineer's edit to User mode taken over while the console shows DCA survives close", async () => {
		fakeTime()
		// The Compact takes every control over at connect, but writes labels and colours only once User mode is shown
		const s = scenarioOf(
			'compact',
			{
				compactUserFirstPage: 6,
				compactWingPage: false,
				compactPageButtons: 'none',
				compactOnlyUsed: false,
			},
			{ 6: {} },
			{ wing: { '/$ctl/cfg/cscmode': 'DCA', '/$ctl/user/U3/4/led': '0' }, startPage: 6 },
		)
		const { violations } = await run(s, [
			{ t: 'engineer', path: '/$ctl/user/U3/4/led', value: '1' },
			{ t: 'engineer', path: '/$ctl/user/U3/1/col', value: '11' },
			{ t: 'engineer', path: '/$ctl/user/U3/2/bu/name', value: 'Mine' },
			{ t: 'view', value: 'USER' },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it('F15 (harness): a recall that leaves the LED as Companion set it keeps the original LED', async () => {
		fakeTime()
		// Companion writes the LED off for the empty button, and the recall sets it off again: no change the plugin can see
		const s = scenarioOf(
			'compact',
			{ compactPageButtons: 'none', compactWingPage: false },
			{},
			{ wing: { '/$ctl/cfg/cscmode': 'USER', '/$ctl/user/U4/1/led': '1' }, startPage: 11 },
		)
		const { violations } = await run(s, [
			{
				t: 'recall',
				bank: 'U4',
				values: { '/$ctl/user/U4/1/col': '11', '/$ctl/user/U4/1/led': '0', '/$ctl/user/U4/1/bu/mode': 'MUTE' },
			},
		])
		expect(messages(violations)).toEqual([])
	})

	it("F16: a drop that leaves the take-back warning's LED on: the check writes Companion's LED again and keeps the original", async () => {
		fakeTime()
		// Black: Companion's LED is off, so the blink's last LED on is not Companion's
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Go', color: '#000000' } } },
			{ wing: { '/$ctl/user/sel': '1', '/$ctl/user/1/1/led': '0' } },
		)
		const { violations } = await run(s, [
			{ t: 'settle' },
			{ t: 'recall', bank: '1', values: { '/$ctl/user/1/1/bu/mode': 'TAP' } },
			{ t: 'wait', ms: 100 },
			{ t: 'link', up: false },
			{ t: 'wait', ms: 12000 },
			{ t: 'link', up: true },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})

	it("F16: an engineer's LED change during a drop, with no warning before it, is kept as the original", async () => {
		fakeTime()
		const s = scenarioOf(
			'full',
			{ layers: '1', startPage: 1 },
			{ 1: { 'bu-1': { text: 'Go', color: '#000000' } } },
			{ wing: { '/$ctl/user/sel': '1', '/$ctl/user/1/1/led': '0' } },
		)
		const { violations } = await run(s, [
			{ t: 'settle' },
			{ t: 'link', up: false },
			{ t: 'engineer', path: '/$ctl/user/1/1/led', value: '1' },
			{ t: 'wait', ms: 12000 },
			{ t: 'link', up: true },
			{ t: 'settle' },
		])
		expect(messages(violations)).toEqual([])
	})
})
