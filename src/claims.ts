import { createModuleLogger } from '@companion-surface/base'
import { columnPath, COLUMN_COUNT, partPath, type Bank, type ControlPart } from './wing/banks.js'
import { ENCODER_CENTRE } from './events/decoder.js'
import type { WingOscClient } from './wing/osc-client.js'

/** The mode a claimed button is put in: MIDI CC, push (WRP p.130). */
export const BUTTON_MODE = 'MIDICCP'
/** The mode a claimed encoder is put in: MIDI CC (WRP p.131). */
export const ENCODER_MODE = 'MIDICC'
/** The MIDI value a claimed button sends when pressed. */
export const BUTTON_PRESS_VALUE = 127

const MIDI_MODES = new Set(['MIDICCT', 'MIDICCP', 'MIDINT', 'MIDINP', 'MIDICC'])

/** What a claimed control looked like before the surface took it over. */
interface OriginalPart {
	mode: string | undefined
	name: string | undefined
	/** Only kept when the original mode was a MIDI mode, because only then do these children exist */
	midi?: { ch?: string; cc?: string; note?: string; val?: string }
}

interface OriginalColumn {
	led: string | undefined
	col: string | undefined
}

export interface ClaimedControl {
	bank: Bank
	column: number
	part: ControlPart
	/** `…/<part>` */
	path: string
	cc: number
}

const logger = createModuleLogger('Claims')

/**
 * Takes over the custom controls of the claimed banks: puts each in a MIDI mode so that presses and turns are
 * reported as `…/val` changes, and keeps the original settings so they can be put back.
 *
 * Custom control settings are part of the show (WRP p.177, p.179), so claiming edits the engineer's show and a
 * snapshot recall can undo it. `verify()` notices that and claims again.
 */
export class ControlClaims {
	readonly #client: WingOscClient
	readonly #midiChannel: number
	readonly #controls: ClaimedControl[] = []
	/** Keyed by part path. Kept across reconnects, so a reconnect never records our own mode as the original. */
	readonly #originalParts = new Map<string, OriginalPart>()
	readonly #originalColumns = new Map<string, OriginalColumn>()

	constructor(client: WingOscClient, banks: readonly Bank[], midiChannel: number) {
		this.#client = client
		this.#midiChannel = midiChannel

		let cc = 0
		for (const bank of banks) {
			for (let column = 1; column <= COLUMN_COUNT; column++) {
				for (const part of bank.parts) {
					// Presses are matched by path, so cc only has to be unique enough not to collide on a MIDI device
					this.#controls.push({ bank, column, part, path: partPath(bank, column, part), cc: cc++ % 128 })
				}
			}
		}
	}

	get controls(): readonly ClaimedControl[] {
		return this.#controls
	}

	/** Every `…/val` path an event can arrive on. */
	get valPaths(): string[] {
		return this.#controls.map((c) => `${c.path}/val`)
	}

	/** Read the originals (once per control), then put every control in its MIDI mode. */
	async claim(): Promise<void> {
		await this.#readOriginals()
		for (const control of this.#controls) this.#applyMode(control)
		logger.info(`Claimed ${this.#controls.length} controls on MIDI channel ${this.#midiChannel}`)
	}

	/**
	 * Check that every control is still in our mode, and claim again those that are not (for example after a
	 * snapshot recall). Returns the controls that were claimed again, so their display can be re-sent.
	 */
	async verify(): Promise<ClaimedControl[]> {
		const lost: ClaimedControl[] = []
		await Promise.all(
			this.#controls.map(async (control) => {
				const mode = await this.#client.get(`${control.path}/mode`)
				if (mode !== undefined && mode !== modeFor(control.part)) lost.push(control)
			}),
		)
		for (const control of lost) {
			logger.info(`${control.path} changed to another mode at the console; claiming it again`)
			this.#applyMode(control)
		}
		return lost
	}

	/** Put back every original setting that was recorded. */
	restore(): void {
		for (const control of this.#controls) {
			const original = this.#originalParts.get(control.path)
			if (!original) continue
			if (original.mode !== undefined) this.#client.set(`${control.path}/mode`, original.mode)
			if (original.midi) {
				for (const [key, value] of Object.entries(original.midi)) {
					if (value !== undefined) this.#client.set(`${control.path}/${key}`, value)
				}
			}
			if (original.name !== undefined) this.#client.set(`${control.path}/name`, original.name)
		}
		for (const [path, original] of this.#originalColumns) {
			if (original.led !== undefined) this.#client.set(`${path}/led`, original.led)
			if (original.col !== undefined) this.#client.set(`${path}/col`, original.col)
		}
		logger.info(`Restored ${this.#originalParts.size} controls`)
	}

	async #readOriginals(): Promise<void> {
		const get = async (path: string) => this.#client.get(path)

		await Promise.all(
			this.#controls.map(async (control) => {
				if (this.#originalParts.has(control.path)) return
				const [mode, name] = await Promise.all([get(`${control.path}/mode`), get(`${control.path}/name`)])
				if (mode === modeFor(control.part)) {
					// Already ours, probably from an earlier run that did not restore. Do not record our own mode.
					return
				}
				const original: OriginalPart = { mode, name }
				if (mode !== undefined && MIDI_MODES.has(mode)) {
					const [ch, cc, note, val] = await Promise.all(
						['ch', 'cc', 'note', 'val'].map(async (k) => get(`${control.path}/${k}`)),
					)
					original.midi = { ch, cc, note, val }
				}
				this.#originalParts.set(control.path, original)
			}),
		)

		const columns = new Set(this.#controls.map((c) => columnPath(c.bank, c.column)))
		await Promise.all(
			[...columns].map(async (path) => {
				if (this.#originalColumns.has(path)) return
				const [led, col] = await Promise.all([get(`${path}/led`), get(`${path}/col`)])
				this.#originalColumns.set(path, { led, col })
			}),
		)
	}

	#applyMode(control: ClaimedControl): void {
		// The mode first: `ch`, `cc` and `val` only exist once the mode is a MIDI mode (WRP p.128–131)
		this.#client.set(`${control.path}/mode`, modeFor(control.part))
		this.#client.set(`${control.path}/ch`, this.#midiChannel)
		this.#client.set(`${control.path}/cc`, control.cc)
		this.#client.set(`${control.path}/val`, control.part === 'enc' ? ENCODER_CENTRE : BUTTON_PRESS_VALUE)
	}
}

export function modeFor(part: ControlPart): string {
	return part === 'enc' ? ENCODER_MODE : BUTTON_MODE
}
