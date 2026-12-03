/**
 * The WING Compact's custom control buttons: "16 buttons in two vertical sets of 8 with a dedicated LCD"
 * (WRP p.10). The tree has banks of 4 (`U1..U4`, `MM`, `D1..D4`, WRP p.76 fn 67).
 *
 * ASSUMPTION (unverified, research Q9 / checklist C3): the 16 buttons show 4 banks of a view at once.
 * The left set of 8 is the first two banks (top to bottom), the right set the last two:
 *
 *     left set   right set
 *     U1/1       U3/1
 *     U1/2       U3/2
 *     U1/3       U3/3
 *     U1/4       U3/4
 *     U2/1       U4/1
 *     …          …
 *     U2/4       U4/4
 *
 * Everything that depends on this goes through `compactPhysicalPosition`, so a correction is one change.
 */

export const COMPACT_BUTTON_COUNT = 16
export const COMPACT_SET_SIZE = 8

/** How the 16 buttons are arranged as a Companion grid. */
export type CompactGrid = '8x2' | '4x4' | '2x8'

export const COMPACT_GRIDS: ReadonlyArray<{ id: CompactGrid; label: string }> = [
	{ id: '8x2', label: '8 wide × 2 high (each set of 8 is a row)' },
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
	const set = bankIndex < 2 ? 0 : 1
	return { set, row: (bankIndex % 2) * 4 + (column - 1) }
}

/** The Companion grid cell of a physical position, for a grid choice. */
export function compactGridCell(position: CompactPhysicalPosition, grid: CompactGrid): { row: number; column: number } {
	switch (grid) {
		case '2x8':
			return { row: position.row, column: position.set }
		case '4x4':
			return { row: position.set * 2 + Math.floor(position.row / 4), column: position.row % 4 }
		case '8x2':
		default:
			return { row: position.set, column: position.row }
	}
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
	return { bankIndex: position.set * 2 + Math.floor(position.row / 4), column: (position.row % 4) + 1 }
}
