import type { OptionsObject, SomeCompanionInputField } from '@companion-surface/base'
import { modelDisplayName, WING_MODELS, WING_NATIVE_PORT, WING_OSC_PORT, type WingModel } from './wing/info.js'
import type { ControlEventSourceKind } from './events/source.js'
import { COMPACT_GRIDS, COMPACT_PAGE_BUTTONS, type CompactGrid, type CompactPageButtons } from './wing/compact.js'
import { viewsForModel } from './wing/banks.js'
import type { PageHold, PageRange } from './page-follower.js'

export type CompactHold = 'ends' | 'jump' | 'none'

/** Settings of one remote connection to a console. */
export interface ConnectionConfig {
	/** The console type this connection is for; a console that reports another model is refused */
	model: WingModel
	address: string
	oscPort: number
	nativePort: number
	/**
	 * The views to use, in layer order: the typed layers `1`..`16` (Full, Rack) or the ticked `U`, `D`, `MM` (Compact).
	 * Only these are claimed.
	 */
	views: string[]
	/** The parts of the typed layer list that are not a layer or a range of layers, as typed; skipped */
	ignoredLayers: string[]
	/** WING and Rack: the Companion page of the first view; the n-th view goes on page (startPage + n - 1) */
	startPage: number
	/** Compact: the pages of each mode, by view id (`U`, `D`, `MM`), whether it is used or not */
	compactPages: Record<string, PageRange>
	/** Compact: whether the page buttons go round from the last page to the first and back; else they stop there */
	compactWrap: boolean
	compactHold: CompactHold
	compactHoldPages: number
	compactGrid: CompactGrid
	/** Compact: the two buttons that flip pages (left = previous, right = next); they are not on the grid */
	compactPageButtons: CompactPageButtons
	/**
	 * Compact: take over only the buttons Companion uses (and the page buttons), as on WING and Rack; else every
	 * button of a used mode
	 */
	compactOnlyUsed: boolean
	compactWingPage: boolean
	eventSource: ControlEventSourceKind
	midiChannel: number
	restoreOnClose: boolean
}

export const DEFAULT_CONNECTION_CONFIG: ConnectionConfig = {
	model: 'full',
	address: '',
	oscPort: WING_OSC_PORT,
	nativePort: WING_NATIVE_PORT,
	views: ['1'],
	ignoredLayers: [],
	startPage: 1,
	compactPages: { U: { first: 1, last: null }, D: { first: 2, last: null }, MM: { first: 3, last: null } },
	compactWrap: true,
	compactHold: 'ends',
	compactHoldPages: 5,
	// 2 wide, as on the console: a Companion page then looks like the buttons in front of the engineer
	compactGrid: '2x8',
	compactPageButtons: 'top',
	compactOnlyUsed: false,
	compactWingPage: false,
	eventSource: 'osc-subscription',
	midiChannel: 16,
	restoreOnClose: true,
}

/** A Compact mode's checkbox and page range fields */
interface ViewCheckbox {
	/** The config field id, kept stable because saved connections use it */
	id: string
	view: string
	/** The mode's name, as on the WING */
	name: string
	/** Only User mode is used by default */
	default: boolean
}

/** The field ids of the Compact's modes, by view id */
const COMPACT_CHECKBOX_IDS: Record<string, string> = { U: 'compactUser', D: 'compactDca', MM: 'compactMain' }

/** One checkbox per Compact mode, in view order. WING and WING Rack type their layers in the Layers field. */
const VIEW_CHECKBOXES: readonly ViewCheckbox[] = viewsForModel('compact').map((v) => ({
	id: COMPACT_CHECKBOX_IDS[v.id],
	view: v.id,
	name: v.label,
	default: v.id === 'U',
}))

const firstPageId = (c: ViewCheckbox) => `${c.id}FirstPage`
const lastPageId = (c: ViewCheckbox) => `${c.id}LastPage`

/** The typed layer list of a new WING or WING Rack connection */
export const DEFAULT_LAYERS = '1'

/** The config that chooses only the first view of a console type, for a newly discovered console. */
export function firstViewChosen(model: WingModel): OptionsObject {
	return model === 'compact' ? { [VIEW_CHECKBOXES[0].id]: true } : { layers: DEFAULT_LAYERS }
}

/** The pages the n-th used view may show: one page per WING or Rack layer, a range per Compact mode. */
export function pageRangeOf(config: ConnectionConfig, view: number): PageRange {
	if (config.model === 'compact') {
		const pages = config.compactPages[config.views[view]] ?? { first: 1, last: null }
		const hold: PageHold = config.compactHold === 'jump' ? { jump: config.compactHoldPages } : config.compactHold
		return { ...pages, wrap: config.compactWrap, hold, ...(hasWingPage(config) ? { wingPage: true } : {}) }
	}
	return { first: config.startPage + view, last: config.startPage + view }
}

/** Without page buttons the WING page could be neither reached nor left, so the setting then does nothing. */
export function hasWingPage(config: ConnectionConfig): boolean {
	return config.model === 'compact' && config.compactWingPage && config.compactPageButtons !== 'none'
}

const IS_COMPACT = `$(options:model) == 'compact'`
const IS_NOT_COMPACT = `$(options:model) != 'compact'`
const IS_ADVANCED = `$(options:showAdvanced)`

export const CONNECTION_CONFIG_FIELDS: SomeCompanionInputField[] = [
	{
		id: 'model',
		type: 'dropdown',
		label: 'Console',
		tooltip: 'The type of console. A console of another type is not used, and nothing is written to it.',
		default: DEFAULT_CONNECTION_CONFIG.model,
		choices: WING_MODELS.map((m) => ({ id: m, label: modelDisplayName(m) })),
	},
	{
		id: 'address',
		type: 'textinput',
		label: 'IP address',
		default: DEFAULT_CONNECTION_CONFIG.address,
	},
	{
		id: 'layers',
		type: 'textinput',
		label: 'Layers',
		tooltip:
			'The user layers to give to Companion, for example 1-4, 9. Their buttons are switched to MIDI CC mode, and their names and colours are overwritten. ' +
			'Other layers keep their own custom controls.',
		default: DEFAULT_LAYERS,
		isVisibleExpression: IS_NOT_COMPACT,
	},
	{
		id: 'compactViewsInfo',
		type: 'static-text',
		label: 'Modes to use',
		value:
			'Tick the modes to give to Companion. Their buttons are switched to MIDI CC mode, and their names and colours are overwritten. ' +
			'Modes that are not ticked keep their own custom controls.',
		isVisibleExpression: IS_COMPACT,
	},
	...VIEW_CHECKBOXES.flatMap((c): SomeCompanionInputField[] => {
		const used = `${IS_COMPACT} && $(options:${c.id})`
		const pages = DEFAULT_CONNECTION_CONFIG.compactPages[c.view]
		return [
			{
				id: c.id,
				type: 'checkbox',
				label: `Use ${c.name} mode`,
				default: c.default,
				isVisibleExpression: IS_COMPACT,
			},
			{
				id: firstPageId(c),
				type: 'number',
				label: 'First page',
				tooltip:
					`The Companion page the surface shows when the WING is switched to ${c.name} mode for the first time. ` +
					`After that, switching to ${c.name} mode goes back to the page last used in it. ` +
					'Allow page changes for the surface in Companion.',
				default: pages.first,
				min: 1,
				max: 999,
				isVisibleExpression: used,
			},
			{
				id: lastPageId(c),
				type: 'number',
				label: 'Last page',
				tooltip:
					`The last Companion page of ${c.name} mode. Paging past it goes back to the first page, and before the first page to this one ` +
					'(unless Wrap around is unticked). ' +
					'0: no limit.',
				default: pages.last ?? 0,
				min: 0,
				max: 999,
				isVisibleExpression: used,
			},
		]
	}),
	{
		id: 'startPage',
		type: 'number',
		label: 'First page',
		tooltip:
			'The Companion page of the lowest layer used; the next layer goes on the page after, and so on. ' +
			'The surface follows the layer selected on the WING, so allow page changes for the surface in Companion.',
		default: DEFAULT_CONNECTION_CONFIG.startPage,
		min: 1,
		max: 999,
		isVisibleExpression: IS_NOT_COMPACT,
	},
	{
		id: 'compactWrap',
		type: 'checkbox',
		label: 'Wrap around',
		tooltip:
			"Page buttons go from a mode's last page to its first, and from its first page to its last (with a last page set). " +
			'Untick to stop at the first and last page: there the button has no label and no light. ' +
			'A page change made in Companion is kept within the same limits.',
		default: DEFAULT_CONNECTION_CONFIG.compactWrap,
		isVisibleExpression: IS_COMPACT,
	},
	{
		id: 'compactHold',
		type: 'dropdown',
		label: 'Hold a page button',
		tooltip:
			'Holding a page button for 0.6 s jumps instead of stepping one page, counted from the page the press started on. ' +
			'Back goes to the first page (or the WING page), forward to the last page; with no last page set, holding ' +
			'forward does nothing. A jump by N pages stops at the first and the last page, even with Wrap around.',
		default: DEFAULT_CONNECTION_CONFIG.compactHold,
		choices: [
			{ id: 'ends', label: 'Jump to the first / last page' },
			{ id: 'jump', label: 'Jump by N pages' },
			{ id: 'none', label: 'Nothing' },
		],
		isVisibleExpression: IS_COMPACT,
	},
	{
		id: 'compactHoldPages',
		type: 'number',
		label: 'Pages per jump',
		default: DEFAULT_CONNECTION_CONFIG.compactHoldPages,
		min: 1,
		max: 999,
		isVisibleExpression: `${IS_COMPACT} && $(options:compactHold) == 'jump'`,
	},
	{
		id: 'compactWingPage',
		type: 'checkbox',
		label: "Start on the WING's own buttons",
		tooltip:
			"Each used mode gets a WING page before its first Companion page. On it, every button keeps the engineer's own " +
			'function, only the page buttons are taken over. The connection starts there, and so does the first visit to ' +
			'a mode. No effect with Page buttons set to None.',
		default: DEFAULT_CONNECTION_CONFIG.compactWingPage,
		isVisibleExpression: IS_COMPACT,
	},
	{
		id: 'compactGrid',
		type: 'dropdown',
		label: 'Button grid',
		tooltip: 'How the WING Compact buttons are laid out in Companion.',
		default: DEFAULT_CONNECTION_CONFIG.compactGrid,
		choices: COMPACT_GRIDS.map((g) => ({ id: g.id, label: g.label })),
		isVisibleExpression: IS_COMPACT,
	},
	{
		id: 'compactPageButtons',
		type: 'dropdown',
		label: 'Page buttons',
		tooltip:
			'Two WING Compact buttons that flip pages: the top or the bottom button of each set. The left one goes to ' +
			"the previous page, the right one to the next, within the mode's pages. They are not on the Companion grid, " +
			'so a page has 14 buttons. In Main/Matrix mode only the top ones exist.',
		default: DEFAULT_CONNECTION_CONFIG.compactPageButtons,
		choices: COMPACT_PAGE_BUTTONS.map((b) => ({ id: b.id, label: b.label })),
		isVisibleExpression: IS_COMPACT,
	},
	{
		id: 'showAdvanced',
		type: 'checkbox',
		label: 'Show advanced settings',
		tooltip:
			'Show how button presses are received, the MIDI channel, restoring on close, which WING Compact buttons are taken over, and the ports.',
		default: false,
	},
	{
		id: 'eventSource',
		type: 'dropdown',
		label: 'Receive presses via',
		tooltip:
			'OSC Subscription: reliable, but the WING allows only one, so turn off the Behringer Wing module connection to this console. ' +
			'Native (experimental): works alongside the Wing module, not yet verified on a real console.',
		default: DEFAULT_CONNECTION_CONFIG.eventSource,
		choices: [
			{ id: 'osc-subscription', label: 'OSC Subscription (exclusive)' },
			{ id: 'native', label: 'Native TCP (experimental)' },
		],
		isVisibleExpression: IS_ADVANCED,
	},
	{
		id: 'midiChannel',
		type: 'number',
		label: 'MIDI channel',
		tooltip: 'The buttons given to Companion also send MIDI on this channel. Pick one nothing listens to.',
		default: DEFAULT_CONNECTION_CONFIG.midiChannel,
		min: 1,
		max: 16,
		isVisibleExpression: IS_ADVANCED,
	},
	{
		id: 'restoreOnClose',
		type: 'checkbox',
		label: 'Restore when closed',
		tooltip: 'Put back the original button settings on the WING when the surface is closed.',
		default: DEFAULT_CONNECTION_CONFIG.restoreOnClose,
		isVisibleExpression: IS_ADVANCED,
	},
	{
		id: 'compactOnlyUsed',
		type: 'checkbox',
		label: 'Take over only used buttons',
		tooltip:
			'Take over only the WING Compact buttons whose Companion button has text or a colour, on the page shown, and ' +
			'the page buttons. The other buttons keep their own function. Unticked, every button of a used mode is ' +
			"Companion's.",
		default: DEFAULT_CONNECTION_CONFIG.compactOnlyUsed,
		isVisibleExpression: `${IS_COMPACT} && ${IS_ADVANCED}`,
	},
	{
		id: 'oscPort',
		type: 'number',
		label: 'OSC port',
		tooltip: `The WING's OSC port (${WING_OSC_PORT}). Change it only to test with an emulator.`,
		default: DEFAULT_CONNECTION_CONFIG.oscPort,
		min: 1,
		max: 65535,
		isVisibleExpression: IS_ADVANCED,
	},
	{
		id: 'nativePort',
		type: 'number',
		label: 'Native port',
		tooltip: `The WING's native protocol port (${WING_NATIVE_PORT}). Change it only to test with an emulator.`,
		default: DEFAULT_CONNECTION_CONFIG.nativePort,
		min: 1,
		max: 65535,
		isVisibleExpression: `${IS_ADVANCED} && $(options:eventSource) == 'native'`,
	},
]

/**
 * Every setting at its default, as Companion fills a connection added by hand. Companion stores a discovered
 * connection's config as offered, and its Save checks every field, hidden ones too: a number or dropdown without a
 * value blocks Save with no visible message. So a discovered connection must carry all of them.
 */
export function defaultConnectionOptions(): OptionsObject {
	const options: OptionsObject = {}
	for (const field of CONNECTION_CONFIG_FIELDS) {
		if ('default' in field && field.default !== undefined) options[field.id] = field.default
	}
	return options
}

/**
 * The settings of a stored connection that have no valid value, by field id. Companion's Save checks every field,
 * hidden ones too, and does nothing (with no visible message) while a number or dropdown has none. A connection
 * stored by an earlier version of the plugin lacks the fields added since, and Companion does not fill in their
 * defaults, so it cannot be saved: its new settings stay at their defaults until it is removed and added again.
 */
export function settingsBlockingSave(raw: OptionsObject): string[] {
	return CONNECTION_CONFIG_FIELDS.filter((field) => {
		const value = raw[field.id]
		if (field.type === 'number') return value === undefined || value === null || value === '' || isNaN(Number(value))
		if (field.type === 'dropdown') return !field.choices.some((c) => c.id === value)
		return false
	}).map((field) => field.id)
}

const LAYER_COUNT = 16

/**
 * Read a typed layer list such as `1-4, 9`: layers 1–16 and `a-b` ranges, separated by commas or spaces.
 * The layers come back sorted, without duplicates; the parts that are not valid are returned as typed.
 */
export function parseLayerList(text: string): { layers: string[]; ignored: string[] } {
	const layers = new Set<number>()
	const ignored: string[] = []
	const layer = (part: string) => {
		const n = /^\d+$/.test(part) ? Number(part) : NaN
		return n >= 1 && n <= LAYER_COUNT ? n : null
	}
	const parts = text
		.replace(/\s*-\s*/g, '-')
		.split(/[\s,]+/)
		.filter((p) => p !== '')
	for (const part of parts) {
		const [from, to, ...rest] = part.split('-').map(layer)
		if (part.includes('-')) {
			if (from === null || to === undefined || to === null || rest.length > 0 || from > to) {
				ignored.push(part)
				continue
			}
			for (let n = from; n <= to; n++) layers.add(n)
		} else if (from !== null) {
			layers.add(from)
		} else {
			ignored.push(part)
		}
	}
	return {
		layers: [...layers].sort((a, b) => a - b).map(String),
		ignored,
	}
}

/** Read a stored config, falling back to the defaults for anything missing or invalid. */
export function parseConnectionConfig(raw: OptionsObject): ConnectionConfig {
	const d = DEFAULT_CONNECTION_CONFIG
	const int = (v: unknown, fallback: number, min: number, max: number) => {
		const n = Number(v)
		return Number.isInteger(n) && n >= min && n <= max ? n : fallback
	}
	const model = WING_MODELS.includes(raw.model as WingModel) ? (raw.model as WingModel) : d.model
	const typed =
		model === 'compact'
			? { layers: VIEW_CHECKBOXES.filter((c) => (raw[c.id] ?? c.default) === true).map((c) => c.view), ignored: [] }
			: parseLayerList(typeof raw.layers === 'string' ? raw.layers : DEFAULT_LAYERS)
	return {
		model,
		address: typeof raw.address === 'string' ? raw.address.trim() : d.address,
		oscPort: int(raw.oscPort, d.oscPort, 1, 65535),
		nativePort: int(raw.nativePort, d.nativePort, 1, 65535),
		views: typed.layers,
		ignoredLayers: typed.ignored,
		startPage: int(raw.startPage, d.startPage, 1, 999),
		compactPages: Object.fromEntries(
			VIEW_CHECKBOXES.map((c) => {
				const pages = d.compactPages[c.view]
				const last = int(raw[lastPageId(c)], pages.last ?? 0, 0, 999)
				return [c.view, { first: int(raw[firstPageId(c)], pages.first, 1, 999), last: last === 0 ? null : last }]
			}),
		),
		compactWrap: typeof raw.compactWrap === 'boolean' ? raw.compactWrap : d.compactWrap,
		compactHold: ['ends', 'jump', 'none'].includes(raw.compactHold as string)
			? (raw.compactHold as CompactHold)
			: d.compactHold,
		compactHoldPages: int(raw.compactHoldPages, d.compactHoldPages, 1, 999),
		compactGrid: COMPACT_GRIDS.some((g) => g.id === raw.compactGrid) ? (raw.compactGrid as CompactGrid) : d.compactGrid,
		compactPageButtons: COMPACT_PAGE_BUTTONS.some((b) => b.id === raw.compactPageButtons)
			? (raw.compactPageButtons as CompactPageButtons)
			: d.compactPageButtons,
		compactOnlyUsed: typeof raw.compactOnlyUsed === 'boolean' ? raw.compactOnlyUsed : d.compactOnlyUsed,
		compactWingPage: typeof raw.compactWingPage === 'boolean' ? raw.compactWingPage : d.compactWingPage,
		eventSource: raw.eventSource === 'native' ? 'native' : 'osc-subscription',
		midiChannel: int(raw.midiChannel, d.midiChannel, 1, 16),
		restoreOnClose: typeof raw.restoreOnClose === 'boolean' ? raw.restoreOnClose : d.restoreOnClose,
	}
}

/** Settings of one surface (one bank). */
export interface SurfaceConfig {
	writeNames: boolean
	writeColors: boolean
}

export const DEFAULT_SURFACE_CONFIG: SurfaceConfig = { writeNames: true, writeColors: true }

export const SURFACE_CONFIG_FIELDS: SomeCompanionInputField[] = [
	{ id: 'writeNames', type: 'checkbox', label: 'Write button text as WING labels', default: true },
	{ id: 'writeColors', type: 'checkbox', label: 'Write button colours to the WING', default: true },
]

export function parseSurfaceConfig(raw: Record<string, unknown>): SurfaceConfig {
	return {
		writeNames: typeof raw.writeNames === 'boolean' ? raw.writeNames : DEFAULT_SURFACE_CONFIG.writeNames,
		writeColors: typeof raw.writeColors === 'boolean' ? raw.writeColors : DEFAULT_SURFACE_CONFIG.writeColors,
	}
}
