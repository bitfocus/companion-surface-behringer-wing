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

/** For when the console does not answer which settings the mode has */
const MIDI_SETTINGS: Readonly<Record<string, readonly string[]>> = {
	MIDICCT: ['ch', 'cc', 'val'],
	MIDICCP: ['ch', 'cc', 'val'],
	MIDINT: ['ch', 'note', 'val'],
	MIDINP: ['ch', 'note', 'val'],
	MIDIPGM: ['ch', 'pgm'],
	MIDICC: ['ch', 'cc', 'val'],
}

/**
 * A control whose mode or one of its settings can't be read is not claimed: the give-back would leave Companion's MIDI
 * mode behind, or a button that does something else.
 */
interface OriginalPart {
	mode: string
	name?: string
	/**
	 * What the mode acts on, such as `ch` and `pg`, in the console's order. The WING stores them in places that all modes
	 * share (real Compact, FW 3.1.1), so our `ch` and `cc` overwrite them.
	 */
	settings: Readonly<Record<string, string>>
}

type OriginalFunction = Pick<OriginalPart, 'mode' | 'settings'>
type ClaimsLink = Pick<WingLink, 'read' | 'children' | 'write' | 'unconfirmed'>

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
	readonly #link: ClaimsLink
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
	/** Read back with our channel and CC since these were last written, so another value is not a lost write of ours */
	readonly #confirmed = new Set<string>()

	/** `writes`: whether Companion writes the control's label and its column's colour; only those are restored. */
	constructor(
		link: ClaimsLink,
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

	/**
	 * Its original mode or settings could not be read, so it is not claimed until its next draw, the next check or a
	 * reconnect.
	 */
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
	 * is switched back to ours. If the settings of that mode can't be read, the control is left to the engineer, see
	 * `isUnreadable()`. Runs in the column's order with `use()`. Resolves with whether anything of the column was still
	 * claimed; the caller writes Companion's label and colour again.
	 */
	async takeBack(bank: Bank, column: number, edit: WingEdit): Promise<boolean> {
		const first = bank.parts.map((part) => this.control(bank, column, part)).find((c) => c !== undefined)
		if (!first) return false
		let changed = false
		await this.#enqueue(first, async () => {
			// First, as leaving the column's last control puts its colour back
			if ((edit.col !== undefined || edit.led !== undefined) && this.isColumnTaken(bank, column)) {
				const path = columnPath(bank, column)
				const original = this.#originalColumns.get(path) ?? {}
				if (edit.col !== undefined) original.col = edit.col
				if (edit.led !== undefined) original.led = edit.led
				this.#originalColumns.set(path, original)
				changed = true
			}
			for (const [part, values] of Object.entries(edit.parts) as [ControlPart, PartEdit][]) {
				const control = this.control(bank, column, part)
				if (!control || !this.#taken.has(control.path)) continue // given back meanwhile
				const original = this.#originalParts.get(control.path)
				if (!original) continue
				if (values.name !== undefined) original.name = values.name
				changed = true
				if (values.mode === undefined) continue
				const own = await this.#readFunction(control, values.mode)
				if (own) {
					Object.assign(original, await this.#withoutLostClaim(control, own, original))
					this.#applyMode(control)
				} else this.#leave(control)
			}
		})
		if (changed) logger.debug(`${columnPath(bank, column)} was changed on the WING; took it back`)
		return changed
	}

	/**
	 * Of `parts`, which read as in our mode, those with another channel or CC: a snapshot recall brought back the
	 * engineer's own MIDI control, which does not change the mode.
	 */
	async withOtherMidi(bank: Bank, column: number, parts: readonly ControlPart[]): Promise<ControlPart[]> {
		const other = await Promise.all(parts.map(async (part) => this.#hasOtherMidi(this.control(bank, column, part)!)))
		return parts.filter((_, i) => other[i])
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
		const isRead = await this.#readOriginalPart(control)
		if (isRead || this.#taken.has(control.path)) {
			// Last, as reading the settings again after a lost reply takes seconds, in which the engineer may change them
			await Promise.all([
				this.#readOriginalName(control),
				readsColumn ? this.#readOriginalColumn(column, stored) : undefined,
			])
		}
		if (!isRead) {
			this.#leave(control)
			return
		}
		this.#unreadable.delete(control.path)
		if (!this.#taken.has(control.path)) this.#keepUndelivered(control, firstOfColumn)
		this.#taken.add(control.path)
		this.#applyMode(control)
		logger.debug(`Took over ${control.path}`)
	}

	/** Until it is tried again. What Companion wrote besides the mode is put back if the control was claimed. */
	#leave(control: ClaimedControl): void {
		this.#wanted.delete(control.path)
		if (this.#taken.has(control.path)) this.#release(control, this.#originalParts.get(control.path))
		if (!this.#unreadable.has(control.path)) {
			logger.warn(`Could not read the settings of ${control.path}; leaving it to the engineer until it is tried again`)
		}
		this.#unreadable.add(control.path)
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
		if (!givenBack || this.#isOurs(control, givenBack) || !this.#isUndelivered(control, givenBack, read)) return
		this.#originalParts.set(control.path, givenBack)
		if (firstOfColumn && givenBackColumn) this.#originalColumns.set(column, givenBackColumn)
	}

	/** A give-back whose mode alone was lost still wrote its `ch` or `cc` over ours. */
	#isUndelivered(control: ClaimedControl, givenBack: OriginalPart, read: OriginalPart | undefined): boolean {
		if (this.#isOurs(control, read)) return true
		if (read?.mode !== modeFor(control.part) || givenBack.mode === read.mode) return false
		const { ch, cc } = givenBack.settings
		return (
			[String(this.#midiChannel), ch].includes(read.settings.ch) && [String(control.cc), cc].includes(read.settings.cc)
		)
	}

	#isOurs(control: ClaimedControl, part: OriginalPart | undefined): boolean {
		return (
			part?.mode === modeFor(control.part) &&
			part.settings.ch === String(this.#midiChannel) &&
			part.settings.cc === String(control.cc)
		)
	}

	#giveBack(control: ClaimedControl): void {
		const original = this.#originalParts.get(control.path)
		if (original) {
			// The mode first: its settings only exist once it is set
			this.#link.write([
				[`${control.path}/mode`, original.mode],
				...Object.entries(original.settings).map(([key, value]) => [`${control.path}/${key}`, value] as const),
			])
			this.#givenBackParts.set(control.path, original)
		}
		this.#release(control, original)
		logger.debug(`Gave back ${control.path}`)
	}

	/** Puts back the name, and the column's colour and LED with its last control. */
	#release(control: ClaimedControl, original: OriginalPart | undefined): void {
		this.#taken.delete(control.path)
		this.#confirmed.delete(control.path)
		this.#originalParts.delete(control.path)
		const writes = this.#writes(control)
		if (writes.names && original?.name !== undefined) this.#link.write(`${control.path}/name`, original.name)
		if (this.isColumnTaken(control.bank, control.column)) return

		const column = columnPath(control.bank, control.column)
		const originalColumn = this.#originalColumns.get(column)
		this.#originalColumns.delete(column)
		if (originalColumn) this.#givenBackColumns.set(column, originalColumn)
		if (writes.colors && originalColumn?.led !== undefined) this.#link.write(`${column}/led`, originalColumn.led)
		if (writes.colors && originalColumn?.col !== undefined) this.#link.write(`${column}/col`, originalColumn.col)
	}

	/** Returns whether the control has an original mode, with its settings, to give back. */
	async #readOriginalPart(control: ClaimedControl): Promise<boolean> {
		const { value: mode } = await this.#readOriginal(`${control.path}/mode`)
		const recorded = this.#originalParts.get(control.path)
		if (mode === undefined) return recorded !== undefined
		if (mode === modeFor(control.part) && recorded && !(await this.#hasOtherMidi(control))) return true
		const own = await this.#readFunction(control, mode)
		if (!own) return false
		const original = recorded ? await this.#withoutLostClaim(control, own, recorded) : own
		this.#originalParts.set(control.path, { ...original, ...definedOnly({ name: recorded?.name }) })
		return true
	}

	/** A claim whose mode alone was lost wrote its `ch`, `cc` and `val` into the settings of the original mode. */
	async #withoutLostClaim(
		control: ClaimedControl,
		own: OriginalFunction,
		recorded: OriginalFunction,
	): Promise<OriginalFunction> {
		if (this.#isOurs(control, own)) return recorded
		if (own.mode !== recorded.mode || this.#confirmed.has(control.path)) return own
		const settings = await Promise.all(
			Object.entries(own.settings).map(async ([name, value]) => {
				const { whose } = await this.#link.read(`${control.path}/${name}`)
				return [name, whose === 'ours' ? (recorded.settings[name] ?? value) : value] as const
			}),
		)
		return { mode: own.mode, settings: Object.fromEntries(settings) }
	}

	/** `mode`: as just read. Resolves undefined when a setting can't be read. */
	async #readFunction(control: ClaimedControl, mode: string): Promise<OriginalFunction | undefined> {
		const settings = await this.#readSettings(control, mode)
		const now = await this.#value(`${control.path}/mode`)
		if (now !== undefined && now !== mode) return this.#readFunction(control, now)
		return settings && { mode, settings }
	}

	async #readSettings(control: ClaimedControl, mode: string): Promise<OriginalPart['settings'] | undefined> {
		const names = await this.#settingNames(control, mode)
		// The mode of a give-back may have arrived before a drop, and its settings not
		const isGivenBack = !this.#taken.has(control.path) && this.#link.unconfirmed(`${control.path}/mode`) === mode
		const settings = await Promise.all(
			(names ?? []).map(async (name) => {
				const path = `${control.path}/${name}`
				const { value } = await this.#readOriginal(path)
				return [name, (isGivenBack ? this.#link.unconfirmed(path) : undefined) ?? value] as const
			}),
		)
		if (!names || settings.some(([, value]) => value === undefined)) return undefined
		return Object.fromEntries(settings) as Record<string, string>
	}

	async #settingNames(control: ClaimedControl, mode: string): Promise<readonly string[] | undefined> {
		const children = (await this.#link.children(control.path)) ?? (await this.#link.children(control.path))
		if (!children?.includes('mode')) return MIDI_SETTINGS[mode]
		// `$` marks what is read-only
		return children.filter((name) => name !== 'mode' && name !== 'name' && !name.startsWith('$'))
	}

	async #confirm(control: ClaimedControl): Promise<void> {
		const mode = await this.#value(`${control.path}/mode`)
		if (mode === modeFor(control.part)) await this.#hasOtherMidi(control)
	}

	/** Notes when they read as ours, so a later difference counts. */
	async #hasOtherMidi(control: ClaimedControl): Promise<boolean> {
		const [ch, cc] = await Promise.all(['ch', 'cc'].map(async (key) => this.#value(`${control.path}/${key}`)))
		if (ch === undefined || cc === undefined || !this.#taken.has(control.path)) return false
		if (ch !== String(this.#midiChannel) || cc !== String(control.cc)) return this.#confirmed.has(control.path)
		this.#confirmed.add(control.path)
		return false
	}

	async #readOriginalName(control: ClaimedControl): Promise<void> {
		const original = this.#originalParts.get(control.path)
		const { value, whose } = await this.#readOriginal(`${control.path}/name`)
		if (!original || value === undefined) return
		// Claimed again after a drop, the name may be our label
		if (!this.#taken.has(control.path) || whose === 'not-ours') original.name = value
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
		this.#confirmed.delete(control.path)
		// The mode first: `ch`, `cc` and `val` only exist once the mode is a MIDI mode (WRP p.128–131)
		this.#link.write([
			[`${control.path}/mode`, modeFor(control.part)],
			[`${control.path}/ch`, this.#midiChannel],
			[`${control.path}/cc`, control.cc],
			// A button's LED shows its `val`: unlit until the console writes what Companion draws
			[`${control.path}/val`, control.part === 'enc' ? ENCODER_CENTRE : BUTTON_UNLIT_VALUE],
		])
		void this.#confirm(control)
	}
}

function definedOnly<T extends object>(values: T): Partial<T> {
	return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<T>
}

export function modeFor(part: ControlPart): string {
	return part === 'enc' ? ENCODER_MODE : BUTTON_MODE
}
