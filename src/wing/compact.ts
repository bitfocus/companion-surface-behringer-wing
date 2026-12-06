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

/** How the 16 buttons are arranged as a Companion grid. */
export type CompactGrid = '8x2' | '4x4' | '2x8'

export const COMPACT_GRIDS: ReadonlyArray<{ id: CompactGrid; label: string }> = [
	{ id: '8x2', label: '8 wide × 2 high (two banks per row)' },
	{ id: '4x4', label: '4 × 4 (each bank of 4 is a row)' },
	{ id: '2x8', label: '2 wide × 8 high (as on the console)' },
]

/** Where a button sits on the console: which set (0 = left, 1 = right) and its row in that set (0 = top). */
export interface CompactPhysicalPosition {
	set: 0 | 1
	row: number
}

/**
 * The physical position of button `column` (1..4) of the `bankIndex`-th bank (0..3) of a view.
 * See the assumption above.
 */
export function compactPhysicalPosition(bankIndex: number, column: number): CompactPhysicalPosition {
	const index = column - 1
	return { set: (index % 2) as 0 | 1, row: bankIndex * 2 + Math.floor(index / 2) }
}

/**
 * The Companion grid cell of a physical position, for a grid choice. 2 × 8 is the console as it is; 4 × 4 puts
 * each bank on a row, and 8 × 2 two banks on a row, both in button order.
 */
export function compactGridCell(position: CompactPhysicalPosition, grid: CompactGrid): { row: number; column: number } {
	if (grid === '2x8') return { row: position.row, column: position.set }
	const { bankIndex, column } = compactBankColumn(position)
	if (grid === '4x4') return { row: bankIndex, column: column - 1 }
	return { row: Math.floor(bankIndex / 2), column: (bankIndex % 2) * 4 + column - 1 }
}

/** Stable control id of a physical button, `b1`..`b16`: left set top to bottom, then the right set. */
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
