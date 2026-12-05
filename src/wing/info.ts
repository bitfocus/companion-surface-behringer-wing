/** The OSC port of every WING. */
export const WING_OSC_PORT = 2223

/** The native (binary) TCP port of every WING. */
export const WING_NATIVE_PORT = 2222

/**
 * The console types, as reported by `/?` (see {@link parseModel}) and chosen under "Console" in the settings.
 * They share one parameter tree but differ in which custom controls exist (see `banksForModel`).
 */
export const WING_MODELS = ['full', 'rack', 'compact'] as const

export type WingModel = (typeof WING_MODELS)[number]

export interface WingInfo {
	/** The address we talk to, which may differ from the one the console reports */
	address: string
	name: string
	/** The raw model string, for example `ngc-full` or `wing-compact` */
	modelString: string
	model: WingModel
	serial: string
	firmware: string
}

/**
 * Parse the reply to `/?`, for example `WING,192.168.1.10,PGM,wing-compact,S123456,3.1.1`.
 * The firmware field may contain commas, so everything after the serial is kept.
 */
export function parseInfoReply(value: string, address?: string): WingInfo | null {
	const parts = value.split(',')
	if (parts.length < 6 || parts[0] !== 'WING') return null

	return {
		address: address ?? parts[1],
		name: parts[2],
		modelString: parts[3],
		model: parseModel(parts[3]),
		serial: parts[4],
		firmware: parts.slice(5).join(','),
	}
}

/**
 * Model strings: `ngc-full` (WRP p.14) and `wing-compact` (probe of a real Compact).
 * `wing-rack` comes from libwing's list and is unverified. Anything unknown is treated as the full console,
 * whose custom control tree is the superset.
 */
export function parseModel(modelString: string): WingModel {
	const lower = modelString.toLowerCase()
	if (lower.includes('compact')) return 'compact'
	if (lower.includes('rack')) return 'rack'
	return 'full'
}

export function modelDisplayName(model: WingModel): string {
	switch (model) {
		case 'compact':
			return 'WING Compact'
		case 'rack':
			return 'WING Rack'
		default:
			return 'WING'
	}
}
