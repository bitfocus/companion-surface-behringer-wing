import type { ModuleLogger } from '@companion-surface/base'
import { columnPath, partPath, type Bank, type ControlPart } from './wing/banks.js'
import {
	colorSource,
	isColumnWide,
	parsePartSetting,
	partSetting,
	sameValue,
	settingsOfPart,
	type ColumnSetting,
} from './wing/column.js'
import type { WingOscClient } from './wing/osc-client.js'
import { modeFor, type ClaimedControl, type ControlClaims, type WingEdit } from './claims.js'
import { changedParts, TakeBackLog, TakeBackWarnings, WARNING_COLOR } from './warning.js'

/**
 * Companion took a column's controls back after they were changed on the WING (an engineer's edit or a snapshot
 * recall). The new values are kept as the originals, the modes are ours again, and the column shows the warning
 * (COMPANION, red, a blinking LED) for 6 s before Companion's label and colour come back (see warning.ts).
 */
export interface TakeBack {
	bank: Bank
	column: number
	/** Taken over now */
	parts: ControlPart[]
	/** What was changed on the WING */
	settings: ColumnSetting[]
	/** `event`: the WING reported the change. `check`: the 10 s check found it. */
	foundBy: 'event' | 'check'
}

/** So unchanged values are not sent again. */
export interface ColumnWritten {
	names: Partial<Record<ControlPart, string>>
	/** A label the WING keeps in another form: writing `asked` again would only change it to `kept` again */
	unkeptNames?: Partial<Record<ControlPart, { asked: string; kept: string }>>
	col?: number
	led?: number
	/** A button's `val`, which its LED shows; what the WING set it to on a press or release counts too */
	vals?: Partial<Record<ControlPart, number>>
}

/** What Companion writes of a control: its label, and the colour and LED of its column. As last drawn. */
export interface DrawOptions {
	names: boolean
	colors: boolean
}

export interface TakeBackHost {
	readonly client: Pick<WingOscClient, 'get' | 'set' | 'setRecently' | 'isConnected' | 'confirm' | 'ownValues'>
	readonly logger: ModuleLogger
	/** What Companion wrote to each column, by column path; shared, so the warning and unkept values are recorded */
	readonly written: Map<string, ColumnWritten>
	/** The current claims; a change means a new connection, and a check under the old ones is dropped */
	claims(): ControlClaims | null
	stopped(): boolean
	drawOptions(bank: Bank, column: number, part: ControlPart): DrawOptions
	/** Write Companion's labels of `parts`, and its colour and LED if `colors`, even if written before */
	writeCompanion(bank: Bank, column: number, what: { parts: readonly ControlPart[]; colors: boolean }): void
	/** `edit` is what was changed on the WING */
	tookBack(takeBack: TakeBack, edit: WingEdit): void
	/** A button in MIDI mode shows its `val`, not the column's `led`: the blink of the warning's buttons */
	blinkButtons(bank: Bank, column: number, parts: ReadonlySet<ControlPart>, on: boolean): void
	/** After the warning's end writes */
	warningEnded(bank: Bank, column: number): void
}

/** ms. How long to wait before reading again a value that may be a late report of our own Set. */
const CONFIRM_DELAY = 100

/** ms. A take-back of the same value within this time means the WING does not keep what is written. */
const REPEAT_WINDOW = 2000

/**
 * What a warning column goes back to where Companion does not write: what the WING showed before the warning.
 * Companion's own label and colour are written from its draws instead.
 */
interface WarningRestore {
	bank: Bank
	column: number
	/** The controls that showed the warning */
	parts: Set<ControlPart>
	names: Partial<Record<ControlPart, string>>
	col?: string
	led?: string
}

/**
 * Notices when settings of the columns taken over are changed on the WING (an engineer's edit or a snapshot
 * recall), takes them back, and shows the take-back warning. Changes are learned from the setting paths' events
 * (`onValue`) and from the 10 s check (`checkAll`).
 */
export class TakeBacks {
	readonly #host: TakeBackHost
	#settingPaths = new Map<string, { bank: Bank; column: number }>()
	/** Columns being checked after a change event; `again` when another event came meanwhile */
	readonly #checks = new Map<string, { again: boolean }>()
	/** The latest take-back of each setting path, to stop when the WING does not keep what is written */
	readonly #recent = new Map<string, { value: string; at: number }>()
	readonly #warnings: TakeBackWarnings
	/** Only while the column warns */
	readonly #restores = new Map<string, WarningRestore>()
	readonly #unwrittenReports = new Map<string, Set<ColumnSetting>>()
	/** The latest name each name path reported, where the source passes text */
	readonly #reportedNames = new Map<string, string>()
	/** One line per control taken back, or one for a burst */
	readonly #log: TakeBackLog

	constructor(host: TakeBackHost) {
		this.#host = host
		this.#warnings = new TakeBackWarnings({
			led: (bank, column, on) => {
				host.client.set(`${columnPath(bank, column)}/led`, on ? 1 : 0)
				const parts = this.#warnings.parts(bank, column)
				if (parts) host.blinkButtons(bank, column, parts, on)
			},
			ended: (bank, column) => {
				this.endWarning(bank, column)
				host.warningEnded(bank, column)
			},
		})
		this.#log = new TakeBackLog((line) => host.logger.info(line))
	}

	get settingPaths(): Iterable<string> {
		return this.#settingPaths.keys()
	}

	follow(taken: readonly ClaimedControl[]): void {
		const settingPaths = new Map<string, { bank: Bank; column: number }>()
		for (const control of taken) {
			const at = { bank: control.bank, column: control.column }
			const path = columnPath(control.bank, control.column)
			for (const setting of settingsOfPart(control.part)) settingPaths.set(`${path}/${setting}`, at)
		}
		this.#settingPaths = settingPaths
		for (const path of this.#reportedNames.keys()) if (!settingPaths.has(path)) this.#reportedNames.delete(path)
		const columns = new Set([...settingPaths.values()].map((at) => columnPath(at.bank, at.column)))
		for (const path of this.#unwrittenReports.keys()) if (!columns.has(path)) this.#unwrittenReports.delete(path)
	}

	/**
	 * An event: if it is a setting of a column taken over, check that column (one check at a time) and return
	 * true. The warning's own blink is ignored.
	 */
	onValue(path: string, text?: string): boolean {
		const at = this.#settingPaths.get(path)
		if (!at) return false
		if (text !== undefined && path.endsWith('/name')) this.#reportedNames.set(path, text)
		if (path.endsWith('/led') && this.#warnings.parts(at.bank, at.column)) return true
		const columnKey = columnPath(at.bank, at.column)
		const setting = path.slice(columnKey.length + 1) as ColumnSetting
		if (!this.#expected(at.bank, at.column).has(setting)) {
			const reports = this.#unwrittenReports.get(columnKey) ?? new Set()
			this.#unwrittenReports.set(columnKey, reports.add(setting))
		}
		// Mode and name are text, so the value only says that something changed
		this.#onSettingChanged(at.bank, at.column)
		return true
	}

	/**
	 * A fallback for change events that did not come. `afterDrop`: the first check after a reconnect, when a warning's
	 * blink may have been cut off with the LED on.
	 */
	async checkAll(afterDrop = false): Promise<void> {
		const columns = new Map((this.#host.claims()?.taken ?? []).map((c) => [columnPath(c.bank, c.column), c]))
		await Promise.all([...columns.values()].map(async (c) => this.#checkColumn(c.bank, c.column, 'check', afterDrop)))
	}

	warningParts(bank: Bank, column: number): ReadonlySet<ControlPart> | undefined {
		return this.#warnings.parts(bank, column)
	}

	warningName(bank: Bank, column: number): string | undefined {
		return this.#warnings.name(bank, column)
	}

	/**
	 * Show a warning that is not a take-back, such as the setup warning, on every control of the column taken over.
	 * Afterwards the column shows what it would after a take-back warning.
	 */
	async warn(bank: Bank, column: number, name: string): Promise<void> {
		const host = this.#host
		const claims = host.claims()
		if (!claims || !host.client.isConnected) return
		const taken = claims.takenParts(bank, column)
		if (taken.length === 0) return
		// Nothing was changed on the WING, so what the restore reads is not kept as an original
		const restore = await this.#warningRestore(bank, column, taken, taken, new Map(), { parts: {} })
		if (host.stopped() || claims !== host.claims()) return
		this.#restores.set(columnPath(bank, column), restore)
		this.#warnings.start(bank, column, taken, name)
		this.#writeWarning(bank, column)
	}

	/**
	 * A control is being given back: it no longer warns. Returns whether that ended its column's warning; then
	 * call `endWarning` once it is given back.
	 */
	release(bank: Bank, column: number, part: ControlPart): boolean {
		return this.#warnings.release(bank, column, part)
	}

	/**
	 * A warning ended: write Companion's label, colour and LED again where its last draw wrote them, and put back
	 * what the WING showed before the warning where it did not.
	 */
	endWarning(bank: Bank, column: number): void {
		const host = this.#host
		const path = columnPath(bank, column)
		const restore = this.#restores.get(path)
		this.#restores.delete(path)
		// This writes what was taken back once more: a WING that does not keep it reports the same value again
		const now = Date.now()
		for (const [settingPath, recent] of this.#recent) if (settingPath.startsWith(`${path}/`)) recent.at = now
		const claims = host.claims()
		if (!claims?.isColumnTaken(bank, column) || !host.client.isConnected) return
		const taken = claims.takenParts(bank, column)
		const parts = taken.filter((part) => restore?.parts.has(part) ?? true)
		const companionNames = parts.filter((part) => host.drawOptions(bank, column, part).names)
		const source = colorSource(taken)
		const companionColors = source !== undefined && host.drawOptions(bank, column, source).colors
		host.writeCompanion(bank, column, { parts: companionNames, colors: companionColors })

		const written = host.written.get(path)
		for (const part of parts) {
			if (companionNames.includes(part)) continue
			// Not Companion's: no longer defended
			if (written) delete written.names[part]
			const name = restore?.names[part]
			if (name !== undefined) host.client.set(`${path}/${part}/name`, name)
		}
		if (!companionColors) {
			if (written) {
				delete written.col
				delete written.led
			}
			if (restore?.col !== undefined) host.client.set(`${path}/col`, restore.col)
			if (restore?.led !== undefined) host.client.set(`${path}/led`, restore.led)
		}
	}

	/** With its end writes. Returns whether any was shown. */
	endAll(): boolean {
		return this.#warnings.endAll()
	}

	/**
	 * End every warning without writing anything: the connection was lost, or another console answered. What each
	 * column is to show again is kept for `endStoppedWarnings`.
	 */
	stopWarnings(): void {
		this.#warnings.stopAll()
	}

	/** Back on the same claims: write the ends of the warnings stopped while the console could not be reached. */
	endStoppedWarnings(): void {
		for (const { bank, column } of [...this.#restores.values()]) {
			if (!this.#warnings.parts(bank, column)) this.endWarning(bank, column)
		}
	}

	/** New claims: the warnings stopped before belong to the old ones. */
	forgetStoppedWarnings(): void {
		for (const [path, { bank, column }] of this.#restores) {
			if (!this.#warnings.parts(bank, column)) this.#restores.delete(path)
		}
	}

	flushLog(): void {
		this.#log.stop()
	}

	#onSettingChanged(bank: Bank, column: number): void {
		const key = columnPath(bank, column)
		const running = this.#checks.get(key)
		if (running) {
			running.again = true
			return
		}
		const state = { again: false }
		this.#checks.set(key, state)
		const run = async () => {
			do {
				state.again = false
				await this.#checkColumn(bank, column, 'event')
			} while (state.again && !this.#host.stopped())
		}
		run()
			.catch((e) => this.#host.logger.warn(`Checking ${key} failed: ${e}`))
			.finally(() => this.#checks.delete(key))
	}

	/**
	 * What Companion keeps in a column: our mode, and the label, colour and LED it wrote. Values not written yet
	 * are left out, so they are not defended.
	 */
	#expected(bank: Bank, column: number): Map<ColumnSetting, string> {
		const expected = new Map<ColumnSetting, string>()
		const claims = this.#host.claims()
		if (!claims) return expected
		const written = this.#host.written.get(columnPath(bank, column))
		for (const part of claims.takenParts(bank, column)) {
			expected.set(partSetting(part, 'mode'), modeFor(part))
			const name = written?.names[part]
			if (name !== undefined) expected.set(partSetting(part, 'name'), name)
		}
		if (expected.size > 0 && written?.col !== undefined) expected.set('col', String(written.col))
		// The LED of a warning column blinks: what it shows now is our latest blink, so only another value is an edit
		const warning = this.#warnings.parts(bank, column)
		if (expected.size > 0 && warning) expected.set('led', this.#warnings.ledOn ? '1' : '0')
		else if (expected.size > 0 && written?.led !== undefined) expected.set('led', String(written.led))
		return expected
	}

	/**
	 * Read the column's taken-over settings, and take back those changed on the WING: the WING's new values become
	 * the originals, and Companion's mode, label and colour are written again.
	 *
	 * The values are read rather than taken from the event, so our own writes (which the WING may report too) are
	 * seen as unchanged. A value read while a newer write of ours was on its way is left alone: that write's own
	 * event checks it again. The WING reports changes on the same socket and address as it answers a Get, so a
	 * value we set a moment ago may be a late report of that Set: such a value is read once more before it counts.
	 */
	async #checkColumn(bank: Bank, column: number, foundBy: TakeBack['foundBy'], afterDrop = false): Promise<void> {
		const host = this.#host
		const claims = host.claims()
		if (!claims || !host.client.isConnected) return
		const gone = () => host.stopped() || claims !== host.claims()
		const path = columnPath(bank, column)
		const expected = this.#expected(bank, column)
		if (expected.size === 0) return
		await this.#keepUnwritten(bank, column, claims)
		if (gone()) return
		const read = async (settings: ColumnSetting[]) =>
			Promise.all(settings.map(async (setting) => host.client.get(`${path}/${setting}`)))
		/** The settings whose value differs from ours, while ours is still what we expected when reading */
		const differing = (settings: ColumnSetting[], values: (string | undefined)[]) => {
			const now = this.#expected(bank, column)
			const found = new Map<ColumnSetting, string>()
			settings.forEach((setting, i) => {
				const value = values[i]
				const want = expected.get(setting)
				if (value === undefined || want === undefined || now.get(setting) !== want) return
				if (sameValue(setting, value, want)) host.client.confirm(`${path}/${setting}`)
				else found.set(setting, value)
			})
			return found
		}

		const settings = [...expected.keys()]
		const values = await read(settings)
		const found = differing(settings, values)
		if (gone()) return
		await this.#keepOverwrittenNames(bank, column, settings, values, expected)
		if (gone()) return
		const doubtful = [...found].filter(([s, v]) => host.client.setRecently(`${path}/${s}`, v)).map(([s]) => s)
		if (doubtful.length > 0) {
			await new Promise((resolve) => setTimeout(resolve, CONFIRM_DELAY))
			const again = differing(doubtful, await read(doubtful))
			if (gone()) return
			for (const setting of doubtful) if (again.get(setting) !== found.get(setting)) found.delete(setting)
		}

		for (const [setting, value] of found) {
			// A lost mode takes ch, cc and val with it, which only a take-back writes again. The LED has two values,
			// both ours once it blinked, so only a drop shows that an earlier one is a lost Set
			if (isModeSetting(setting) || (setting === 'led' && !afterDrop)) continue
			const settingPath = `${path}/${setting}`
			const ours = host.client.ownValues(settingPath).slice(0, -1)
			if (!ours.some((earlier) => sameValue(setting, value, earlier))) continue
			// Our earlier value: the later Set was lost on the way (a network drop), so it is sent again
			found.delete(setting)
			host.client.set(settingPath, expected.get(setting)!)
		}

		const edit: WingEdit = { parts: {} }
		const changed: ColumnSetting[] = []
		for (const [setting, value] of found) {
			// A mode is never changed by the WING itself, so the same mode again is the engineer or a recall again
			if (!isModeSetting(setting) && this.#isRepeat(`${path}/${setting}`, value)) {
				this.#acceptUnkept(bank, column, setting, value)
				continue
			}
			changed.push(setting)
			addToEdit(edit, setting, value)
		}
		if (changed.length === 0) return

		const taken = claims.takenParts(bank, column)
		const restore = await this.#warningRestore(bank, column, taken, changedParts(taken, changed), found, edit)
		if (gone()) return
		if (!(await claims.takeBack(bank, column, edit))) return
		if (gone()) return
		const parts = claims.takenParts(bank, column)
		// The warning's label and colour are written here, never through the claims, so they are not originals
		this.#restores.set(path, restore)
		this.#warnings.start(bank, column, changedParts(parts, changed))
		this.#writeWarning(bank, column)
		const takeBack: TakeBack = { bank, column, parts, settings: changed, foundBy }
		this.#log.add(takeBack)
		host.tookBack(takeBack, edit)
	}

	/**
	 * What a column is to show again after the warning, where Companion does not write its label or colour: what
	 * the WING shows now. A value the WING changed is the one found; one Companion never wrote is read, and is the
	 * engineer's, so it is added to the edit as an original. A column already warning keeps what it had before.
	 */
	async #warningRestore(
		bank: Bank,
		column: number,
		taken: readonly ControlPart[],
		warned: readonly ControlPart[],
		found: ReadonlyMap<ColumnSetting, string>,
		edit: WingEdit,
	): Promise<WarningRestore> {
		const host = this.#host
		const path = columnPath(bank, column)
		const running = this.#restores.get(path)
		const written = host.written.get(path)
		const restore: WarningRestore = {
			bank,
			column,
			parts: new Set([...(running?.parts ?? []), ...warned]),
			names: { ...running?.names },
			col: running?.col,
			led: running?.led,
		}
		const toRead: ColumnSetting[] = []
		for (const part of warned) {
			if (host.drawOptions(bank, column, part).names) continue
			const changed = found.get(partSetting(part, 'name'))
			if (changed !== undefined) restore.names[part] = changed
			else if (running?.parts.has(part)) continue
			else if (written?.names[part] !== undefined) restore.names[part] = written.names[part]
			else toRead.push(partSetting(part, 'name'))
		}
		const source = colorSource(taken)
		if (source && !host.drawOptions(bank, column, source).colors) {
			for (const setting of ['col', 'led'] as const) {
				const changed = found.get(setting)
				const before = written?.[setting]
				if (changed !== undefined) restore[setting] = changed
				else if (running) continue
				else if (before !== undefined) restore[setting] = String(before)
				else toRead.push(setting)
			}
		}

		const values = await Promise.all(toRead.map(async (setting) => host.client.get(`${path}/${setting}`)))
		toRead.forEach((setting, i) => {
			const value = values[i]
			if (value === undefined) return
			addToEdit(edit, setting, value)
			if (isColumnWide(setting)) restore[setting] = value
			else restore.names[parsePartSetting(setting).part] = value
		})
		return restore
	}

	/**
	 * Settings Companion has not written yet (a Compact mode not shown yet) are the engineer's, so an edit of one
	 * becomes the original; Companion writing it later would otherwise lose it on close.
	 */
	async #keepUnwritten(bank: Bank, column: number, claims: ControlClaims): Promise<void> {
		const host = this.#host
		const path = columnPath(bank, column)
		const settings = [...(this.#unwrittenReports.get(path) ?? [])]
		this.#unwrittenReports.delete(path)
		if (settings.length === 0) return
		const values = await Promise.all(settings.map(async (setting) => host.client.get(`${path}/${setting}`)))
		const now = this.#expected(bank, column)
		const edit: WingEdit = { parts: {} }
		let kept = false
		settings.forEach((setting, i) => {
			const value = values[i]
			if (value === undefined || now.has(setting)) return
			// Written by Companion before it stopped writing labels or colours: still ours, not the engineer's
			if (host.client.ownValues(`${path}/${setting}`).some((own) => sameValue(setting, value, own))) return
			addToEdit(edit, setting, value)
			kept = true
		})
		if (kept) await claims.takeBack(bank, column, edit)
	}

	/**
	 * A name the WING reported, but that reads as ours: the engineer set it just before our label overwrote it, such as
	 * while the control was being taken over. It is the engineer's latest name, so it becomes the original.
	 */
	async #keepOverwrittenNames(
		bank: Bank,
		column: number,
		settings: readonly ColumnSetting[],
		values: readonly (string | undefined)[],
		expected: ReadonlyMap<ColumnSetting, string>,
	): Promise<void> {
		const host = this.#host
		const claims = host.claims()
		const path = columnPath(bank, column)
		const warning = this.#warnings.parts(bank, column)
		for (const [i, setting] of settings.entries()) {
			if (isColumnWide(setting)) continue
			const { part, key } = parsePartSetting(setting)
			const settingPath = `${path}/${setting}`
			const reported = this.#reportedNames.get(settingPath)
			this.#reportedNames.delete(settingPath)
			const ours = expected.get(setting)
			if (key !== 'name' || reported === undefined || warning?.has(part)) continue
			if (values[i] !== ours || reported === ours || host.client.setRecently(settingPath, reported)) continue
			const control = claims?.control(bank, column, part)
			if (control) await claims?.keepOriginalName(control, reported)
		}
	}

	/** The LED is left to the blink. */
	#writeWarning(bank: Bank, column: number): void {
		const host = this.#host
		const parts = this.#warnings.parts(bank, column)
		const name = this.#warnings.name(bank, column)
		if (!parts || name === undefined || !host.client.isConnected) return
		const path = columnPath(bank, column)
		const written = host.written.get(path) ?? { names: {} }
		host.written.set(path, written)
		for (const part of parts) {
			written.names[part] = name
			host.client.set(`${partPath(bank, column, part)}/name`, name)
		}
		written.col = WARNING_COLOR
		host.client.set(`${path}/col`, String(WARNING_COLOR))
	}

	/**
	 * Whether the WING reports the same changed value again right after it was taken back: it does not keep what
	 * we write (it may change a label's form, for example), and taking it back again would loop.
	 */
	#isRepeat(settingPath: string, value: string): boolean {
		const now = Date.now()
		const recent = this.#recent.get(settingPath)
		this.#recent.set(settingPath, { value, at: now })
		if (recent?.value === value && now - recent.at < REPEAT_WINDOW) {
			this.#host.logger.warn(`${settingPath} does not keep the value written to it; leaving it as ${value}`)
			return true
		}
		return false
	}

	/**
	 * Accept a label, colour or LED the WING does not keep as what the column shows, so the 10 s check does not
	 * take it back again. The next change Companion draws is written as usual.
	 */
	#acceptUnkept(bank: Bank, column: number, setting: ColumnSetting, value: string): void {
		const written = this.#host.written.get(columnPath(bank, column))
		if (!written) return
		if (isColumnWide(setting)) {
			const number = Number(value)
			if (Number.isFinite(number)) written[setting] = number
			return
		}
		const { part, key } = parsePartSetting(setting)
		if (key !== 'name') return
		const asked = written.names[part]
		if (asked !== undefined) written.unkeptNames = { ...written.unkeptNames, [part]: { asked, kept: value } }
		written.names[part] = value
	}
}

function isModeSetting(setting: ColumnSetting): boolean {
	return !isColumnWide(setting) && parsePartSetting(setting).key === 'mode'
}

function addToEdit(edit: WingEdit, setting: ColumnSetting, value: string): void {
	if (isColumnWide(setting)) {
		edit[setting] = value
		return
	}
	const { part, key } = parsePartSetting(setting)
	edit.parts[part] = { ...edit.parts[part], [key]: value }
}
