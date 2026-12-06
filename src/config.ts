import type { OptionsObject, SomeCompanionInputField } from '@companion-surface/base'
import { modelDisplayName, WING_MODELS, WING_NATIVE_PORT, WING_OSC_PORT, type WingModel } from './wing/info.js'
import type { ControlEventSourceKind } from './events/source.js'
import { COMPACT_GRIDS, COMPACT_PAGE_BUTTONS, type CompactGrid, type CompactPageButtons } from './wing/compact.js'
import { viewsForModel } from './wing/banks.js'
import { compactSetMenu } from './set-menu.js'
import { LAST_COMPANION_PAGE, MENU_PAGE, type PageHold, type PageRange } from './page-follower.js'

export const COMPACT_HOLDS = [
	{ id: 'ends', label: 'Jump to the first / last page' },
	{ id: 'jump', label: 'Jump by N pages' },
	{ id: 'none', label: 'Nothing' },
] as const

export type CompactHold = (typeof COMPACT_HOLDS)[number]['id']

export interface ConnectionConfig {
	/** A console that reports another model is refused */
	model: WingModel
	address: string
	oscPort: number
	nativePort: number
	/**
	 * The views to use, in layer order: the typed layers `1`..`16` (Full, Rack) or the ticked `U`, `D`, `MM` (Compact).
	 * Only these are claimed.
	 */
	views: string[]
	ignoredLayers: string[]
	/** WING and Rack, without sets: the Companion page of the first view; the n-th view goes on page (startPage + n - 1) */
	startPage: number
	/** WING and Rack: with sets, the n-th view goes on the current set's n-th page */
	sets: PageSet[]
	ignoredSets: IgnoredSet[]
	homePage: number | null
	ignoredHomePage: string | null
	/** WING and Rack: shows the home page, as one more view after `views` */
	homeLayer: string | null
	ignoredHomeLayer: string | null
	/** The Home layer was typed in Layers too, and was dropped from `views` */
	homeLayerInLayers: boolean
	/** Page settings stored past Companion's last page, which are read as its last page */
	pagesPastLast: Array<{ id: string; page: number }>
	/** By view id (`U`, `D`, `MM`), used or not */
	compactPages: Record<string, PageRange>
	compactWrap: boolean
	compactHold: CompactHold
	compactHoldPages: number
	compactGrid: CompactGrid
	/** Left = previous, right = next; not on the grid */
	compactPageButtons: CompactPageButtons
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
	sets: [],
	ignoredSets: [],
	homePage: null,
	ignoredHomePage: null,
	homeLayer: null,
	ignoredHomeLayer: null,
	homeLayerInLayers: false,
	pagesPastLast: [],
	compactPages: { U: { first: 11, last: 15 }, D: { first: 2, last: null }, MM: { first: 3, last: null } },
	compactWrap: false,
	compactHold: 'ends',
	compactHoldPages: 5,
	// 2 wide, as on the console: a Companion page then looks like the buttons in front of the engineer
	compactGrid: '2x8',
	compactPageButtons: 'top',
	compactOnlyUsed: false,
	compactWingPage: true,
	eventSource: 'osc-subscription',
	midiChannel: 16,
	restoreOnClose: true,
}

interface ViewCheckbox {
	/** The config field id, kept stable because saved connections use it */
	id: string
	view: string
	name: string
	default: boolean
}

const COMPACT_CHECKBOX_IDS: Record<string, string> = { U: 'compactUser', D: 'compactDca', MM: 'compactMain' }

/** WING and WING Rack type their layers in the Layers field instead. */
const VIEW_CHECKBOXES: readonly ViewCheckbox[] = viewsForModel('compact').map((v) => ({
	id: COMPACT_CHECKBOX_IDS[v.id],
	view: v.id,
	name: v.label,
	default: v.id === 'U',
}))

const firstPageId = (c: ViewCheckbox) => `${c.id}FirstPage`
const lastPageId = (c: ViewCheckbox) => `${c.id}LastPage`

export const DEFAULT_LAYERS = '1'

export function firstViewChosen(model: WingModel): OptionsObject {
	return model === 'compact' ? { [VIEW_CHECKBOXES[0].id]: true } : { layers: DEFAULT_LAYERS }
}

/**
 * One page per WING or Rack layer, a range per Compact mode. undefined: a layer past the end of the current set
 * (`set`, an index into `config.sets`), which has no page in it.
 */
export function pageRangeOf(config: ConnectionConfig, view: number, set = 0): PageRange | undefined {
	if (config.model === 'compact') {
		const user = config.views[view] === COMPACT_USER
		const current = user ? (config.sets[set] ?? config.sets[0]) : undefined
		const pages = current ?? config.compactPages[config.views[view]] ?? { first: 1, last: null }
		const hold: PageHold = config.compactHold === 'jump' ? { jump: config.compactHoldPages } : config.compactHold
		return {
			...pages,
			wrap: config.compactWrap,
			hold,
			...(hasWingPage(config) ? { wingPage: true } : {}),
			...(user && config.homePage !== null ? { home: config.homePage } : {}),
			...(user && hasSetMenu(config) ? { home: MENU_PAGE } : {}),
			...(current ? { set: setNames(config)[config.sets.indexOf(current)] } : {}),
		}
	}
	if (view === homeViewOf(config)) {
		return config.homePage === null ? undefined : { first: config.homePage, last: config.homePage }
	}
	const current = config.sets[set] ?? config.sets[0]
	if (!current) {
		const page = config.startPage + view
		return page <= PAGE_COUNT ? { first: page, last: page } : undefined
	}
	const page = current.first + view
	return page <= current.last ? { first: page, last: page } : undefined
}

/** Sets and the home page apply to the Compact's User mode only. */
export const COMPACT_USER = 'U'

export function homeViewOf(config: ConnectionConfig): number | undefined {
	return config.homeLayer === null ? undefined : config.views.length
}

export function setNames(config: ConnectionConfig): string[] {
	return config.sets.map((set, index) => set.name ?? `SET ${index + 1}`)
}

export function hasSetMenu(config: ConnectionConfig): boolean {
	return (
		config.model === 'compact' &&
		config.views.includes(COMPACT_USER) &&
		config.sets.length > 0 &&
		config.homePage === null
	)
}

export function setOf(config: ConnectionConfig, page: number): number | undefined {
	const index = config.sets.findIndex((a) => page >= a.first && page <= a.last)
	return index < 0 ? undefined : index
}

/** Without page buttons the WING page could be neither reached nor left, so the setting then does nothing. */
export function hasWingPage(config: ConnectionConfig): boolean {
	return config.model === 'compact' && config.compactWingPage && config.compactPageButtons !== 'none'
}

const IS_COMPACT = `$(options:model) == 'compact'`
const IS_NOT_COMPACT = `$(options:model) != 'compact'`
const IS_ADVANCED = `$(options:showAdvanced)`
const HAS_NO_SETS = `trim($(options:sets)) == ''`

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
		tooltip: "The console's IP address. A console found on the network fills it in.",
		default: DEFAULT_CONNECTION_CONFIG.address,
	},
	{
		id: 'layers',
		type: 'textinput',
		label: 'Layers',
		tooltip:
			'The user layers to give to Companion, for example 1-4, 9 (a range may also use an en or em dash). A control ' +
			'whose Companion button has text or a colour is switched to MIDI CC mode, and its name and column colour are ' +
			'overwritten; the other controls, and other layers, keep their own custom controls.',
		default: DEFAULT_LAYERS,
		isVisibleExpression: IS_NOT_COMPACT,
	},
	{
		id: 'sets',
		type: 'textinput',
		label: 'Sets',
		tooltip:
			'Blocks of Companion pages 1-99, one per set, separated by commas, each with an optional name before its ' +
			'pages, for example Opener 11-15, Headliner 21-25, Encore 40. The name (no commas) labels the set on the ' +
			'console; a set without one is shown as SET 1, SET 2 and so on. The chosen layers show the pages of ' +
			'the current set: the first layer its first page, the second layer its second page, and so on. A page change ' +
			'in Companion onto a page of a set makes that set current and selects the matching layer on the WING. ' +
			'On the WING Compact, sets apply to User mode only: the current set replaces its First and Last page. ' +
			'Leave empty to use First page instead.',
		default: '',
	},
	{
		id: 'setsHint',
		type: 'static-text',
		label: '',
		value:
			'For example Opener 11-15, Headliner 21-25. Sets must not overlap or contain the home page. Any text in Sets ' +
			'hides First page, even text that is not a set, and its default is then used; problems are listed in the ' +
			'log and shown as SETUP? on the console',
	},
	{
		id: 'compactViewsInfo',
		type: 'static-text',
		label: 'Modes to use',
		value:
			'Tick the modes to give to Companion. On their Companion pages the buttons are switched to MIDI CC mode, and ' +
			'their names and colours are overwritten. Modes that are not ticked keep their own custom controls.',
		isVisibleExpression: IS_COMPACT,
	},
	...VIEW_CHECKBOXES.flatMap((c): SomeCompanionInputField[] => {
		const used = `${IS_COMPACT} && $(options:${c.id})`
		const ownPages = c.view === COMPACT_USER ? `${used} && ${HAS_NO_SETS}` : used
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
					`The first Companion page of ${c.name} mode. The first switch to ${c.name} mode goes here (or to its ` +
					"WING page, with Start on the WING's own buttons" +
					(c.view === COMPACT_USER ? '; with a Home page, User mode starts there' : '') +
					`). After that, switching to ${c.name} mode goes back to the page last used in it. ` +
					'Tick "Follows the layer selected on the WING" in the surface settings.',
				default: pages.first,
				min: 1,
				max: LAST_COMPANION_PAGE,
				isVisibleExpression: ownPages,
			},
			{
				id: lastPageId(c),
				type: 'number',
				label: 'Last page',
				tooltip:
					`The last Companion page of ${c.name} mode. Paging stops here, or with Wrap around goes round to the ` +
					"first page (or the WING page). 0: up to page 99, Companion's last.",
				default: pages.last ?? 0,
				min: 0,
				max: LAST_COMPANION_PAGE,
				isVisibleExpression: ownPages,
			},
		]
	}),
	{
		id: 'startPage',
		type: 'number',
		label: 'First page',
		tooltip:
			'The Companion page of the lowest layer used; the next layer goes on the page after, and so on. ' +
			'The surface follows the layer selected on the WING, so tick "Follows the layer selected on the WING" in the ' +
			'surface settings.',
		default: DEFAULT_CONNECTION_CONFIG.startPage,
		min: 1,
		max: LAST_COMPANION_PAGE,
		isVisibleExpression: `${IS_NOT_COMPACT} && ${HAS_NO_SETS}`,
	},
	{
		id: 'homePage',
		type: 'textinput',
		label: 'Home page',
		tooltip:
			'A Companion page to go home to, for example 1, typically with one button per set that jumps to the first page of ' +
			'the set. WING and WING Rack: shown on the Home layer, where the ' +
			'connection starts. WING Compact: User mode only; User mode starts there, and holding the left page button ' +
			'on the WING page (or the first page) goes there; with Sets and no Home page, that hold shows a set menu ' +
			'drawn on the Compact instead. Leave empty for none.',
		default: '',
	},
	{
		id: 'homeLayer',
		type: 'textinput',
		label: 'Home layer',
		tooltip:
			'The user layer that shows the Home page, for example 16. Selecting it on the WING shows the Home page, and a ' +
			'page change in Companion onto the Home page selects it. Do not type it in Layers too. Leave empty for none.',
		default: '',
		isVisibleExpression: IS_NOT_COMPACT,
	},
	{
		id: 'compactWrap',
		type: 'checkbox',
		label: 'Wrap around',
		tooltip:
			"Page buttons go round: from a mode's last page to its first (or its WING page), and back the other way " +
			'(when there is a last page). Unticked, they stop at the last page and at the first page (or the WING page): ' +
			'there the button has no label and no light. ' +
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
			'Back goes to the first page (or the WING page), forward to the last page; without a last page, holding ' +
			'forward does nothing. A jump by N pages stops at the first and the last page, even with Wrap around. ' +
			'Nothing: a hold steps one page, as a press does. With a Home page, holding back on the WING page (or the ' +
			'first page) goes home, whatever is chosen here.',
		default: DEFAULT_CONNECTION_CONFIG.compactHold,
		choices: COMPACT_HOLDS.map((h) => ({ id: h.id, label: h.label })),
		isVisibleExpression: IS_COMPACT,
	},
	{
		id: 'compactHoldPages',
		type: 'number',
		label: 'Pages per jump',
		tooltip: 'How many pages a held page button jumps, back or forward.',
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
			'function, only the page buttons are taken over. The connection starts there (User mode with a Home page ' +
			'starts on the home page), and so does the first visit to a mode. No effect when Page buttons is None.',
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
			'Two WING Compact buttons that flip pages: the top or the bottom button of each column. The left one goes to ' +
			"the previous page, the right one to the next, within the mode's pages. They are not on the Companion grid, " +
			'so a page has 14 buttons. Main/Matrix has only the top row: with Bottom it has no page buttons. None: all ' +
			'16 buttons are on the grid, and pages change only from Companion.',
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
		tooltip:
			'Put back the original settings of the controls taken over when the connection stops: removed, disabled, ' +
			'restarted by a Save, or Companion shuts down cleanly.',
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
 * The settings of a stored connection that have no valid value, by field id: missing, or out of the field's range. Companion's Save checks every field,
 * hidden ones too, and does nothing (with no visible message) while a number or dropdown has none. A connection
 * stored by an earlier version of the plugin lacks the fields added since, and Companion does not fill in their
 * defaults, so it cannot be saved: its new settings stay at their defaults until it is removed and added again.
 */
export function settingsBlockingSave(raw: OptionsObject): string[] {
	return CONNECTION_CONFIG_FIELDS.filter((field) => {
		const value = raw[field.id]
		if (field.type === 'number') {
			if (value === undefined || value === null || value === '') return true
			const n = Number(value)
			return isNaN(n) || (field.min !== undefined && n < field.min) || (field.max !== undefined && n > field.max)
		}
		if (field.type === 'dropdown') return !field.choices.some((c) => c.id === value)
		return false
	}).map((field) => field.id)
}

/** The label of a setting, with the WING Compact mode its page fields belong to, as several share a label. */
export function settingLabel(id: string): string {
	const label = CONNECTION_CONFIG_FIELDS.find((f) => f.id === id)?.label ?? id
	const mode = VIEW_CHECKBOXES.find((c) => id === firstPageId(c) || id === lastPageId(c))
	return mode ? `${mode.name} mode ${label}` : label
}

const LAYER_COUNT = 16
const PAGE_COUNT = LAST_COMPANION_PAGE

function listParts(text: string): string[] {
	return text
		.replace(/\s*[-–—]\s*/g, '-')
		.split(/[\s,]+/)
		.filter((p) => p !== '')
}

export interface PageSet {
	name?: string
	first: number
	last: number
}

export type IgnoredSet = { set: string; reason: 'unreadable' } | { set: string; reason: 'overlaps'; other: string }

const setText = (set: PageSet) => {
	const pages = set.first === set.last ? String(set.first) : `${set.first}-${set.last}`
	return set.name === undefined ? pages : `${set.name} ${pages}`
}

/**
 * Read a typed set list such as `Opener 11-15, 21-25`: comma-separated entries, each a page or a range after an
 * optional name. Sets keep the order typed; a set overlapping an earlier one is skipped.
 */
export function parseSetList(text: string): { sets: PageSet[]; ignored: IgnoredSet[] } {
	const sets: PageSet[] = []
	const ignored: IgnoredSet[] = []
	const page = (digits: string) => {
		const n = Number(digits)
		return n >= 1 && n <= PAGE_COUNT ? n : null
	}
	for (const entry of text.split(',').map((e) => e.trim())) {
		if (entry === '') continue
		const match = /^(.*?)\s*(\d+)(?:\s*[-–—]\s*(\d+))?$/.exec(entry)
		const name = match?.[1].trim() ?? ''
		const first = match ? page(match[2]) : null
		const last = match?.[3] === undefined ? first : page(match[3])
		// A name of only numbers is more likely a missing comma, as in `11-15 21-25`
		if (!match || /^[\d\s\-–—]+$/.test(name) || first === null || last === null || first > last) {
			ignored.push({ set: entry, reason: 'unreadable' })
			continue
		}
		const other = sets.find((s) => s.first <= last && first <= s.last)
		if (other) {
			ignored.push({ set: entry, reason: 'overlaps', other: setText(other) })
			continue
		}
		sets.push({ ...(name === '' ? {} : { name }), first, last })
	}
	return { sets, ignored }
}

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
	for (const part of listParts(text)) {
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

/** `ignored`: the text typed, when it is not empty and cannot be read. */
function parseNumberText(value: unknown, max: number): { number: number | null; ignored: string | null } {
	const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''
	const n = /^\d+$/.test(text) ? Number(text) : NaN
	if (n >= 1 && n <= max) return { number: n, ignored: null }
	return { number: null, ignored: text === '' ? null : text }
}

/** Falls back to the defaults for anything missing or invalid. */
export function parseConnectionConfig(raw: OptionsObject): ConnectionConfig {
	const d = DEFAULT_CONNECTION_CONFIG
	const int = (v: unknown, fallback: number, min: number, max: number) => {
		const n = Math.round(Number(v))
		return n >= min && n <= max ? n : fallback
	}
	const model = WING_MODELS.includes(raw.model as WingModel) ? (raw.model as WingModel) : d.model
	const setsText = typeof raw.sets === 'string' ? raw.sets : ''
	const sets = parseSetList(setsText)
	// Matches HAS_NO_SETS: the First page hidden by any text in Sets must not be the one used
	const firstPageHidden = sets.sets.length === 0 && setsText.trim() !== ''
	const typedHomeLayer =
		model === 'compact' ? { number: null, ignored: null } : parseNumberText(raw.homeLayer, LAYER_COUNT)
	const homeLayer = typedHomeLayer.number === null ? null : String(typedHomeLayer.number)
	const homePage = parseNumberText(raw.homePage, PAGE_COUNT)
	const pagesPastLast: ConnectionConfig['pagesPastLast'] = []
	const page = (id: string, fallback: number, min: number) => {
		const n = int(raw[id], fallback, min, Infinity)
		if (n <= PAGE_COUNT) return n
		pagesPastLast.push({ id, page: n })
		return PAGE_COUNT
	}
	const typed =
		model === 'compact'
			? { layers: VIEW_CHECKBOXES.filter((c) => (raw[c.id] ?? c.default) === true).map((c) => c.view), ignored: [] }
			: parseLayerList(typeof raw.layers === 'string' ? raw.layers : DEFAULT_LAYERS)
	return {
		model,
		address: typeof raw.address === 'string' ? raw.address.trim() : d.address,
		oscPort: int(raw.oscPort, d.oscPort, 1, 65535),
		nativePort: int(raw.nativePort, d.nativePort, 1, 65535),
		views: typed.layers.filter((layer) => layer !== homeLayer),
		ignoredLayers: typed.ignored,
		startPage: firstPageHidden ? d.startPage : page('startPage', d.startPage, 1),
		sets: sets.sets,
		ignoredSets: sets.ignored,
		homePage: homePage.number,
		ignoredHomePage: homePage.ignored,
		homeLayer,
		ignoredHomeLayer: typedHomeLayer.ignored,
		homeLayerInLayers: homeLayer !== null && typed.layers.includes(homeLayer),
		pagesPastLast,
		compactPages: Object.fromEntries(
			VIEW_CHECKBOXES.map((c) => {
				const pages = d.compactPages[c.view]
				if (firstPageHidden && c.view === COMPACT_USER) return [c.view, pages]
				const first = page(firstPageId(c), pages.first, 1)
				const last = page(lastPageId(c), pages.last ?? 0, 0)
				return [c.view, { first, last: last === 0 ? null : last }]
			}),
		),
		compactWrap: typeof raw.compactWrap === 'boolean' ? raw.compactWrap : d.compactWrap,
		compactHold: COMPACT_HOLDS.some((h) => h.id === raw.compactHold) ? (raw.compactHold as CompactHold) : d.compactHold,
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

/** What is wrong with the layers, sets and home settings, one sentence per problem, saying what is done instead. */
export function setupProblems(config: ConnectionConfig): string[] {
	const problems: string[] = []
	for (const { id, page } of config.pagesPastLast) {
		problems.push(
			`"${settingLabel(id)}" ${page} is past page ${PAGE_COUNT}, Companion's last page, so page ${PAGE_COUNT} is used.`,
		)
	}
	for (const part of config.ignoredLayers) {
		problems.push(`"${part}" in "Layers" is not a layer 1–16 or a range such as 1-4, so it is skipped.`)
	}
	for (const ignored of config.ignoredSets) {
		problems.push(
			ignored.reason === 'overlaps'
				? `Set "${ignored.set}" overlaps set ${ignored.other}, so it is ignored.`
				: `Set "${ignored.set}" is not a page 1–${PAGE_COUNT} or a range such as 11-15, with or without a name before it, so it is ignored.`,
		)
	}
	const noSetRead = config.sets.length === 0 && config.ignoredSets.length > 0
	if (config.ignoredHomePage !== null) {
		problems.push(`"${config.ignoredHomePage}" in "Home page" is not a page 1–${PAGE_COUNT}, so there is no home page.`)
	}
	const home = config.homePage
	if (home !== null) {
		for (const set of config.sets) {
			if (home < set.first || home > set.last) continue
			problems.push(
				`Set ${setText(set)} contains the home page ${home}, so page ${home} is the home page and not a page of the set.`,
			)
		}
	}
	if (config.model === 'compact') {
		if (config.sets.length + config.ignoredSets.length > 0 && !config.views.includes(COMPACT_USER)) {
			problems.push('"Sets" apply to User mode only, and "Use User mode" is off, so the sets are ignored.')
		}
		if ((home !== null || config.ignoredHomePage !== null) && !config.views.includes(COMPACT_USER)) {
			problems.push('"Home page" applies to User mode only, and "Use User mode" is off, so the home page is ignored.')
		}
		const menuSize = compactSetMenu(config.compactPageButtons).capacity
		if (hasSetMenu(config) && config.sets.length > menuSize) {
			const left =
				config.sets.length === menuSize + 1
					? `set ${menuSize + 1} is`
					: `sets ${menuSize + 1}–${config.sets.length} are`
			problems.push(
				`The set menu has buttons for ${menuSize} sets, so ${left} left off it; a page change in Companion still reaches them.`,
			)
		}
		const user = config.compactPages[COMPACT_USER]
		const userPages = user.last === null ? `${user.first} and on` : `${user.first}-${user.last}`
		if (noSetRead && config.views.includes(COMPACT_USER)) {
			problems.push(
				`"Sets" has no set that can be read, so User mode uses pages ${userPages}, the defaults, as its "First page" and "Last page" are hidden while Sets has text.`,
			)
		}
		if (home !== null && config.sets.length === 0 && home >= user.first && (user.last === null || home <= user.last)) {
			problems.push(
				`Home page ${home} is inside User mode's pages ${userPages}, so page ${home} is the home page and not a page of User mode.`,
			)
		}
		return problems
	}
	const pageless = config.views.filter((_, view) => config.sets.length === 0 && pageRangeOf(config, view) === undefined)
	if (pageless.length > 0) {
		problems.push(
			`Layers ${pageless.join(', ')} would go past page ${PAGE_COUNT}, Companion's last page, so they have no page.`,
		)
	}
	if (noSetRead) {
		problems.push(
			`"Sets" has no set that can be read, so the layers start on page ${config.startPage}, the default, as "First page" is hidden while Sets has text.`,
		)
	}
	if (config.homeLayerInLayers) {
		problems.push(
			`Layer ${config.homeLayer} is the Home layer and is also in "Layers", so it is used as the Home layer only.`,
		)
	}
	if (config.ignoredHomeLayer !== null) {
		problems.push(
			`"${config.ignoredHomeLayer}" in "Home layer" is not a layer 1–${LAYER_COUNT}, so there is no Home layer.`,
		)
	}
	if (config.homeLayer !== null && home === null) {
		const why = config.ignoredHomePage === null ? 'is empty' : 'cannot be read'
		problems.push(
			`Layer ${config.homeLayer} is the Home layer, but "Home page" ${why}, so layer ${config.homeLayer} keeps its own controls.`,
		)
	}
	const layer = config.views.find((_, view) => pageRangeOf(config, view)?.first === home)
	if (config.homeLayer !== null && config.sets.length === 0 && layer !== undefined) {
		problems.push(
			`Home page ${home} is the page of layer ${layer}, so selecting page ${home} in Companion selects the Home layer, not layer ${layer}.`,
		)
	}
	if (config.homeLayer === null && home !== null) {
		problems.push(
			`Home page ${home} has no Home layer to show it on the console, so a page change onto it is pulled back like any page outside the sets.`,
		)
	}
	return problems
}

export function sameSetup(a: ConnectionConfig, b: ConnectionConfig): boolean {
	const setup = (c: ConnectionConfig) =>
		JSON.stringify([
			c.model,
			c.views,
			c.ignoredLayers,
			c.sets,
			c.ignoredSets,
			c.homePage,
			c.ignoredHomePage,
			c.homeLayer,
			c.ignoredHomeLayer,
			c.homeLayerInLayers,
		])
	return setup(a) === setup(b) && JSON.stringify(setupProblems(a)) === JSON.stringify(setupProblems(b))
}

export interface SurfaceConfig {
	writeColors: boolean
}

export const DEFAULT_SURFACE_CONFIG: SurfaceConfig = { writeColors: true }

export const SURFACE_CONFIG_FIELDS: SomeCompanionInputField[] = [
	{
		id: 'writeColors',
		type: 'checkbox',
		label: 'Write button colours to the WING',
		tooltip: "Light each column in its Companion button's colour. Off: the WING keeps its own colours.",
		default: true,
	},
]

export function parseSurfaceConfig(raw: Record<string, unknown>): SurfaceConfig {
	return {
		writeColors: typeof raw.writeColors === 'boolean' ? raw.writeColors : DEFAULT_SURFACE_CONFIG.writeColors,
	}
}
