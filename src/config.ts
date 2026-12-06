import type { OptionsObject, SomeCompanionInputField } from '@companion-surface/base'
import { modelDisplayName, WING_MODELS, WING_NATIVE_PORT, WING_OSC_PORT, type WingModel } from './wing/info.js'
import type { ControlEventSourceKind } from './events/source.js'
import { COMPACT_GRIDS, type CompactGrid } from './wing/compact.js'
import { viewsForModel } from './wing/banks.js'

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
	/** The Companion page of the first view; the n-th view goes on page (startPage + n - 1) */
	startPage: number
	compactGrid: CompactGrid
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
	compactGrid: '8x2',
	eventSource: 'osc-subscription',
	midiChannel: 16,
	restoreOnClose: true,
}

/** A Compact view checkbox */
interface ViewCheckbox {
	/** The config field id, kept stable because saved connections use it */
	id: string
	view: string
	label: string
}

/** The field ids of the Compact's views, by view id */
const COMPACT_CHECKBOX_IDS: Record<string, string> = { U: 'compactUser', D: 'compactDca', MM: 'compactMain' }

/** One checkbox per Compact view, in view order. WING and WING Rack type their layers in the Layers field. */
const VIEW_CHECKBOXES: readonly ViewCheckbox[] = viewsForModel('compact').map((v) => {
	const banks = v.banks.map((b) => b.id)
	const range = banks.length > 1 ? `${banks[0]}–${banks[banks.length - 1]}` : banks[0]
	return { id: COMPACT_CHECKBOX_IDS[v.id], view: v.id, label: `${v.label} (${range})` }
})

/** The typed layer list of a new WING or WING Rack connection */
export const DEFAULT_LAYERS = '1'

/** The config that chooses only the first view of a console type, for a newly discovered console. */
export function firstViewChosen(model: WingModel): OptionsObject {
	return model === 'compact' ? { [VIEW_CHECKBOXES[0].id]: true } : { layers: DEFAULT_LAYERS }
}

const IS_COMPACT = `$(options:model) == 'compact'`
const IS_NOT_COMPACT = `$(options:model) != 'compact'`

export const CONNECTION_CONFIG_FIELDS: SomeCompanionInputField[] = [
	{
		id: 'model',
		type: 'dropdown',
		label: 'Console',
		description: 'The type of console. A console of another type is not used, and nothing is written to it.',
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
		description:
			'The user layers to give to Companion, for example 1-4, 9. Their buttons are switched to MIDI CC mode, and their names and colours are overwritten. ' +
			'Other layers keep their own custom controls.',
		default: DEFAULT_LAYERS,
		isVisibleExpression: IS_NOT_COMPACT,
	},
	{
		id: 'compactViewsInfo',
		type: 'static-text',
		label: 'Views to use',
		value:
			'Tick the views to give to Companion. Their buttons are switched to MIDI CC mode, and their names and colours are overwritten. ' +
			'Views that are not ticked keep their own custom controls.',
		isVisibleExpression: IS_COMPACT,
	},
	...VIEW_CHECKBOXES.map(
		(c): SomeCompanionInputField => ({
			id: c.id,
			type: 'checkbox',
			label: c.label,
			default: false,
			isVisibleExpression: IS_COMPACT,
		}),
	),
	{
		id: 'startPage',
		type: 'number',
		label: 'Companion page of the first layer',
		description:
			'The surface follows the layer selected on the WING: the lowest layer used goes on this page, the next one on the page after, and so on (on a Compact: User, DCA, Main/Matrix). ' +
			'Allow page changes for the surface in Companion so it can follow.',
		default: DEFAULT_CONNECTION_CONFIG.startPage,
		min: 1,
		max: 999,
	},
	{
		id: 'compactGrid',
		type: 'dropdown',
		label: 'WING Compact: button grid in Companion',
		default: DEFAULT_CONNECTION_CONFIG.compactGrid,
		choices: COMPACT_GRIDS.map((g) => ({ id: g.id, label: g.label })),
		isVisibleExpression: IS_COMPACT,
	},
	{
		id: 'eventSource',
		type: 'dropdown',
		label: 'How to receive button presses',
		description:
			'OSC Subscription: reliable, but the WING allows only one, so turn off the Behringer Wing module connection to this console. ' +
			'Native (experimental): works alongside the Wing module, not yet verified on a real console.',
		default: DEFAULT_CONNECTION_CONFIG.eventSource,
		choices: [
			{ id: 'osc-subscription', label: 'OSC Subscription (exclusive)' },
			{ id: 'native', label: 'Native TCP (experimental)' },
		],
	},
	{
		id: 'midiChannel',
		type: 'number',
		label: 'MIDI channel for claimed buttons',
		description: 'Claimed buttons also send MIDI on this channel. Pick one nothing listens to.',
		default: DEFAULT_CONNECTION_CONFIG.midiChannel,
		min: 1,
		max: 16,
	},
	{
		id: 'restoreOnClose',
		type: 'checkbox',
		label: 'Restore the original button settings when the surface is closed',
		default: DEFAULT_CONNECTION_CONFIG.restoreOnClose,
	},
	{
		id: 'oscPort',
		type: 'number',
		label: 'OSC port (advanced, for testing with an emulator)',
		default: DEFAULT_CONNECTION_CONFIG.oscPort,
		min: 1,
		max: 65535,
	},
	{
		id: 'nativePort',
		type: 'number',
		label: 'Native port (advanced, for testing with an emulator)',
		default: DEFAULT_CONNECTION_CONFIG.nativePort,
		min: 1,
		max: 65535,
		isVisibleExpression: `$(options:eventSource) == 'native'`,
	},
]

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
			? { layers: VIEW_CHECKBOXES.filter((c) => raw[c.id] === true).map((c) => c.view), ignored: [] }
			: parseLayerList(typeof raw.layers === 'string' ? raw.layers : DEFAULT_LAYERS)
	return {
		model,
		address: typeof raw.address === 'string' ? raw.address.trim() : d.address,
		oscPort: int(raw.oscPort, d.oscPort, 1, 65535),
		nativePort: int(raw.nativePort, d.nativePort, 1, 65535),
		views: typed.layers,
		ignoredLayers: typed.ignored,
		startPage: int(raw.startPage, d.startPage, 1, 999),
		compactGrid: COMPACT_GRIDS.some((g) => g.id === raw.compactGrid) ? (raw.compactGrid as CompactGrid) : d.compactGrid,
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
