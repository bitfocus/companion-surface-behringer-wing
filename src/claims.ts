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

/** New values of one control, set on the WING. */
export interface PartEdit {
	mode?: string
	name?: string
}

/** What was set on the WING for one column: the new values (as ascii) of the settings that changed. */
export interface WingEdit {
	parts: Partial<Record<ControlPart, PartEdit>>
	col?: string
	led?: string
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
 * Takes over custom controls of the chosen banks, one control at a time: puts each in a MIDI mode so that presses
 * and turns are reported as `…/val` changes, and keeps the original settings so they can be put back.
 *
 * - `claim()` takes over every control (the Compact), or the given ones (again, after a reconnect).
 * - `use(control, used)` takes a control over when Companion starts using it and gives it back when Companion
 *   stops (WING and Rack). The changes of one column run in order, so a quick used → empty → used ends right.
 *
 * Originals are read on every takeover, so giving a control back restores the engineer's latest version. A
 * control already in our mode is never recorded as its own original. A column's colour and LED are recorded when
 * its first control is taken over, and restored when its last one is given back.
 *
 * Custom control settings are part of the show (WRP p.177, p.179), so taking over edits the engineer's show and a
 * snapshot recall can undo it. `takeBack()` keeps such a change as the new original and takes the control back.
 */
export class ControlClaims {
	readonly #client: WingOscClient
	readonly #midiChannel: number
	readonly #controls: ClaimedControl[] = []
	readonly #byPath = new Map<string, ClaimedControl>()
	/** Part paths of the controls taken over now */
	readonly #taken = new Set<string>()
	/** Part paths whose latest `use()` asked for a takeover; may run ahead of `#taken` while a change is queued */
	readonly #wanted = new Set<string>()
	/** The pending changes of each column, by column path */
	readonly #queues = new Map<string, Promise<unknown>>()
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
					const control = { bank, column, part, path: partPath(bank, column, part), cc: cc++ % 128 }
					this.#controls.push(control)
					this.#byPath.set(control.path, control)
				}
			}
		}
	}

	/** Every control of the chosen banks, taken over or not. */
	get controls(): readonly ClaimedControl[] {
		return this.#controls
	}

	/** The control at a place, if its bank is one of the chosen ones. */
	control(bank: Bank, column: number, part: ControlPart): ClaimedControl | undefined {
		return this.#byPath.get(partPath(bank, column, part))
	}

	/** The controls taken over now. */
	get taken(): ClaimedControl[] {
		return this.#controls.filter((c) => this.#taken.has(c.path))
	}

	isTaken(control: ClaimedControl): boolean {
		return this.#taken.has(control.path)
	}

	isPending(control: ClaimedControl): boolean {
		return this.#wanted.has(control.path) !== this.#taken.has(control.path)
	}

	/** The controls of a column taken over now, in the bank's order. */
	takenParts(bank: Bank, column: number): ControlPart[] {
		return bank.parts.filter((part) => this.#taken.has(partPath(bank, column, part)))
	}

	/** Whether any control of the column is taken over, so its colour and LED are ours. */
	isColumnTaken(bank: Bank, column: number): boolean {
		return bank.parts.some((part) => this.#taken.has(partPath(bank, column, part)))
	}

	/** Every `…/val` path an event can arrive on: those of the controls taken over. */
	get valPaths(): string[] {
		return this.taken.map((c) => `${c.path}/val`)
	}

	/** Take over every control (or the given ones), recording their originals first. */
	async claim(controls: readonly ClaimedControl[] = this.#controls): Promise<void> {
		await Promise.all(
			controls.map(async (control) => {
				this.#wanted.add(control.path)
				return this.#enqueue(control, async () => this.#take(control))
			}),
		)
		logger.info(`Claimed ${controls.length} controls on MIDI channel ${this.#midiChannel}`)
	}

	/**
	 * Companion uses the control (`true`) or not. A change takes the control over (originals first) or gives it
	 * back (originals restored). Resolves with whether anything was queued, once the change has been sent.
	 */
	async use(control: ClaimedControl, used: boolean): Promise<boolean> {
		if (this.#wanted.has(control.path) === used) return false
		if (used) this.#wanted.add(control.path)
		else this.#wanted.delete(control.path)
		await this.#enqueue(control, async () => {
			// Only the latest wish counts, so a queued change that was undone meanwhile does nothing
			const want = this.#wanted.has(control.path)
			if (want && !this.#taken.has(control.path)) await this.#take(control)
			else if (!want && this.#taken.has(control.path)) this.#giveBack(control)
		})
		return true
	}

	/** Wait until every queued takeover and give-back has been sent. */
	async settled(): Promise<void> {
		await Promise.all(this.#queues.values())
	}

	/**
	 * The engineer changed taken-over settings of a column on the WING (or a snapshot recall did). Their new
	 * values become the originals, so giving the control back restores their latest version, and a changed mode
	 * is switched back to ours. Runs in the column's order with `use()`. Resolves with whether anything of the
	 * column was still taken over; the caller writes Companion's label and colour again.
	 */
	async takeBack(bank: Bank, column: number, edit: WingEdit): Promise<boolean> {
		const first = bank.parts.map((part) => this.control(bank, column, part)).find((c) => c !== undefined)
		if (!first) return false
		let changed = false
		await this.#enqueue(first, async () => {
			for (const [part, values] of Object.entries(edit.parts) as [ControlPart, PartEdit][]) {
				const control = this.control(bank, column, part)
				if (!control || !this.#taken.has(control.path)) continue // given back meanwhile
				const original = this.#originalParts.get(control.path) ?? { mode: undefined, name: undefined }
				if (values.name !== undefined) original.name = values.name
				if (values.mode !== undefined) {
					original.mode = values.mode
					original.midi = MIDI_MODES.has(values.mode) ? await this.#readMidi(control) : undefined
				}
				this.#originalParts.set(control.path, original)
				if (values.mode !== undefined) this.#applyMode(control)
				changed = true
			}
			if ((edit.col !== undefined || edit.led !== undefined) && this.isColumnTaken(bank, column)) {
				const path = columnPath(bank, column)
				const original = this.#originalColumns.get(path) ?? { led: undefined, col: undefined }
				if (edit.col !== undefined) original.col = edit.col
				if (edit.led !== undefined) original.led = edit.led
				this.#originalColumns.set(path, original)
				changed = true
			}
		})
		if (changed) logger.debug(`${columnPath(bank, column)} was changed on the WING; took it back`)
		return changed
	}

	/** Give back every control taken over now. */
	restore(): void {
		const taken = this.taken
		for (const control of taken) this.#giveBack(control)
		logger.info(`Restored ${taken.length} controls`)
	}

	async #enqueue(control: ClaimedControl, step: () => Promise<void>): Promise<void> {
		const key = columnPath(control.bank, control.column)
		const next = (this.#queues.get(key) ?? Promise.resolve()).then(step).catch((e) => {
			logger.warn(`Could not change ${control.path}: ${e}`)
		})
		this.#queues.set(key, next)
		await next
		if (this.#queues.get(key) === next) this.#queues.delete(key)
	}

	async #take(control: ClaimedControl): Promise<void> {
		const column = columnPath(control.bank, control.column)
		const firstOfColumn = !this.isColumnTaken(control.bank, control.column)
		await Promise.all([
			this.#readOriginalPart(control),
			firstOfColumn || !this.#originalColumns.has(column) ? this.#readOriginalColumn(column) : undefined,
		])
		this.#taken.add(control.path)
		this.#applyMode(control)
		logger.debug(`Took over ${control.path}`)
	}

	#giveBack(control: ClaimedControl): void {
		this.#taken.delete(control.path)
		const original = this.#originalParts.get(control.path)
		this.#originalParts.delete(control.path)
		if (original) {
			if (original.mode !== undefined) this.#client.set(`${control.path}/mode`, original.mode)
			if (original.midi) {
				for (const [key, value] of Object.entries(original.midi)) {
					if (value !== undefined) this.#client.set(`${control.path}/${key}`, value)
				}
			}
			if (original.name !== undefined) this.#client.set(`${control.path}/name`, original.name)
		}
		if (this.isColumnTaken(control.bank, control.column)) return

		const column = columnPath(control.bank, control.column)
		const originalColumn = this.#originalColumns.get(column)
		this.#originalColumns.delete(column)
		if (originalColumn?.led !== undefined) this.#client.set(`${column}/led`, originalColumn.led)
		if (originalColumn?.col !== undefined) this.#client.set(`${column}/col`, originalColumn.col)
		logger.debug(`Gave back ${control.path}`)
	}

	async #readOriginalPart(control: ClaimedControl): Promise<void> {
		const get = async (path: string) => this.#client.get(path)
		const [mode, name] = await Promise.all([get(`${control.path}/mode`), get(`${control.path}/name`)])
		if (mode === modeFor(control.part)) {
			// Already ours: from an earlier run that did not restore, or a reconnect. Keep what was recorded before.
			return
		}
		const original: OriginalPart = { mode, name }
		if (mode !== undefined && MIDI_MODES.has(mode)) original.midi = await this.#readMidi(control)
		this.#originalParts.set(control.path, original)
	}

	async #readMidi(control: ClaimedControl): Promise<OriginalPart['midi']> {
		const [ch, cc, note, val] = await Promise.all(
			['ch', 'cc', 'note', 'val'].map(async (k) => this.#client.get(`${control.path}/${k}`)),
		)
		return { ch, cc, note, val }
	}

	async #readOriginalColumn(path: string): Promise<void> {
		const [led, col] = await Promise.all([this.#client.get(`${path}/led`), this.#client.get(`${path}/col`)])
		this.#originalColumns.set(path, { led, col })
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
