import { parseValPath, type ControlRef } from '../wing/banks.js'

/** The value an encoder is parked at, so that turns either way can be read as a change. */
export const ENCODER_CENTRE = 64
/**
 * A button in MIDI CC mode shows its `val` on its LED and ignores the column's `led` (real Compact, FW 3.1.1:
 * `val` 127 lit, 0 unlit). The plugin lights a button with 126, not 127, so a press (127) is always a change and
 * is reported even if the console only reports changes, and so the plugin's own writes are never presses.
 * Assumed, unverified: 126 lights the LED as 127 does, and a press sets 127 and a release 0 whatever was written.
 */
export const BUTTON_LIT_VALUE = 126
export const BUTTON_UNLIT_VALUE = 0

/** When an encoder gets this close to either end, park it at the centre again. */
const ENCODER_EDGE = 16

export type ControlInput =
	| { type: 'down'; ref: ControlRef }
	| { type: 'up'; ref: ControlRef }
	| { type: 'rotate'; ref: ControlRef; delta: number }

/**
 * Turns `…/val` changes into presses, releases and turns.
 *
 * - Buttons in `MIDICCP` push `val` 127 on press and 0 on release (#19, real Compact, U1/1).
 *   Any value above 0 counts as pressed, except {@link BUTTON_LIT_VALUE}: that is the plugin lighting the LED.
 * - Encoders in `MIDICC` report an absolute 0..127 `val` (WRP p.131, unverified). The delta is the change
 *   since the last value. Near either end the encoder is asked to re-centre, through `onRecentre`, so that it
 *   never sticks at 0 or 127. Whether a Set of `enc/val` moves the console's own counter is checklist item C10.
 */
export class ControlInputDecoder {
	readonly #pressed = new Set<string>()
	readonly #encoderValues = new Map<string, number>()
	/** Encoders asked to re-centre whose next value may count from the old value or from the centre */
	readonly #recentring = new Set<string>()

	constructor(private readonly onRecentre: (valPath: string) => void) {}

	/** So the first turn has a reference. */
	setEncoderValue(valPath: string, value: number): void {
		this.#encoderValues.set(valPath, value)
	}

	reset(): void {
		this.#pressed.clear()
		this.#encoderValues.clear()
		this.#recentring.clear()
	}

	decode(path: string, value: number): ControlInput | null {
		const ref = parseValPath(path)
		if (!ref) return null

		if (ref.part === 'enc') return this.#decodeEncoder(path, ref, value)

		if (value === BUTTON_LIT_VALUE) return null
		const isDown = value > 0
		const wasDown = this.#pressed.has(path)
		if (isDown === wasDown) return null // Repeated value, for example a `$` twin or a re-sent event
		if (isDown) this.#pressed.add(path)
		else this.#pressed.delete(path)
		return { type: isDown ? 'down' : 'up', ref }
	}

	/**
	 * A re-centre (a Set of `val` to 64) races with the turns still coming from the console: the next value may
	 * count from before the re-centre (110 -> 113) or after it (64 -> 67). Taking the smaller of the two steps
	 * reads both right, where counting only from 64 turned 113 into a jump of +49.
	 */
	#decodeEncoder(path: string, ref: ControlRef, value: number): ControlInput | null {
		const previous = this.#encoderValues.get(path) ?? ENCODER_CENTRE
		let delta = value - previous
		if (this.#recentring.has(path)) {
			const fromCentre = value - ENCODER_CENTRE
			if (Math.abs(fromCentre) <= Math.abs(delta)) {
				delta = fromCentre
				this.#recentring.delete(path) // the re-centre has landed
			}
		}
		this.#encoderValues.set(path, value)

		if (value <= ENCODER_EDGE || value >= 127 - ENCODER_EDGE) {
			this.#recentring.add(path)
			this.onRecentre(path)
		}
		delta = Math.round(delta)
		return delta === 0 ? null : { type: 'rotate', ref, delta }
	}

	releaseAll(): ControlRef[] {
		const held = this.heldControls()
		this.#pressed.clear()
		return held
	}

	release(valPath: string): ControlRef | null {
		if (!this.#pressed.delete(valPath)) return null
		return parseValPath(valPath)
	}

	get heldValPaths(): string[] {
		return [...this.#pressed]
	}

	heldControls(): ControlRef[] {
		return [...this.#pressed].map((p) => parseValPath(p)).filter((r): r is ControlRef => r !== null)
	}
}
