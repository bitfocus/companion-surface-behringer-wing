import { stepPage, WING_PAGE, type PageRange } from '../page-follower.js'
import { MAX_NAME_LENGTH } from './banks.js'
import { parseHexColor } from './palette.js'

/** What a part shows, as last drawn by Companion. */
export interface PartDisplay {
	text: string | undefined
	color: string | undefined
	/** Whether the column's LED is on, whatever the colour says */
	led?: boolean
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
 * A page button's WING label, and whether it goes anywhere from `page`. The label names the page the button goes
 * to, counting the mode's pages from 1: `< PAGE 2` and `PAGE 4 >`. A button that goes nowhere (before the first
 * page without a limit, at a limit without wrapping, or in a range of one page) has an empty label. ASCII until
 * console check C13 shows whether arrows work.
 */
export function pageButtonDisplay(forward: boolean, page: number, range: PageRange): { text: string; goes: boolean } {
	const to = stepPage(page, forward, range)
	if (to === page) return { text: '', goes: false }
	if (to === WING_PAGE) return { text: forward ? 'WING >' : '< WING', goes: true }
	const number = to - range.first + 1
	return { text: forward ? `PAGE ${number} >` : `< PAGE ${number}`, goes: true }
}
