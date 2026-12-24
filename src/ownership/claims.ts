import { createModuleLogger } from '@companion-surface/base'
import { columnPath, COLUMN_COUNT, partPath, type Bank, type ControlPart } from '../wing/banks.js'
import { BUTTON_UNLIT_VALUE, ENCODER_CENTRE } from '../events/decoder.js'
import { isColumnWide, parsePartSetting, type ColumnSetting } from '../wing/column.js'
import type { Reading, WingLink } from '../wing/link.js'
import type { DrawOptions } from './ownership.js'

/** MIDI CC, push (WRP p.130) */
export const BUTTON_MODE = 'MIDICCP'
/** MIDI CC (WRP p.131) */
export const ENCODER_MODE = 'MIDICC'

const MIDI_MODES = new Set(['MIDICCT', 'MIDICCP', 'MIDINT', 'MIDINP', 'MIDICC'])

/**
 * A setting whose Get had no answer is left out, so the give-back leaves the console's value. The mode never is: a
 * control whose mode can't be read is not claimed, so a give-back never leaves Companion's MIDI mode behind.
 */
interface OriginalPart {
	mode: string
	name?: string
	/** Only kept when the original mode was a MIDI mode, because only then do these children exist */
	midi?: { ch?: string; cc?: string; note?: string; val?: string }
}

interface OriginalColumn {
	led?: string
	col?: string
}

export interface PartEdit {
	mode?: string
	name?: string
}

/** Only the settings that changed on the WING, as ascii. */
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
 * Claims custom controls of the chosen banks, one control at a time: puts each in a MIDI mode so that presses
 * and turns are reported as `…/val` changes, and keeps the original settings so they can be put back.
 *
 * - `claim()` claims every control (the Compact), or the given ones (again, after a reconnect).
 * - `use(control, used)` claims a control when Companion starts using it and gives it back when Companion
 *   stops (WING and Rack). The changes of one column run in order, so a quick used → empty → used ends right.
 *
 * Originals are read on every claim, so giving a control back restores the engineer's latest version. Whether a
 * control is ours is decided by what was recorded, not by its mode: the engineer may use our MIDI mode too. A
 * column's colour and LED are recorded when its first control is claimed, and restored when its last one is
 * given back.
 *
 * Custom control settings are part of the show (WRP p.177, p.179), so a claim edits the engineer's show and a
 * snapshot recall can undo it. `takeBack()` keeps such a change as the new original and takes the control back.
 */
export class ControlClaims {
	readonly #link: Pick<WingLink, 'read' | 'write' | 'unconfirmed'>
	readonly #midiChannel: number
	readonly #writes: (control: ClaimedControl) => DrawOptions
	readonly #controls: ClaimedControl[] = []
	readonly #byPath = new Map<string, ClaimedControl>()
	readonly #taken = new Set<string>()
	/** Runs ahead of `#taken` while a change is queued */
	readonly #wanted = new Set<string>()
	readonly #queueByColumnPath = new Map<string, Promise<unknown>>()
	/** Kept across reconnects, so a reconnect never records our own mode as the original. */
	readonly #originalParts = new Map<string, OriginalPart>()
	readonly #originalColumns = new Map<string, OriginalColumn>()
	/** The originals last written back, in case the console never got them */
	readonly #givenBackParts = new Map<string, OriginalPart>()
	readonly #givenBackColumns = new Map<string, OriginalColumn>()
	/** Logged once until a claim of it succeeds */
	readonly #unreadable = new Set<string>()

	/** `writes`: whether Companion writes the control's label and its column's colour; only those are restored. */
	constructor(
		link: Pick<WingLink, 'read' | 'write' | 'unconfirmed'>,
		banks: readonly Bank[],
		midiChannel: number,
		writes: (control: ClaimedControl) => DrawOptions,
	) {
		this.#link = link
		this.#midiChannel = midiChannel
		this.#writes = writes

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

	get controls(): readonly ClaimedControl[] {
		return this.#controls
	}

	control(bank: Bank, column: number, part: ControlPart): ClaimedControl | undefined {
		return this.#byPath.get(partPath(bank, column, part))
	}

	get taken(): ClaimedControl[] {
		return this.#controls.filter((c) => this.#taken.has(c.path))
	}

	isTaken(control: ClaimedControl): boolean {
		return this.#taken.has(control.path)
	}

	isPending(control: ClaimedControl): boolean {
		return this.#wanted.has(control.path) !== this.#taken.has(control.path)
	}

	takenParts(bank: Bank, column: number): ControlPart[] {
		return bank.parts.filter((part) => this.#taken.has(partPath(bank, column, part)))
	}

	isColumnTaken(bank: Bank, column: number): boolean {
		return bank.parts.some((part) => this.#taken.has(partPath(bank, column, part)))
	}

	/** Its original mode could not be read, so it is not claimed until its next draw, the next check or a reconnect. */
	isUnreadable(control: ClaimedControl): boolean {
		return this.#unreadable.has(control.path)
	}

	get valPaths(): string[] {
		return this.taken.map((c) => `${c.path}/val`)
	}

	async claim(controls: readonly ClaimedControl[] = this.#controls): Promise<void> {
		await Promise.all(
			controls.map(async (control) => {
				this.#wanted.add(control.path)
				return this.#enqueue(control, async () => this.#take(control))
			}),
		)
		if (controls.length === 0) return
		const taken = controls.filter((control) => this.#taken.has(control.path)).length
		logger.info(`Claimed ${taken} controls on MIDI channel ${this.#midiChannel}`)
	}

	/** Resolves with whether anything was queued, once the change has been sent. */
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

	async settled(): Promise<void> {
		await Promise.all(this.#queueByColumnPath.values())
	}

	/**
	 * The engineer changed taken-over settings of a column on the WING (or a snapshot recall did). Their new
	 * values become the originals, so giving the control back restores their latest version, and a changed mode
	 * is switched back to ours. Runs in the column's order with `use()`. Resolves with whether anything of the
	 * column was still claimed; the caller writes Companion's label and colour again.
	 */
	async takeBack(bank: Bank, column: number, edit: WingEdit): Promise<boolean> {
		const first = bank.parts.map((part) => this.control(bank, column, part)).find((c) => c !== undefined)
		if (!first) return false
		let changed = false
		await this.#enqueue(first, async () => {
			for (const [part, values] of Object.entries(edit.parts) as [ControlPart, PartEdit][]) {
				const control = this.control(bank, column, part)
				if (!control || !this.#taken.has(control.path)) continue // given back meanwhile
				const original = this.#originalParts.get(control.path)
				if (!original) continue
				if (values.name !== undefined) original.name = values.name
				if (values.mode !== undefined) {
					Object.assign(original, await this.#withMidi(control, values.mode))
				}
				this.#originalParts.set(control.path, original)
				if (values.mode !== undefined) this.#applyMode(control)
				changed = true
			}
			if ((edit.col !== undefined || edit.led !== undefined) && this.isColumnTaken(bank, column)) {
				const path = columnPath(bank, column)
				const original = this.#originalColumns.get(path) ?? {}
				if (edit.col !== undefined) original.col = edit.col
				if (edit.led !== undefined) original.led = edit.led
				this.#originalColumns.set(path, original)
				changed = true
			}
		})
		if (changed) logger.debug(`${columnPath(bank, column)} was changed on the WING; took it back`)
		return changed
	}

	originalOf(bank: Bank, column: number, setting: ColumnSetting): string | undefined {
		if (isColumnWide(setting)) return this.#originalColumns.get(columnPath(bank, column))?.[setting]
		const { part, key } = parsePartSetting(setting)
		return this.#originalParts.get(partPath(bank, column, part))?.[key]
	}

	async keepOriginalName(control: ClaimedControl, name: string): Promise<void> {
		await this.#enqueue(control, async () => {
			const original = this.#originalParts.get(control.path)
			if (original && this.#taken.has(control.path)) original.name = name
		})
	}

	restore(): void {
		const taken = this.taken
		for (const control of taken) this.#giveBack(control)
		logger.info(`Restored ${taken.length} controls`)
	}

	async #enqueue(control: ClaimedControl, step: () => Promise<void>): Promise<void> {
		const key = columnPath(control.bank, control.column)
		const next = (this.#queueByColumnPath.get(key) ?? Promise.resolve()).then(step).catch((e) => {
			logger.warn(`Could not change ${control.path}: ${e}`)
		})
		this.#queueByColumnPath.set(key, next)
		await next
		if (this.#queueByColumnPath.get(key) === next) this.#queueByColumnPath.delete(key)
	}

	async #take(control: ClaimedControl): Promise<void> {
		const column = columnPath(control.bank, control.column)
		const firstOfColumn = !this.isColumnTaken(control.bank, control.column)
		const stored = this.#originalColumns.get(column)
		const readsColumn = firstOfColumn || !stored || this.#taken.has(control.path)
		const readColumn = async () => (readsColumn ? this.#readOriginalColumn(column, stored) : undefined)
		const [read] = await Promise.all([this.#readOriginalPart(control, readColumn), readColumn()])
		if (!read) {
			this.#wanted.delete(control.path)
			if (firstOfColumn) this.#originalColumns.delete(column)
			if (!this.#unreadable.has(control.path)) {
				logger.warn(`Could not read the mode of ${control.path}; leaving it to the engineer until it is tried again`)
			}
			this.#unreadable.add(control.path)
			return
		}
		this.#unreadable.delete(control.path)
		if (!this.#taken.has(control.path)) this.#keepUndelivered(control, firstOfColumn)
		this.#taken.add(control.path)
		this.#applyMode(control)
		logger.debug(`Took over ${control.path}`)
	}

	/**
	 * A give-back lost in a short drop is sent again only once the drop is noticed. A claim before that reads our own
	 * settings; our channel and CC tell them from the engineer's own MIDI control.
	 */
	#keepUndelivered(control: ClaimedControl, firstOfColumn: boolean): void {
		const column = columnPath(control.bank, control.column)
		const givenBack = this.#givenBackParts.get(control.path)
		const givenBackColumn = this.#givenBackColumns.get(column)
		this.#givenBackParts.delete(control.path)
		if (firstOfColumn) this.#givenBackColumns.delete(column)
		const read = this.#originalParts.get(control.path)
		// Originals that are our settings too, such as after a close without a restore, do not tell a lost give-back
		if (!givenBack || this.#isOurs(control, givenBack) || !this.#isOurs(control, read)) return
		this.#originalParts.set(control.path, givenBack)
		if (firstOfColumn && givenBackColumn) this.#originalColumns.set(column, givenBackColumn)
	}

	#isOurs(control: ClaimedControl, part: OriginalPart | undefined): boolean {
		return (
			part?.mode === modeFor(control.part) &&
			part.midi?.ch === String(this.#midiChannel) &&
			part.midi.cc === String(control.cc)
		)
	}

	#giveBack(control: ClaimedControl): void {
		this.#taken.delete(control.path)
		const original = this.#originalParts.get(control.path)
		this.#originalParts.delete(control.path)
		const writes = this.#writes(control)
		if (original) {
			this.#link.write(`${control.path}/mode`, original.mode)
			if (original.midi) {
				for (const [key, value] of Object.entries(original.midi)) {
					if (value !== undefined) this.#link.write(`${control.path}/${key}`, value)
				}
			}
			if (writes.names && original.name !== undefined) this.#link.write(`${control.path}/name`, original.name)
			this.#givenBackParts.set(control.path, original)
		}
		if (this.isColumnTaken(control.bank, control.column)) return

		const column = columnPath(control.bank, control.column)
		const originalColumn = this.#originalColumns.get(column)
		this.#originalColumns.delete(column)
		if (originalColumn) this.#givenBackColumns.set(column, originalColumn)
		if (writes.colors && originalColumn?.led !== undefined) this.#link.write(`${column}/led`, originalColumn.led)
		if (writes.colors && originalColumn?.col !== undefined) this.#link.write(`${column}/col`, originalColumn.col)
		logger.debug(`Gave back ${control.path}`)
	}

	/** Returns whether the control has an original mode to give back. */
	async #readOriginalPart(control: ClaimedControl, readColumn: () => Promise<void>): Promise<boolean> {
		const [mode, name] = await Promise.all([
			this.#readOriginal(`${control.path}/mode`),
			this.#readOriginal(`${control.path}/name`),
		])
		const recorded = this.#originalParts.get(control.path)
		// Claimed again after a drop, the name may be our label
		if (recorded && name.whose === 'not-ours') recorded.name = name.value
		if (mode.value === undefined) return recorded !== undefined
		if (mode.value === modeFor(control.part) && recorded) return true
		const original: OriginalPart = { mode: mode.value, ...definedOnly({ name: recorded ? recorded.name : name.value }) }
		if (MIDI_MODES.has(mode.value)) {
			Object.assign(original, await this.#withMidi(control, mode.value))
			if (!recorded) original.name = (await this.#value(`${control.path}/name`)) ?? name.value
			await readColumn()
		}
		this.#originalParts.set(control.path, original)
		return true
	}

	/** A mode has no `note` or no `cc`, so reading them takes until the timeout, and the mode may change meanwhile. */
	async #withMidi(control: ClaimedControl, mode: string): Promise<Pick<OriginalPart, 'mode' | 'midi'>> {
		if (!MIDI_MODES.has(mode)) return { mode, midi: undefined }
		const midi = await this.#readMidi(control)
		const { value: now, whose } = await this.#link.read(`${control.path}/mode`)
		return now === undefined || now === mode || whose !== 'not-ours' ? { mode, midi } : this.#withMidi(control, now)
	}

	async #readMidi(control: ClaimedControl): Promise<OriginalPart['midi']> {
		const [ch, cc, note, val] = await Promise.all(
			['ch', 'cc', 'note', 'val'].map(async (k) => this.#value(`${control.path}/${k}`)),
		)
		return { ch, cc, note, val }
	}

	/** `recorded`: the originals so far, when the column is claimed again after a drop and may show our colour and LED */
	async #readOriginalColumn(path: string, recorded?: OriginalColumn): Promise<void> {
		const [led, col] = await Promise.all(
			['led', 'col'].map(async (setting) => {
				const settingPath = `${path}/${setting}`
				const { value, whose } = await this.#readOriginal(settingPath)
				if (whose === 'not-ours') return value
				// Still showing Companion's, as a give-back during a drop is sent again only after the claims
				return recorded ? undefined : (this.#link.unconfirmed(settingPath) ?? value)
			}),
		)
		this.#originalColumns.set(path, { ...recorded, ...definedOnly({ led, col }) })
	}

	/** Once more if the reply is lost: once claimed, the console's value is ours and no longer the original. */
	async #readOriginal(path: string): Promise<Reading> {
		const reading = await this.#link.read(path)
		return reading.value === undefined ? this.#link.read(path) : reading
	}

	async #value(path: string): Promise<string | undefined> {
		return (await this.#link.read(path)).value
	}

	#applyMode(control: ClaimedControl): void {
		// The mode first: `ch`, `cc` and `val` only exist once the mode is a MIDI mode (WRP p.128–131)
		this.#link.write([
			[`${control.path}/mode`, modeFor(control.part)],
			[`${control.path}/ch`, this.#midiChannel],
			[`${control.path}/cc`, control.cc],
			// A button's LED shows its `val`: unlit until the console writes what Companion draws
			[`${control.path}/val`, control.part === 'enc' ? ENCODER_CENTRE : BUTTON_UNLIT_VALUE],
		])
	}
}

function definedOnly<T extends object>(values: T): Partial<T> {
	return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<T>
}

export function modeFor(part: ControlPart): string {
	return part === 'enc' ? ENCODER_MODE : BUTTON_MODE
}
