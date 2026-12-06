import { holdPage, stepPage, WING_PAGE, type PageRange } from '../page-follower.js'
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

/**
 * A page button's WING label, and whether it goes anywhere from `page`. The label names the page the button goes
 * to, counting the mode's pages from 1: `< PAGE 2` and `PAGE 4 >`. A step into the set from outside it (from home or
 * the WING page) names the set instead; where holding back goes home, back says so.
 * A button that goes nowhere (before the first page without a limit, at a limit without wrapping, or in a range of
 * one page) has an empty label. ASCII until console check C13 shows whether arrows work.
 */
export function pageButtonDisplay(forward: boolean, page: number, range: PageRange): { text: string; goes: boolean } {
	if (page === range.home) {
		if (!forward) return { text: '', goes: false }
		return { text: arrowed(range.set ?? 'USER', forward), goes: true }
	}
	if (!forward && range.home !== undefined && holdPage(page, forward, range) === range.home)
		return { text: 'HOLD HOME', goes: true }
	const to = stepPage(page, forward, range)
	if (to === page) return { text: '', goes: false }
	if (to === WING_PAGE) return { text: forward ? 'WING >' : '< WING', goes: true }
	if (page === WING_PAGE && range.set !== undefined) return { text: arrowed(range.set, forward), goes: true }
	const number = to - range.first + 1
	return { text: forward ? `PAGE ${number} >` : `< PAGE ${number}`, goes: true }
}

function arrowed(name: string, forward: boolean): string {
	const text = toWingName(name, MAX_NAME_LENGTH - ' >'.length)
	return forward ? `${text} >` : `< ${text}`
}
