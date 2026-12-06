/**
 * The WING's 12 custom control colours, as `col` 1..12.
 *
 * Neither WRP nor the schema gives RGB values: these are approximations of the console's colour picker.
 * The index offset is unverified (research §2.4, checklist C5): the surface writes `col` as ascii text,
 * which the console takes as the displayed number.
 */
export const PALETTE: ReadonlyArray<{ index: number; name: string; rgb: readonly [number, number, number] }> = [
	{ index: 1, name: 'Gray blue', rgb: [102, 128, 153] },
	{ index: 2, name: 'Medium blue', rgb: [0, 102, 255] },
	{ index: 3, name: 'Dark blue', rgb: [0, 0, 204] },
	{ index: 4, name: 'Turquoise', rgb: [0, 204, 204] },
	{ index: 5, name: 'Green', rgb: [0, 204, 0] },
	{ index: 6, name: 'Olive green', rgb: [128, 153, 0] },
	{ index: 7, name: 'Yellow', rgb: [255, 230, 0] },
	{ index: 8, name: 'Orange', rgb: [255, 128, 0] },
	{ index: 9, name: 'Red', rgb: [255, 0, 0] },
	{ index: 10, name: 'Coral', rgb: [255, 102, 102] },
	{ index: 11, name: 'Pink', rgb: [255, 0, 204] },
	{ index: 12, name: 'Mauve', rgb: [153, 51, 255] },
]

/** Below this brightness (0..255, the max channel) a colour counts as "off". */
const OFF_THRESHOLD = 24

export interface WingColor {
	/** `col` 1..12 */
	index: number
	/** `led` on or off */
	on: boolean
}

export function parseHexColor(hex: string): [number, number, number] | null {
	const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
	if (!match) return null
	const n = parseInt(match[1], 16)
	return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
}

/** `col` for black: Gray blue, the console's default, which the display shows white/grey like an unset control. */
export const NEUTRAL_INDEX = 1

/**
 * Map a Companion colour to the nearest WING palette entry.
 * Black (or near-black) turns the LED off and gives the neutral `col`, because the display shows the colour next
 * to the name whatever the LED does: keeping the old index would leave a stale colour there.
 */
export function toWingColor(hex: string | undefined): WingColor {
	const rgb = hex ? parseHexColor(hex) : null
	if (!rgb || Math.max(...rgb) < OFF_THRESHOLD) return { index: NEUTRAL_INDEX, on: false }

	// Compare normalised colours, so a dim red still maps to red rather than to a dark palette entry
	const max = Math.max(...rgb)
	const norm = rgb.map((c) => (c / max) * 255)

	let best = PALETTE[0]
	let bestDistance = Infinity
	for (const entry of PALETTE) {
		const entryMax = Math.max(...entry.rgb)
		const entryNorm = entry.rgb.map((c) => (c / entryMax) * 255)
		// Weighted Euclidean distance, a cheap approximation of perceived difference
		const dr = norm[0] - entryNorm[0]
		const dg = norm[1] - entryNorm[1]
		const db = norm[2] - entryNorm[2]
		const distance = 2 * dr * dr + 4 * dg * dg + 3 * db * db
		if (distance < bestDistance) {
			bestDistance = distance
			best = entry
		}
	}
	return { index: best.index, on: true }
}
