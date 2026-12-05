import type { OptionsObject, SomeCompanionInputField } from '@companion-surface/base'
import { modelDisplayName, WING_MODELS, WING_NATIVE_PORT, WING_OSC_PORT, type WingModel } from './wing/info.js'
import type { ControlEventSourceKind } from './events/source.js'
import { COMPACT_GRIDS, type CompactGrid } from './wing/compact.js'

/** Settings of one remote connection to a console. */
export interface ConnectionConfig {
	/** The console type this connection is for; a console that reports another model is refused */
	model: WingModel
	address: string
	oscPort: number
	nativePort: number
	/** Raw text, for example `1-4` (Full, Rack) or `U, D` (Compact). Parsed with `parseViewList`. */
	views: string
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
	views: '',
	startPage: 1,
	compactGrid: '8x2',
	eventSource: 'osc-subscription',
	midiChannel: 16,
	restoreOnClose: true,
}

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
		id: 'views',
		type: 'textinput',
		label: 'Layers to use',
		description:
			'WING and WING Rack: user layers 1–16, for example 1-4. WING Compact: U (user), D (DCA), MM (main). ' +
			'The buttons of these layers are switched to MIDI CC mode, and their names and colours are overwritten.',
		default: DEFAULT_CONNECTION_CONFIG.views,
	},
	{
		id: 'startPage',
		type: 'number',
		label: 'Companion page of the first layer',
		description:
			'The surface follows the layer selected on the WING: the first layer in the list goes on this page, the next on the page after, and so on. ' +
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
		isVisibleExpression: `$(options:model) == 'compact'`,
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

/** Read a stored config, falling back to the defaults for anything missing or invalid. */
export function parseConnectionConfig(raw: OptionsObject): ConnectionConfig {
	const d = DEFAULT_CONNECTION_CONFIG
	const int = (v: unknown, fallback: number, min: number, max: number) => {
		const n = Number(v)
		return Number.isInteger(n) && n >= min && n <= max ? n : fallback
	}
	return {
		model: WING_MODELS.includes(raw.model as WingModel) ? (raw.model as WingModel) : d.model,
		address: typeof raw.address === 'string' ? raw.address.trim() : d.address,
		oscPort: int(raw.oscPort, d.oscPort, 1, 65535),
		nativePort: int(raw.nativePort, d.nativePort, 1, 65535),
		// `banks` is the field's name in earlier test builds
		views:
			typeof raw.views === 'string' && raw.views.trim() !== ''
				? raw.views
				: typeof raw.banks === 'string'
					? raw.banks
					: d.views,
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
