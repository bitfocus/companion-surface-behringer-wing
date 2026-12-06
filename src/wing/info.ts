export const WING_OSC_PORT = 2223

/** Binary protocol over TCP; discovery uses UDP on the same port. */
export const WING_NATIVE_PORT = 2222

/**
 * They share one parameter tree but differ in which custom controls exist (see `banksForModel`).
 */
export const WING_MODELS = ['full', 'rack', 'compact'] as const

export type WingModel = (typeof WING_MODELS)[number]

export interface WingInfo {
	/** The address we talk to, which may differ from the one the console reports */
	address: string
	name: string
	modelString: string
	model: WingModel
	serial: string
	firmware: string
}

/**
 * For example `WING,192.168.1.10,PGM,wing-compact,S123456,3.1.1`.
 * Both the name and the firmware may contain commas, so the model is found by its `ngc-`/`wing-` prefix.
 */
export function parseInfoReply(value: string, address?: string): WingInfo | null {
	const parts = value.split(',')
	if (parts.length < 6 || parts[0] !== 'WING') return null

	let modelAt = 3
	for (let i = parts.length - 3; i > 3; i--) {
		if (MODEL_PREFIX.test(parts[i])) {
			modelAt = i
			break
		}
	}

	return {
		address: address ?? parts[1],
		name: parts.slice(2, modelAt).join(','),
		modelString: parts[modelAt],
		model: parseModel(parts[modelAt]),
		serial: parts[modelAt + 1],
		firmware: parts.slice(modelAt + 2).join(','),
	}
}

const MODEL_PREFIX = /^(ngc|wing)-/i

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
