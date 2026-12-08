import { MAX_NAME_LENGTH } from './banks.js'
import { parseHexColor } from './palette.js'

export interface PartDisplay {
	text: string | undefined
	color: string | undefined
	/** Whether the column's LED is on, whatever the colour says */
	led?: boolean
}

/**
 * Empty is blank text (or only spaces) and a black colour: what Companion 5.1
 * draws for a slot with no button, a new untouched button and page buttons. There is no other signal.
 */
export function isUsedDisplay(display: PartDisplay): boolean {
	if ((display.text ?? '').trim() !== '') return true
	const rgb = display.color === undefined ? null : parseHexColor(display.color)
	return rgb !== null && rgb.some((c) => c !== 0)
}

/** A typed `\n` is a line break in Companion; the WING label is one line. */
export function toWingName(text: string | undefined, length = MAX_NAME_LENGTH): string {
	const line = (text ?? '').replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim()
	return [...line].slice(0, length).join('').trimEnd()
}
