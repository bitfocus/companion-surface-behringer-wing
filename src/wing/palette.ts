/**
 * The 18 custom control colours of the WING Edit picker, a 6 × 3 grid numbered row by row as `col` 1..18. The order
 * is confirmed by the picker and by snapshot values (`col` 9 red, `col` 13 lime). The RGB values are approximate,
 * sampled from a screenshot: runbook check C5 confirms them on the console.
 */
export const PALETTE: ReadonlyArray<{ index: number; name: string; rgb: readonly [number, number, number] }> = [
	{ index: 1, name: 'Amber', rgb: [0xf2, 0xb8, 0x4a] },
	{ index: 2, name: 'Yellow', rgb: [0xf0, 0xde, 0x50] },
	{ index: 3, name: 'Light blue', rgb: [0x62, 0xc0, 0xfa] },
	{ index: 4, name: 'Blue', rgb: [0x3e, 0x80, 0xf6] },
	{ index: 5, name: 'Slate blue', rgb: [0x4a, 0x64, 0xc8] },
	{ index: 6, name: 'Blue violet', rgb: [0x5a, 0x40, 0xf6] },
	{ index: 7, name: 'Purple', rgb: [0x96, 0x40, 0xf0] },
	{ index: 8, name: 'Magenta', rgb: [0xe6, 0x4c, 0xf0] },
	{ index: 9, name: 'Red', rgb: [0xcc, 0x38, 0x48] },
	{ index: 10, name: 'Orange red', rgb: [0xea, 0x68, 0x48] },
	{ index: 11, name: 'Salmon', rgb: [0xec, 0x80, 0x80] },
	{ index: 12, name: 'Brown', rgb: [0xb2, 0x70, 0x38] },
	{ index: 13, name: 'Lime', rgb: [0xa6, 0xca, 0x44] },
	{ index: 14, name: 'Green', rgb: [0x52, 0xac, 0x52] },
	{ index: 15, name: 'Mint', rgb: [0x78, 0xe4, 0xaa] },
	{ index: 16, name: 'Turquoise', rgb: [0x62, 0xcc, 0xce] },
	{ index: 17, name: 'Grey', rgb: [0x70, 0x70, 0x70] },
	{ index: 18, name: 'Light grey', rgb: [0xe0, 0xe0, 0xe0] },
]

/** Below this brightness (0..255, the max channel) a colour counts as "off". */
const OFF_THRESHOLD = 24

export interface WingColor {
	/** `col` 1..18 */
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

const GREY_INDEX = 17
const LIGHT_GREY_INDEX = 18
/** `col` for black: the display shows light grey like an unset control. */
export const NEUTRAL_INDEX = LIGHT_GREY_INDEX
/** HSV saturation below which a colour counts as grey: the least saturated picker hue (mint) is about 0.47. */
const GREY_SATURATION = 0.25
/** Brightness (0..1) splitting the picker's grey (0.44) from its light grey (0.88). */
const LIGHT_GREY_VALUE = 0.66
/** Enough brightness to tell orange from brown; hue still outweighs it, so a dim colour keeps its hue. */
const VALUE_WEIGHT = 1

interface Hsv {
	hue: number
	saturation: number
	value: number
}

function toHsv([r, g, b]: readonly [number, number, number]): Hsv {
	const max = Math.max(r, g, b)
	const min = Math.min(r, g, b)
	const chroma = max - min
	let hue = 0
	if (chroma > 0) {
		if (max === r) hue = ((g - b) / chroma + 6) % 6
		else if (max === g) hue = (b - r) / chroma + 2
		else hue = (r - g) / chroma + 4
	}
	return { hue: hue * 60, saturation: max === 0 ? 0 : chroma / max, value: max / 255 }
}

const HUES = PALETTE.filter((entry) => entry.index !== GREY_INDEX && entry.index !== LIGHT_GREY_INDEX).map((entry) => ({
	index: entry.index,
	hsv: toHsv(entry.rgb),
}))

/**
 * Hue counts most: the picker's colours are all mid-saturation, so a fully saturated Companion colour is far from
 * every one of them in saturation and only its hue tells them apart.
 */
function distance(a: Hsv, b: Hsv): number {
	const hue = Math.abs(a.hue - b.hue)
	const hueSteps = Math.min(hue, 360 - hue) / 60
	return hueSteps ** 2 + (a.saturation - b.saturation) ** 2 + VALUE_WEIGHT * (a.value - b.value) ** 2
}

/**
 * Map a Companion colour to the nearest WING palette entry.
 * Black (or near-black) turns the LED off and gives the neutral `col`, because the display shows the colour next
 * to the name whatever the LED does: keeping the old index would leave a stale colour there.
 */
export function toWingColor(hex: string | undefined): WingColor {
	const rgb = hex ? parseHexColor(hex) : null
	if (!rgb || Math.max(...rgb) < OFF_THRESHOLD) return { index: NEUTRAL_INDEX, on: false }

	const hsv = toHsv(rgb)
	if (hsv.saturation < GREY_SATURATION) {
		return { index: hsv.value >= LIGHT_GREY_VALUE ? LIGHT_GREY_INDEX : GREY_INDEX, on: true }
	}

	let best = HUES[0]
	let bestDistance = Infinity
	for (const entry of HUES) {
		const d = distance(hsv, entry.hsv)
		if (d < bestDistance) {
			bestDistance = d
			best = entry
		}
	}
	return { index: best.index, on: true }
}
