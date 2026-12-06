/**
 * The WING Compact's custom control buttons: "16 buttons in two vertical sets of 8 with a dedicated LCD"
 * (WRP p.10). The tree has banks of 4 (`U1..U4`, `MM`, `D1..D4`, WRP p.76 fn 67).
 *
 * ASSUMPTION (unverified, checklist C3; the user's description of the console, "not confirmed, but closer"):
 * the 16 buttons show the 4 banks of a view at once. Within a bank the buttons are numbered left to right, then
 * top to bottom (`1 2` / `3 4`), so each bank fills two rows across both sets:
 *
 *     left   right
 *     U1/1   U1/2      bank 1 (rows 0–1)
 *     U1/3   U1/4
 *     U2/1   U2/2      bank 2 (rows 2–3)
 *     U2/3   U2/4
 *     U3/1   U3/2      bank 3 (rows 4–5)
 *     U3/3   U3/4
 *     U4/1   U4/2      bank 4 (rows 6–7)
 *     U4/3   U4/4
 *
 * Everything that depends on this goes through `compactPhysicalPosition`, so a correction is one change.
 */

export const COMPACT_BUTTON_COUNT = 16
export const COMPACT_SET_SIZE = 8

/** With page buttons the grid is 7 long instead of 8. */
export type CompactGrid = '2x8' | '8x2'

export const COMPACT_GRIDS: ReadonlyArray<{ id: CompactGrid; label: string }> = [
	{ id: '2x8', label: '2 wide (as on the console)' },
	{ id: '8x2', label: '2 high' },
]

/**
 * The top or the bottom button of each set (left = previous, right = next). Top is U1/1 and U1/2, Bottom is U4/3 and U4/4 in USER mode; in DCA mode Top is D1/1 and D1/2, Bottom is D4/3
 * and D4/4.
 */
export type CompactPageButtons = 'top' | 'bottom' | 'none'

export const COMPACT_PAGE_BUTTONS: ReadonlyArray<{ id: CompactPageButtons; label: string }> = [
	{ id: 'top', label: 'Top' },
	{ id: 'bottom', label: 'Bottom' },
	{ id: 'none', label: 'None' },
]

export function compactPageButtonRow(pageButtons: CompactPageButtons): number | null {
	if (pageButtons === 'top') return 0
	if (pageButtons === 'bottom') return COMPACT_SET_SIZE - 1
	return null
}

/** `set` 0 is the left set; `row` 0 is the top row of the set. */
export interface CompactPhysicalPosition {
	set: 0 | 1
	row: number
}

/** `column` is 1..4, `bankIndex` 0..3. See the assumption above. */
export function compactPhysicalPosition(bankIndex: number, column: number): CompactPhysicalPosition {
	const index = column - 1
	return { set: (index % 2) as 0 | 1, row: bankIndex * 2 + Math.floor(index / 2) }
}

/**
 * The Companion grid cell of a physical position, or null for a page button.
 * - Without page buttons, 2 × 8 is the console as it is, and 8 × 2 puts two banks on a row, in button order.
 * - With page buttons, their row is left out: 2 × 7 is the console without it, and 7 × 2 puts each set on a row.
 */
export function compactGridCell(
	position: CompactPhysicalPosition,
	grid: CompactGrid,
	pageButtons: CompactPageButtons,
): { row: number; column: number } | null {
	const pageRow = compactPageButtonRow(pageButtons)
	if (pageRow !== null) {
		if (position.row === pageRow) return null
		const index = position.row > pageRow ? position.row - 1 : position.row
		return grid === '2x8' ? { row: index, column: position.set } : { row: position.set, column: index }
	}
	if (grid === '2x8') return { row: position.row, column: position.set }
	const { bankIndex, column } = compactBankColumn(position)
	return { row: Math.floor(bankIndex / 2), column: (bankIndex % 2) * 4 + column - 1 }
}

/** `b1`..`b16`: left set top to bottom, then the right set. Stable across modes. */
export function compactControlId(position: CompactPhysicalPosition): string {
	return `b${position.set * COMPACT_SET_SIZE + position.row + 1}`
}

export function parseCompactControlId(id: string): CompactPhysicalPosition | null {
	const match = /^b(\d+)$/.exec(id)
	if (!match) return null
	const n = Number(match[1]) - 1
	if (n < 0 || n >= COMPACT_BUTTON_COUNT) return null
	return { set: n < COMPACT_SET_SIZE ? 0 : 1, row: n % COMPACT_SET_SIZE }
}

/** The inverse of `compactPhysicalPosition`. */
export function compactBankColumn(position: CompactPhysicalPosition): { bankIndex: number; column: number } {
	return { bankIndex: Math.floor(position.row / 2), column: (position.row % 2) * 2 + position.set + 1 }
}

/** The buttons in reading order (left to right, then top to bottom), without the page buttons. */
export function compactReadingOrder(pageButtons: CompactPageButtons): Array<{ bankIndex: number; column: number }> {
	const pageRow = compactPageButtonRow(pageButtons)
	const buttons: Array<{ bankIndex: number; column: number }> = []
	for (let row = 0; row < COMPACT_SET_SIZE; row++) {
		if (row === pageRow) continue
		for (const set of [0, 1] as const) buttons.push(compactBankColumn({ set, row }))
	}
	return buttons
}
