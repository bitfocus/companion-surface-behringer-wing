interface Slot {
	name: string
	/** The names of an enum, or the range of a number */
	range: readonly string[] | readonly [min: number, max: number]
}

const enumOf = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`)
const int = (name: string, min: number, max: number): Slot => ({ name, range: [min, max] })
const list = (name: string, ...range: string[]): Slot => ({ name, range })

const AREAS = list('area', 'L', 'C', 'R', 'CMPCT', 'RCK', 'EXT', 'VRT')
const SENDS = [...enumOf('BUS', 16), ...enumOf('MAIN', 4), ...enumOf('MTX', 8)]
const TARGETS = [...enumOf('DCA', 16), ...enumOf('FX', 16), ...SENDS, 'AUTOX', 'AUTOY', 'SELCH', 'ACTCH']
const CHANNEL_PAGES = ['HOME', 'INPUT', 'FILT', 'GATE', 'DYN', 'EQ', 'INS1', 'INS2', 'MAIN', 'SEND', 'SND.EQ']
const FX = [list('fx', ...enumOf('FX', 16)), int('par', 1, 41)]
const MIDI_CC = [int('ch', 1, 16), int('cc', 0, 127), int('val', 0, 127)]
const MIDI_NOTE = [int('ch', 1, 16), int('note', 0, 127), int('val', 0, 127)]

/** From the native definitions of a real Compact, FW 3.1.1. A mode that is not here has no settings of its own. */
const SLOTS: Record<string, readonly Slot[]> = {
	MUTE: [int('ch', 1, 76)],
	SOLO: [int('ch', 1, 76)],
	SOF: [int('ch', 1, 76)],
	MGRP: [int('mgrp', 1, 8)],
	DCAMUTE: [int('dca', 1, 16)],
	SPILL: [AREAS, list('tgt', ...TARGETS)],
	FXPAR: FX,
	CHPAGE: [int('ch', 1, 76), list('pg', ...CHANNEL_PAGES)],
	FDRPAGE: [AREAS, int('bank', 1, 21)],
	SHOWCTL: [list('action', 'GO', 'PREV', 'NEXT', 'GOPREV', 'GONEXT')],
	SCENES: [int('tag', 1, 128)],
	MIDICCT: MIDI_CC,
	MIDICCP: MIDI_CC,
	MIDINT: MIDI_NOTE,
	MIDINP: MIDI_NOTE,
	MIDIPGM: [int('ch', 1, 16), int('pgm', 1, 128)],
	FDR: [int('ch', 1, 76)],
	DCA: [int('dca', 1, 16)],
	SSND: [list('send', ...SENDS)],
	FX,
	MIDICC: MIDI_CC,
}

const ALWAYS = ['mode', 'name', '$fname']
const CONTROL_CHILD = /^(\/\$ctl\/user\/[^/]+\/\d\/(?:enc|bu|bd))\/([^/]+)$/

/**
 * The settings of the custom controls depend on their mode. The WING keeps them in up to three slots per control, as a
 * fraction of the range and shared by all modes: after `cc` 6 of 0..127, `tgt` is the 4th of 64 targets.
 */
export class ControlModes {
	readonly #values: Map<string, string>
	readonly #slots = new Map<string, number[]>()

	constructor(values: Map<string, string>) {
		this.#values = values
		for (const path of [...values.keys()]) {
			const [, control, child] = CONTROL_CHILD.exec(path) ?? []
			if (child === 'mode') this.#show(control)
		}
	}

	/** undefined: not a control */
	children(path: string): string[] | undefined {
		if (!this.#values.has(`${path}/mode`) || !CONTROL_CHILD.test(`${path}/mode`)) return undefined
		return [...ALWAYS, ...this.#slotsOf(path).map((slot) => slot.name)]
	}

	/** False for a setting that the control's mode does not have. */
	exists(path: string): boolean {
		const [, control, child] = CONTROL_CHILD.exec(path) ?? []
		return control === undefined || (this.children(control)?.includes(child) ?? true)
	}

	setMode(control: string, mode: string): void {
		const slots = this.#slots.get(control) ?? []
		this.#slotsOf(control).forEach(({ name, range }, i) => {
			const path = `${control}/${name}`
			slots[i] = toFraction(range, this.#values.get(path) ?? '')
			this.#values.delete(path)
		})
		this.#slots.set(control, slots)
		this.#values.set(`${control}/mode`, mode)
		this.#show(control)
	}

	#show(control: string): void {
		this.#slotsOf(control).forEach(({ name, range }, i) => {
			const path = `${control}/${name}`
			if (!this.#values.has(path)) this.#values.set(path, fromFraction(range, this.#slots.get(control)?.[i] ?? 0))
		})
	}

	#slotsOf(control: string): readonly Slot[] {
		return SLOTS[this.#values.get(`${control}/mode`) ?? ''] ?? []
	}
}

/** A value for each setting of the mode. `pick`: 0 up to, but not including, `count` */
export function settingsOf(mode: string, pick: (count: number) => number): Record<string, string> {
	return Object.fromEntries(
		(SLOTS[mode] ?? []).map(({ name, range }) => [
			name,
			isNumeric(range) ? String(range[0] + pick(range[1] - range[0] + 1)) : range[pick(range.length)],
		]),
	)
}

function isNumeric(range: Slot['range']): range is readonly [number, number] {
	return typeof range[0] === 'number'
}

function toFraction(range: Slot['range'], value: string): number {
	if (isNumeric(range)) return (Number(value) - range[0]) / (range[1] - range[0])
	return Math.max(range.indexOf(value), 0) / (range.length - 1)
}

function fromFraction(range: Slot['range'], fraction: number): string {
	if (isNumeric(range)) return String(Math.round(range[0] + fraction * (range[1] - range[0])))
	return range[Math.round(fraction * (range.length - 1))]
}
