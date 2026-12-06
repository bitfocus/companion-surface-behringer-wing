import type { PageRange } from '../page-follower.js'
import { MAX_NAME_LENGTH } from './banks.js'
import { parseHexColor } from './palette.js'

/** What a part shows, as last drawn by Companion. */
export interface PartDisplay {
	text: string | undefined
	color: string | undefined
}

/**
 * Whether Companion uses a control. Empty is blank text (or only spaces) and a black colour: what Companion 5.1
 * draws for a slot with no button, a new untouched button and page buttons. There is no other signal.
 */
export function isUsedDisplay(display: PartDisplay): boolean {
	if ((display.text ?? '').trim() !== '') return true
	const rgb = display.color === undefined ? null : parseHexColor(display.color)
	return rgb !== null && rgb.some((c) => c !== 0)
}

/** Companion text to a WING label: one line, at most 16 characters. A typed `\n` is a line break in Companion. */
export function toWingName(text: string | undefined): string {
	return (text ?? '').replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH)
}

/**
 * The WING label of a page button: `< PAGE` and `PAGE 2/5 >`, or `PAGE 2 >` without a limit. The number counts
 * the mode's pages from 1. ASCII until console check C13 shows whether arrows work.
 */
export function pageButtonLabel(forward: boolean, page: number, range: PageRange): string {
	if (!forward) return '< PAGE'
	const n = page - range.first + 1
	if (range.last === null) return `PAGE ${n} >`
	return `PAGE ${n}/${Math.max(range.first, range.last) - range.first + 1} >`
}
