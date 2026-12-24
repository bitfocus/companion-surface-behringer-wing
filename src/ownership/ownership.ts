import EventEmitter from 'node:events'
import { createModuleLogger, type ModuleLogger } from '@companion-surface/base'
import { columnPath, COLUMN_COUNT, partPath, type Bank, type ControlPart, type View } from '../wing/banks.js'
import {
	colorSource,
	isColumnWide,
	parsePartSetting,
	partSetting,
	sameValue,
	settingsOfPart,
	type ColumnSetting,
} from '../wing/column.js'
import type { WingLink } from '../wing/link.js'
import { toWingColor } from '../wing/palette.js'
import { isUsedDisplay, toWingName, type PartDisplay } from '../wing/display.js'
import { BUTTON_LIT_VALUE, BUTTON_UNLIT_VALUE } from '../events/decoder.js'
import { setupProblems, type ConnectionConfig } from '../config.js'
import { hasWingPage } from '../navigator/ranges.js'
import { modeFor, ControlClaims, type ClaimedControl, type WingEdit } from './claims.js'
import {
	changedParts,
	PAGE_LOCK_WARNING_NAME,
	SETUP_WARNING_NAME,
	TakeBackLog,
	TakeBackWarnings,
	WARNING_COLOR,
} from './warning.js'

export type { WingEdit } from './claims.js'

/**
 * Companion took a column's controls back after they were changed on the WING (an engineer's edit or a snapshot
 * recall). The new values are kept as the originals, the modes are ours again, and the column shows the warning
 * (COMPANION, red, a blinking LED) for 6 s before Companion's label and colour come back (see warning.ts).
 */
export interface TakeBack {
	bank: Bank
	column: number
	parts: ControlPart[]
	settings: ColumnSetting[]
	/** `event`: the WING reported the change. `check`: the 10 s check found it. */
	foundBy: 'event' | 'check'
}

/** What Companion writes of a control: its label, and the colour and LED of its column. */
export interface DrawOptions {
	names: boolean
	colors: boolean
}

export interface Control {
	bank: Bank
	column: number
	part: ControlPart
}

/** A control the plugin draws itself. A page button with no display is held without being written. */
export interface PluginControl extends Control {
	kind: 'page' | 'menu'
	display?: PartDisplay
}

/** Where a press goes. `nowhere`: a setup hold, which Companion does not use. */
export type Route = 'companion' | 'navigator' | 'nowhere'

export interface OwnershipEvents {
	/** `edit` is what was changed on the WING */
	takenBack: [takeBack: TakeBack, edit: WingEdit]
	/** `released`: `val` paths no longer claimed, whose release no longer comes. `encoders`: newly claimed. */
	claimsChanged: [change: { released: string[]; encoders: string[] }]
}

/** So unchanged values are not sent again. */
interface ColumnWritten {
	names: Partial<Record<ControlPart, string>>
	/** A label the WING keeps in another form: writing `asked` again would only change it to `kept` again */
	unkeptNames?: Partial<Record<ControlPart, { asked: string; kept: string }>>
	col?: number
	led?: number
	/** A button's `val`, which its LED shows; what the WING set it to on a press or release counts too */
	vals?: Partial<Record<ControlPart, number>>
}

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

/** ms. A take-back of the same value within this time means the WING does not keep what is written. */
const REPEAT_WINDOW = 2000
const SETUP_WARNING_COLUMN = 1
/** ms. After Companion's redraw that follows a release. */
const RELIGHT_FALLBACK_MS = 300
/** ms. After the claim's `val` 0 and the time in which the link takes a release for its echo. */
const HIDDEN_RELEASE_MS = 200
const BUTTON_PRESSED_VALUE = 127
// The WING shows an empty name as its own `CC…` label; a space shows blank and is kept as written
const BLANK_NAME = ' '

/**
 * Which custom controls Companion holds, and keeping them that way when the WING changes them (see GLOSSARY.md,
 * control ownership). Callers say what each control shows and whether Companion or the plugin draws it; this claims
 * and gives back controls, writes their columns, takes back what the engineer or a snapshot recall changed, shows the
 * warnings, and says where each press goes.
 */
export class ControlOwnership extends EventEmitter<OwnershipEvents> {
	readonly #link: WingLink
	readonly #logger: ModuleLogger
	readonly #isHeld: (valPath: string) => boolean
	#config: ConnectionConfig
	#stopped = false
	#claims: ControlClaims | null = null
	#views: View[] = []
	/** Set aside while a console of another type answers, for when the configured one comes back */
	#parked: {
		claims: ControlClaims
		views: View[]
		written: Map<string, ColumnWritten>
		onWingPage: Set<string>
	} | null = null

	readonly #display = new Map<string, PartDisplay>()
	readonly #written = new Map<string, ColumnWritten>()
	/** Whether the last draw wrote label and colour (the surface's settings) */
	readonly #drawOptions = new Map<string, DrawOptions>()
	/** The plugin's own, so always used */
	#pageButtonPaths = new Set<string>()
	readonly #awaitingDraw = new Set<string>()
	#onWingPage = new Set<string>()
	#claimedValPaths = new Set<string>()
	readonly #relightTimers = new Set<NodeJS.Timeout>()
	/** Controls claimed for the setup warning whether Companion uses them or not, by path */
	#setupHolds = new Set<string>()
	/** The set menu's buttons, by path: the plugin's own while it is shown, as the page buttons */
	#menuPaths = new Set<string>()
	/** Menu buttons being given back, before Companion may claim them again */
	readonly #leavingMenu = new Set<string>()

	#settingPaths = new Map<string, { bank: Bank; column: number }>()
	/** Columns being checked after a change event; `again` when another event came meanwhile */
	readonly #checks = new Map<string, { again: boolean; done: Promise<void> }>()
	/** The latest take-back of each setting path, to stop when the WING does not keep what is written */
	readonly #recent = new Map<string, { value: string; at: number }>()
	readonly #warnings: TakeBackWarnings
	/** Only while the column warns */
	readonly #restores = new Map<string, WarningRestore>()
	readonly #unwrittenReports = new Map<string, Set<ColumnSetting>>()
	/** Setting paths put back at the end of a warning and not defended, so a lost write is looked for once */
	readonly #putBack = new Set<string>()
	/** The settings the WING reported as changed since their column was last checked */
	readonly #reported = new Map<string, Set<ColumnSetting>>()
	/** The latest name each name path reported, where the source passes text */
	readonly #reportedNames = new Map<string, string>()
	/** One line per control taken back, or one for a burst */
	readonly #log: TakeBackLog
	/** Since the connection started or the settings were last saved */
	#pageLockShown = false

	/** `isHeld`: the button is down on the WING; its `val` is then left to the WING. */
	constructor(link: WingLink, config: ConnectionConfig, isHeld: (valPath: string) => boolean) {
		super()
		this.#link = link
		this.#config = config
		this.#isHeld = isHeld
		this.#logger = createModuleLogger(`Ownership/${config.address}`)
		this.#warnings = new TakeBackWarnings({
			led: (bank, column, on) => {
				link.write(`${columnPath(bank, column)}/led`, on ? 1 : 0)
				const parts = this.#warnings.parts(bank, column)
				if (parts) this.#blinkButtons(bank, column, parts, on)
			},
			ended: (bank, column) => {
				this.#endWarning(bank, column)
				this.#releaseSetupHolds(bank, column)
			},
		})
		this.#log = new TakeBackLog((line) => this.#logger.info(line))
	}

	get views(): readonly View[] {
		return this.#views
	}

	get claimedPaths(): string[] {
		return this.#claims?.taken.map((control) => control.path) ?? []
	}

	get watchedPaths(): string[] {
		return [...(this.#claims?.valPaths ?? []), ...this.#settingPaths.keys()]
	}

	/**
	 * A new connection to the configured console. After a drop the same views go on with the originals kept;
	 * otherwise the claims start over. Resolves with whether they went on, or undefined once closing.
	 */
	async connect(views: View[]): Promise<boolean | undefined> {
		this.#clearRelightTimers()
		const banks = views.flatMap((v) => v.banks)
		if (this.#parked && !this.#claims) {
			this.#claims = this.#parked.claims
			this.#views = this.#parked.views
			this.#onWingPage = this.#parked.onWingPage
			for (const [path, written] of this.#parked.written) this.#written.set(path, written)
		}
		this.#parked = null
		const resumed = this.#claims !== null && this.#views.map((v) => v.id).join() === views.map((v) => v.id).join()
		if (!resumed) {
			this.#claims = new ControlClaims(this.#link, banks, this.#config.midiChannel, (control) =>
				this.#restoreOptionsOf(control),
			)
			this.#onWingPage = new Set(hasWingPage(this.#config) ? views.map((v) => v.id) : [])
			this.#written.clear()
		}
		const claims = this.#claims!
		this.#views = views
		this.#warnings.stopAll()
		this.#claimedValPaths = new Set()
		this.#setupHolds = new Set()
		this.#follow([])

		// The Compact: every control, unless it claims only what is used. Else only what was claimed before a
		// reconnect; the rest follows Companion's draws
		await (this.#claimsControlByControl ? claims.claim(claims.taken) : claims.claim())
		if (this.#stopped) return undefined
		this.#forgetLeft(claims.controls)
		if (resumed) this.#endStoppedWarnings()
		else this.#forgetStoppedWarnings()
		this.#relight()
		if (this.#claimsControlByControl) {
			this.#reconcile()
			this.#reconcileControls((control) => claims.isUnreadable(control))
		}
		this.#onClaimsChanged()
		if (resumed) this.checkUnwritten()
		return resumed
	}

	/** Only settings that apply without a reconnect. */
	setConfig(config: ConnectionConfig): void {
		this.#config = config
		this.#pageLockShown = false
		if (config.model === 'compact' && !hasWingPage(config)) this.#onWingPage = new Set()
		this.#reconcile()
	}

	/** The WING stopped answering: warnings stop without their end writes, which follow on reconnect. */
	lose(): void {
		this.#clearRelightTimers()
		this.#warnings.stopAll()
		this.#log.stop()
	}

	/** Hold nothing on a console of another type; what was held is kept for when the configured one comes back. */
	refuse(): void {
		if (this.#claims) {
			const written = new Map(this.#written)
			this.#parked = { claims: this.#claims, views: this.#views, written, onWingPage: this.#onWingPage }
		}
		this.#claims = null
		this.#onWingPage = new Set()
		this.#claimedValPaths = new Set()
		this.#setupHolds = new Set()
		this.#menuPaths = new Set()
		this.#follow([])
		this.#views = []
		this.#warnings.stopAll()
		this.#written.clear()
	}

	/**
	 * Ends the warnings, gives back every control if `restoreOnClose`, and setup holds and the set menu always.
	 * Nothing is claimed afterwards. Resolves with whether anything was written.
	 */
	async close(): Promise<boolean> {
		if (this.#stopped) return false
		this.#stopped = true
		this.#clearRelightTimers()
		this.#log.stop()
		const toGiveBack =
			this.#claims?.controls.filter(
				(control) =>
					this.#isSetupHoldOnly(control) ||
					this.#menuPaths.has(control.path) ||
					(this.#claims?.isTaken(control) && this.#isUsed(control) === false),
			) ?? []
		// A warning ends with Companion's label, colour and LED, which the restore may then replace
		let written = this.#warnings.endAll() && this.#link.isReachable
		if (this.#claims && this.#link.isReachable) {
			const claims = this.#claims
			await claims.settled()
			if (this.#config.restoreOnClose) claims.restore()
			else await Promise.all(toGiveBack.map(async (control) => claims.use(control, false)))
			written ||= this.#config.restoreOnClose || toGiveBack.length > 0
		}
		return written
	}

	/**
	 * What Companion draws on a control now. On a WING or Rack this also decides whether it is claimed: a used
	 * control is (originals first), an empty one is given back at once. A plugin control counts as used whatever it
	 * shows.
	 */
	draw(control: Control, display: PartDisplay, options: DrawOptions): void {
		if (this.#stopped) return
		const { bank, column, part } = control
		const path = partPath(bank, column, part)
		this.#display.set(path, display)
		this.#awaitingDraw.delete(path)
		this.#drawOptions.set(path, { names: options.names, colors: options.colors })
		this.#forgetUnwritten(bank, column, part, options)
		const claimed = this.#claimsControlByControl ? this.#claims?.control(bank, column, part) : undefined
		if (claimed) {
			const used = this.#isUsed(claimed) === true
			if (!used && this.#giveBackAfterCheck(claimed)) return
			// The last warning control given back ends its column's warning
			const ended = !used && this.#warnings.release(bank, column, part)
			void this.#setUsed(claimed, used, ended)
			return
		}
		const unreadable = this.#claims?.control(bank, column, part)
		if (unreadable && this.#claims?.isUnreadable(unreadable)) {
			void this.#setUsed(unreadable, true, false)
			return
		}
		this.#writeColumn(bank, column, options)
	}

	/**
	 * As `draw`, for a view that is not shown: claims the control if it is used, but writes label and colour only if an
	 * earlier draw did.
	 */
	drawUnshown(control: Control, display: PartDisplay): void {
		this.draw(control, display, this.#drawOptionsOf(control.bank, control.column, control.part))
	}

	/**
	 * The controls the plugin draws now, in every view: the page buttons, and the set menu's buttons while it is shown.
	 * Menu buttons show their display whatever the surface's settings say. A button that leaves the menu is given
	 * back, so the WING's own label and colour return, then claimed again if Companion uses it.
	 */
	drawnByPlugin(controls: readonly PluginControl[]): void {
		const pathOf = ({ bank, column, part }: Control) => partPath(bank, column, part)
		const pages = new Set(controls.filter((c) => c.kind === 'page').map(pathOf))
		if ([...pages].join() !== [...this.#pageButtonPaths].join()) {
			this.#pageButtonPaths = pages
			this.#reconcile()
		}
		if (this.#stopped) return
		const menu = controls.filter((c) => c.kind === 'menu')
		const paths = new Set(menu.map(pathOf))
		const left = [...this.#menuPaths].filter((path) => !paths.has(path))
		this.#menuPaths = paths
		for (const path of paths) this.#leavingMenu.delete(path)
		for (const control of menu) {
			if (control.display) this.draw(control, control.display, { names: true, colors: true })
		}
		this.#reconcileControls((control) => paths.has(control.path))
		if (left.length > 0) {
			this.#leaveMenu(left).catch((e) => this.#logger.warn(`Giving back the set menu failed: ${e}`))
		}
	}

	/**
	 * Call when the surface goes to another page of a view. Until Companion draws each control of the view again, a
	 * change of WING page or settings leaves it as it is, rather than judging it by the old page's draw.
	 */
	awaitDraws(viewIndex: number): void {
		for (const path of this.#pathsOf(viewIndex)) {
			if (this.#display.has(path)) this.#awaitingDraw.add(path)
		}
	}

	/**
	 * The views (by index) whose controls are the engineer's: on their WING page (Compact), on the set menu, or with
	 * no page in the current set. The plugin's own controls stay Companion's.
	 */
	setEngineerViews(views: readonly number[]): void {
		const ids = new Set(views.map((i) => this.#views[i]?.id).filter((id) => id !== undefined))
		const changed = new Set([...ids, ...this.#onWingPage].filter((id) => ids.has(id) !== this.#onWingPage.has(id)))
		if (changed.size === 0) return
		this.#onWingPage = ids
		this.#reconcileControls((control) => changed.has(this.#viewIdOf(control)))
	}

	/** Turns the view's LEDs off but keeps the labels, and the controls claimed until the next draw. */
	blank(viewIndex: number | null): void {
		const view = viewIndex === null ? undefined : this.#views[viewIndex]
		for (const bank of view?.banks ?? []) {
			for (let column = 1; column <= COLUMN_COUNT; column++) {
				for (const part of bank.parts) {
					const path = partPath(bank, column, part)
					// Page buttons and the set menu are drawn by the plugin, and not drawn again after a blank
					if (this.#pageButtonPaths.has(path) || this.#menuPaths.has(path)) continue
					this.#display.set(path, { text: undefined, color: undefined })
					this.#awaitingDraw.add(path)
				}
				this.#writeColumn(bank, column, { names: false, colors: this.#colorsDrawn(bank, column) })
			}
		}
	}

	/**
	 * If the setup is wrong (see `setupProblems`), show the setup warning on column 1 of `view` (the first view while
	 * none is shown).
	 */
	showSetupWarning(view: number | null): void {
		if (setupProblems(this.#config).length === 0) return
		this.#warnOnView(view, SETUP_WARNING_NAME).catch((e) => this.#logger.warn(`Showing the setup warning failed: ${e}`))
	}

	/**
	 * The surface cannot change page, as `showSetupWarning` but labelled PAGE LOCK?: the fix is a surface setting in
	 * Companion. Once per connection start or Save, not on every retry.
	 */
	showPageLockWarning(view: number | null): void {
		if (this.#pageLockShown) return
		this.#pageLockShown = true
		this.#warnOnView(view, PAGE_LOCK_WARNING_NAME).catch((e) =>
			this.#logger.warn(`Showing the page lock warning failed: ${e}`),
		)
	}

	async #warnOnView(view: number | null, name: string): Promise<void> {
		const bank = this.views[view ?? 0]?.banks[0]
		if (bank) await this.#warn(bank, name)
	}

	/**
	 * Show a setup warning (`name`) on column 1 of `bank`, holding its controls for the warning's time even if
	 * Companion does not use them.
	 */
	async #warn(bank: Bank, name: string): Promise<void> {
		const claims = this.#claims
		if (!claims || !this.#link.isReachable) return
		const controls = bank.parts.flatMap((part) => claims.control(bank, SETUP_WARNING_COLUMN, part) ?? [])
		const isTakenOverNow = controls.some((control) => claims.isPending(control) && !this.#setupHolds.has(control.path))
		// Not for a control that another setup warning is taking over: the two would overwrite each other's label
		if (isTakenOverNow) await claims.settled()
		if (this.#stopped || claims !== this.#claims) return
		for (const control of controls) this.#setupHolds.add(control.path)
		const changed = await Promise.all(controls.map(async (control) => claims.use(control, true)))
		if (this.#stopped || claims !== this.#claims) return
		if (changed.some(Boolean)) this.#onClaimsChanged()
		await this.#warnWithoutTakeBack(bank, SETUP_WARNING_COLUMN, name)
		// No control could be claimed, so no warning ends the hold. A claim still queued is another warning's
		const shown = this.#warnings.parts(bank, SETUP_WARNING_COLUMN) !== undefined
		if (!shown && !controls.some((control) => claims.isPending(control))) {
			this.#releaseSetupHolds(bank, SETUP_WARNING_COLUMN)
		}
	}

	/** Where a press of `valPath` goes; undefined when it is not claimed, so it is someone else's and not decoded. */
	routeOf(valPath: string): Route | undefined {
		if (!this.#claimedValPaths.has(valPath)) return undefined
		const control = this.#claimedByValPath(valPath)
		if (!control) return 'companion'
		if (this.#isSetupHoldOnly(control)) return 'nowhere'
		if (this.#pageButtonPaths.has(control.path) || this.#menuPaths.has(control.path)) return 'navigator'
		return 'companion'
	}

	/**
	 * The WING set the button's `val` to 127 or 0 itself. After a release, Companion's next draw (or, failing one,
	 * the fallback) lights the LED again if it should be: not at once, as the draw still shows the button pressed.
	 */
	pressed(valPath: string, down: boolean): void {
		const control = this.#claimedByValPath(valPath)
		if (!control) return
		const { bank, column, part } = control
		const vals = this.#written.get(columnPath(bank, column))?.vals
		if (vals) vals[part] = down ? BUTTON_PRESSED_VALUE : BUTTON_UNLIT_VALUE
		if (down) return
		const timer = setTimeout(() => {
			this.#relightTimers.delete(timer)
			if (this.#stopped || !this.#claims?.isTaken(control)) return
			this.#writeColumn(bank, column, { names: false, colors: false })
		}, RELIGHT_FALLBACK_MS)
		this.#relightTimers.add(timer)
	}

	/**
	 * A button given back while held (a set menu button that chose a set). If Companion claims it again at once, the
	 * WING's release right after may pass for the echo of the claim's `val` 0, and nothing says that the LED went off.
	 */
	releasedEarly(valPath: string): void {
		const timer = setTimeout(() => {
			this.#relightTimers.delete(timer)
			this.pressed(valPath, false)
		}, HIDDEN_RELEASE_MS)
		this.#relightTimers.add(timer)
	}

	/**
	 * A change made at the console: if it is a setting of a claimed column, check that column (one check at a time)
	 * and return true. The warning's own blink is ignored.
	 */
	onChange(path: string, text?: string): boolean {
		const at = this.#settingPaths.get(path)
		if (!at) return false
		if (text !== undefined && path.endsWith('/name')) this.#reportedNames.set(path, text)
		if (path.endsWith('/led') && this.#warnings.parts(at.bank, at.column)) return true
		const columnKey = columnPath(at.bank, at.column)
		const setting = path.slice(columnKey.length + 1) as ColumnSetting
		if (!this.#expected(at.bank, at.column).has(setting)) this.#noteUnwritten(columnKey, setting)
		this.#reported.set(columnKey, (this.#reported.get(columnKey) ?? new Set()).add(setting))
		// Mode and name are text, so the value only says that something changed
		this.#onSettingChanged(at.bank, at.column)
		return true
	}

	/**
	 * Reads every claimed column and takes back what was changed on the WING without an event. Claims the used controls
	 * that could not be read before.
	 */
	async check(): Promise<void> {
		this.#reconcileControls((control) => this.#claims?.isUnreadable(control) === true)
		const columns = new Map((this.#claims?.taken ?? []).map((c) => [columnPath(c.bank, c.column), c]))
		await Promise.all([...columns.values()].map(async (c) => this.#checkColumn(c.bank, c.column, 'check')))
	}

	get #takeOnUse(): boolean {
		return this.#claims !== null && (this.#config.model !== 'compact' || this.#config.compactOnlyUsed)
	}

	/**
	 * WING and Rack, and the Compact with "Take over only used buttons" or a WING page: a control is claimed only
	 * while Companion uses it (see `isUsedDisplay`) or the plugin draws it. Else the Compact claims every control of
	 * the chosen views.
	 */
	get #claimsControlByControl(): boolean {
		return this.#takeOnUse || hasWingPage(this.#config)
	}

	#pathsOf(viewIndex: number): string[] {
		return (this.#views[viewIndex]?.banks ?? []).flatMap((bank) =>
			Array.from({ length: COLUMN_COUNT }, (_, i) => bank.parts.map((part) => partPath(bank, i + 1, part))).flat(),
		)
	}

	#claimedByValPath(valPath: string): ClaimedControl | undefined {
		return this.#claims?.taken.find((c) => `${c.path}/val` === valPath)
	}

	/** undefined: not known until the control's next draw */
	#isUsed(control: ClaimedControl): boolean | undefined {
		if (this.#leavingMenu.has(control.path)) return false
		return this.#setupHolds.has(control.path) || this.#isUsedByCompanion(control)
	}

	#isSetupHoldOnly(control: ClaimedControl): boolean {
		return this.#setupHolds.has(control.path) && this.#isUsedByCompanion(control) !== true
	}

	#isUsedByCompanion(control: ClaimedControl): boolean | undefined {
		if (this.#pageButtonPaths.has(control.path) || this.#menuPaths.has(control.path)) return true
		if (this.#onWingPage.has(this.#viewIdOf(control))) return false
		if (!this.#takeOnUse) return true
		if (this.#awaitingDraw.has(control.path)) return undefined
		const display = this.#display.get(control.path)
		return display !== undefined && isUsedDisplay(display)
	}

	#viewIdOf(control: ClaimedControl): string {
		// By path: after a reconnect the claims keep the banks of the views they were made with
		return this.#views.find((v) => v.banks.some((bank) => bank.path === control.bank.path))?.id ?? ''
	}

	/** Does nothing before the console answers: connecting applies it then. */
	#reconcile(filter: (control: ClaimedControl) => boolean = () => true): void {
		if (this.#link.info?.model !== 'compact') return
		this.#reconcileControls(filter)
	}

	/** Does nothing once closing, so nothing is claimed again after the restore. */
	#reconcileControls(filter: (control: ClaimedControl) => boolean): void {
		const claims = this.#claims
		if (!claims || !this.#link.isReachable || this.#stopped) return
		for (const control of claims.controls) {
			if (!filter(control)) continue
			const { bank, column, part } = control
			const used = this.#isUsed(control)
			if (used === undefined) continue
			if (used === claims.isTaken(control) && !claims.isPending(control)) continue
			if (!used && this.#giveBackAfterCheck(control)) continue
			const ended = !used && this.#warnings.release(bank, column, part)
			void this.#setUsed(control, used, ended)
		}
	}

	/** If a change of its column is being read, gives the control back once that is kept. Returns whether it waits. */
	#giveBackAfterCheck(control: ClaimedControl): boolean {
		const claims = this.#claims
		const { bank, column, part } = control
		const check = this.#checks.get(columnPath(bank, column))
		if (!check || !claims?.isTaken(control)) return false
		void check.done.then(() => {
			if (this.#stopped || claims !== this.#claims || this.#isUsed(control) !== false) return
			void this.#setUsed(control, false, this.#warnings.release(bank, column, part))
		})
		return true
	}

	async #leaveMenu(paths: readonly string[]): Promise<void> {
		const claims = this.#claims
		if (!claims) return
		for (const path of paths) {
			this.#leavingMenu.add(path)
			this.#setupHolds.delete(path)
			this.#display.delete(path)
			this.#drawOptions.delete(path)
		}
		const controls = claims.controls.filter((control) => paths.includes(control.path))
		for (const { bank, column } of controls) {
			const written = this.#written.get(columnPath(bank, column))
			delete written?.col
			delete written?.led
		}
		await Promise.all(
			controls.map(async (control) => {
				// A change made on the WING just before is kept first, as in `#giveBackAfterCheck`
				const check = this.#checks.get(columnPath(control.bank, control.column))
				if (check) await check.done
				if (this.#stopped || claims !== this.#claims || !this.#leavingMenu.has(control.path)) return
				const ended = this.#warnings.release(control.bank, control.column, control.part)
				return this.#setUsed(control, false, ended)
			}),
		)
		const done = paths.filter((path) => this.#leavingMenu.delete(path))
		if (this.#stopped || claims !== this.#claims) return
		this.#reconcileControls((control) => done.includes(control.path))
	}

	#releaseSetupHolds(bank: Bank, column: number): void {
		const prefix = `${columnPath(bank, column)}/`
		const held = [...this.#setupHolds].filter((path) => path.startsWith(prefix))
		if (held.length === 0) return
		for (const path of held) this.#setupHolds.delete(path)
		if (!this.#stopped) this.#reconcileControls((control) => held.includes(control.path))
	}

	#clearRelightTimers(): void {
		for (const timer of this.#relightTimers) clearTimeout(timer)
		this.#relightTimers.clear()
	}

	/** The claim left every button unlit: light those Companion shows lit. */
	#relight(): void {
		const claims = this.#claims
		if (!claims) return
		const columns = new Map(claims.taken.map((c) => [columnPath(c.bank, c.column), c]))
		for (const [path, { bank, column }] of columns) {
			delete this.#written.get(path)?.vals
			this.#writeColumn(bank, column, { names: false, colors: false })
		}
	}

	/**
	 * Claim a control (`used`) or give it back, then write its column, as its latest draw asks, when that is done.
	 * `warningEnded`: the column's warning ended with this give-back, so the rest of the column shows what it did
	 * before.
	 */
	async #setUsed(control: ClaimedControl, used: boolean, warningEnded: boolean): Promise<void> {
		const claims = this.#claims
		if (!claims) return
		return claims
			.use(control, used)
			.then((changed) => {
				if (this.#stopped || claims !== this.#claims) return
				this.#afterUse(control, claims, changed, warningEnded)
			})
			.catch((e) => this.#logger.warn(`Claiming ${control.path} failed: ${e}`))
	}

	#afterUse(control: ClaimedControl, claims: ControlClaims, changed: boolean, warningEnded: boolean): void {
		if (changed) this.#onClaimsChanged()
		const { bank, column, part } = control
		const path = columnPath(bank, column)
		// A claim leaves the button unlit (see `ControlClaims`), a give-back the engineer's `val`
		if (changed) delete this.#written.get(path)?.vals?.[part]
		if (!claims.isTaken(control)) delete this.#written.get(path)?.names[part]
		if (!claims.isColumnTaken(bank, column)) this.#written.delete(path)
		if (changed && !claims.isTaken(control)) this.#clearWarning(control, claims)
		if (warningEnded) this.#endWarning(bank, column)
		this.#writeColumn(bank, column, this.#drawOptionsOf(bank, column, part))
	}

	/** The claims gave up controls they held, as the settings of a changed mode could not be read. */
	#forgetLeft(controls: readonly ClaimedControl[]): void {
		const claims = this.#claims
		if (!claims) return
		for (const control of controls) {
			const { bank, column, part } = control
			const written = this.#written.get(columnPath(bank, column))
			const wasClaimed = this.#claimedValPaths.has(`${control.path}/val`) || written?.names[part] !== undefined
			if (!claims.isUnreadable(control) || !wasClaimed) continue
			this.#afterUse(control, claims, true, this.#warnings.release(bank, column, part))
		}
	}

	#onClaimsChanged(): void {
		const valPaths = new Set(this.#claims?.valPaths ?? [])
		const released = [...this.#claimedValPaths].filter((path) => !valPaths.has(path))
		const encoders = [...valPaths].filter((path) => !this.#claimedValPaths.has(path) && path.endsWith('/enc/val'))
		this.#claimedValPaths = valPaths
		this.#follow(this.#claims?.taken ?? [])
		this.emit('claimsChanged', { released, encoders })
	}

	#drawOptionsOf(bank: Bank, column: number, part: ControlPart): DrawOptions {
		return this.#drawOptions.get(partPath(bank, column, part)) ?? { names: false, colors: false }
	}

	/** The menu writes label and colour whatever the surface's settings say, so it restores both. */
	#restoreOptionsOf(control: ClaimedControl): DrawOptions {
		if (this.#menuPaths.has(control.path) || this.#leavingMenu.has(control.path)) return { names: true, colors: true }
		const { bank, column, part } = control
		return {
			names: this.#drawOptionsOf(bank, column, part).names,
			colors: bank.parts.some((other) => this.#drawOptionsOf(bank, column, other).colors),
		}
	}

	#colorsDrawn(bank: Bank, column: number): boolean {
		const source = colorSource(this.#claims?.takenParts(bank, column) ?? [])
		return source !== undefined && this.#drawOptionsOf(bank, column, source).colors
	}

	/** A label or colour Companion no longer writes is no longer defended, and is written again once it does. */
	#forgetUnwritten(bank: Bank, column: number, part: ControlPart, options: DrawOptions): void {
		const written = this.#written.get(columnPath(bank, column))
		const warning = this.#warnings.parts(bank, column)
		if (!written || warning) return
		if (!options.names) delete written.names[part]
		if (!options.colors && colorSource(this.#claims?.takenParts(bank, column) ?? []) === part) {
			delete written.col
			delete written.led
		}
	}

	/**
	 * `force`: write even what was written before, because the WING changed it. `parts`: write only these labels.
	 * A column showing the take-back warning gets the warning's label and red instead, and its LED is left to the
	 * blink.
	 */
	#writeColumn(
		bank: Bank,
		column: number,
		options: DrawOptions & { force?: boolean; parts?: readonly ControlPart[] },
	): void {
		if (!this.#link.isReachable) return
		const claims = this.#claims
		// A column with no control claimed is the engineer's, and so is a control that is not claimed
		if (!claims?.isColumnTaken(bank, column)) return
		const taken = claims.takenParts(bank, column)
		const path = columnPath(bank, column)
		const written = this.#written.get(path) ?? { names: {} }
		this.#written.set(path, written)

		const warning = this.#warnings.parts(bank, column)
		const warningName = this.#warnings.name(bank, column)
		if (options.names) {
			for (const part of taken) {
				if (options.parts && !options.parts.includes(part)) continue
				if (!warning?.has(part) && !this.#drawOptionsOf(bank, column, part).names) continue
				const name =
					warningName !== undefined && warning?.has(part)
						? warningName
						: toWingName(this.#display.get(partPath(bank, column, part))?.text) || BLANK_NAME
				const unkept = written.unkeptNames?.[part]
				const kept = unkept?.asked === name ? unkept.kept : name
				if (options.force || written.names[part] !== kept) {
					written.names[part] = name
					this.#link.write(`${path}/${part}/name`, name)
				}
			}
		}

		if (options.colors) {
			// One `col`/`led` pair per column (WRP p.76): the first claimed control of upper button, lower button and
			// encoder drives it
			const source = colorSource(taken)
			const display = source && this.#display.get(partPath(bank, column, source))
			const color = toWingColor(display?.color)
			const col = warning ? WARNING_COLOR : color.index
			const led = (display?.led ?? color.on) ? 1 : 0
			if (options.force || written.col !== col) {
				written.col = col
				// As ascii text, which avoids the unverified int offset (research §2.4)
				this.#link.write(`${path}/col`, String(col))
			}
			if (!warning && (options.force || written.led !== led)) {
				written.led = led
				this.#link.write(`${path}/led`, led)
			}
		}

		for (const part of taken) {
			if (part === 'enc' || warning?.has(part)) continue
			const display = this.#display.get(partPath(bank, column, part))
			const val = (display?.led ?? toWingColor(display?.color).on) ? BUTTON_LIT_VALUE : BUTTON_UNLIT_VALUE
			this.#writeVal(bank, column, part, val, options.force)
		}
	}

	/**
	 * Never while the button is held: the WING's own release from 127 to 0 must stay the only `val` change until
	 * then, or a change of ours could hide it.
	 */
	#writeVal(bank: Bank, column: number, part: ControlPart, val: number, force = false): void {
		const valPath = `${partPath(bank, column, part)}/val`
		if (this.#isHeld(valPath)) return
		const written = this.#written.get(columnPath(bank, column))
		if (!written) return
		const vals = (written.vals ??= {})
		if (!force && vals[part] === val) return
		vals[part] = val
		this.#link.write(valPath, val)
	}

	/** A button in MIDI mode shows its `val`, not the column's `led`: the blink of the warning's buttons. */
	#blinkButtons(bank: Bank, column: number, parts: ReadonlySet<ControlPart>, on: boolean): void {
		for (const part of parts) {
			if (part === 'enc' || !this.#claims?.takenParts(bank, column).includes(part)) continue
			this.#writeVal(bank, column, part, on ? BUTTON_LIT_VALUE : BUTTON_UNLIT_VALUE)
		}
	}

	#follow(taken: readonly ClaimedControl[]): void {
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
	 * Show a warning that is not a take-back, such as the setup warning, on every claimed control of the column.
	 * Afterwards the column shows what it would after a take-back warning.
	 */
	async #warnWithoutTakeBack(bank: Bank, column: number, name: string): Promise<void> {
		const claims = this.#claims
		if (!claims || !this.#link.isReachable) return
		const taken = claims.takenParts(bank, column)
		if (taken.length === 0) return
		// Nothing was changed on the WING, so what the restore reads is not kept as an original
		const restore = await this.#warningRestore(bank, column, taken, taken, new Map(), { parts: {} })
		if (this.#stopped || claims !== this.#claims) return
		const warned = claims.takenParts(bank, column).filter((part) => restore.parts.has(part))
		if (warned.length === 0) return
		this.#restores.set(columnPath(bank, column), restore)
		this.#warnings.start(bank, column, warned, name)
		this.#writeWarning(bank, column)
	}

	/**
	 * A warning ended: write Companion's label, colour and LED again where its last draw wrote them, and put back
	 * what the WING showed before the warning where it did not.
	 */
	#endWarning(bank: Bank, column: number): void {
		const path = columnPath(bank, column)
		const restore = this.#restores.get(path)
		this.#restores.delete(path)
		// This writes what was taken back once more: a WING that does not keep it reports the same value again
		const now = Date.now()
		for (const [settingPath, recent] of this.#recent) if (settingPath.startsWith(`${path}/`)) recent.at = now
		const claims = this.#claims
		if (!claims?.isColumnTaken(bank, column) || !this.#link.isReachable) return
		const taken = claims.takenParts(bank, column)
		const parts = taken.filter((part) => restore?.parts.has(part) ?? true)
		const companionNames = parts.filter((part) => this.#drawOptionsOf(bank, column, part).names)
		const source = colorSource(taken)
		const companionColors = source !== undefined && this.#drawOptionsOf(bank, column, source).colors
		this.#writeColumn(bank, column, { names: true, colors: companionColors, force: true, parts: companionNames })

		const written = this.#written.get(path)
		for (const part of parts) {
			if (companionNames.includes(part)) continue
			// Not Companion's: no longer defended
			if (written) delete written.names[part]
			const name = restore?.names[part]
			if (name !== undefined) this.#putBackSetting(path, partSetting(part, 'name'), name)
		}
		if (!companionColors) {
			if (written) {
				delete written.col
				delete written.led
			}
			if (restore?.col !== undefined) this.#putBackSetting(path, 'col', restore.col)
			if (restore?.led !== undefined) this.#link.write(`${path}/led`, restore.led)
		}
	}

	#putBackSetting(columnKey: string, setting: ColumnSetting, value: string): void {
		this.#link.write(`${columnKey}/${setting}`, value)
		this.#putBack.add(`${columnKey}/${setting}`)
		this.#noteUnwritten(columnKey, setting)
	}

	/** The give-back restores only what Companion writes, but the warning wrote label and colour whatever the settings. */
	#clearWarning(control: ClaimedControl, claims: ControlClaims): void {
		const { bank, column, part } = control
		const path = columnPath(bank, column)
		const restore = this.#restores.get(path)
		if (!restore || !this.#link.isReachable) return
		const restored = this.#restoreOptionsOf(control)
		const name = restore.names[part]
		if (!restored.names && name !== undefined) this.#link.write(`${control.path}/name`, name)
		if (restored.colors || claims.isColumnTaken(bank, column)) return
		if (restore.col !== undefined) this.#link.write(`${path}/col`, restore.col)
		if (restore.led !== undefined) this.#link.write(`${path}/led`, restore.led)
	}

	/** Back on the same claims: write the ends of the warnings stopped while the console could not be reached. */
	#endStoppedWarnings(): void {
		for (const { bank, column } of [...this.#restores.values()]) {
			if (!this.#warnings.parts(bank, column)) this.#endWarning(bank, column)
		}
	}

	/** New claims: the warnings stopped before belong to the old ones. */
	#forgetStoppedWarnings(): void {
		for (const [path, { bank, column }] of this.#restores) {
			if (!this.#warnings.parts(bank, column)) this.#restores.delete(path)
		}
	}

	#onSettingChanged(bank: Bank, column: number): void {
		const key = columnPath(bank, column)
		const running = this.#checks.get(key)
		if (running) {
			running.again = true
			return
		}
		const state = { again: false, done: Promise.resolve() }
		this.#checks.set(key, state)
		const run = async () => {
			do {
				state.again = false
				await this.#checkColumn(bank, column, 'event')
			} while (state.again && !this.#stopped)
		}
		state.done = run()
			.catch((e) => this.#logger.warn(`Checking ${key} failed: ${e}`))
			.finally(() => this.#checks.delete(key))
	}

	/**
	 * What Companion keeps in a column: our mode, and the label, colour and LED it wrote. Values not written yet
	 * are left out, so they are not defended.
	 */
	#expected(bank: Bank, column: number): Map<ColumnSetting, string> {
		const expected = new Map<ColumnSetting, string>()
		const claims = this.#claims
		if (!claims) return expected
		const written = this.#written.get(columnPath(bank, column))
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
	 * Read the column's claimed settings, and take back those changed on the WING: the WING's new values become the
	 * originals, and Companion's mode, label and colour are written again.
	 *
	 * A value read while a newer write of ours was on its way is not taken back, but an engineer's is kept as the
	 * original: our write replaced it.
	 * One the link found lost is sent again.
	 */
	async #checkColumn(bank: Bank, column: number, foundBy: TakeBack['foundBy']): Promise<void> {
		const claims = this.#claims
		if (!claims || !this.#link.isReachable) return
		const gone = () => this.#stopped || claims !== this.#claims
		const path = columnPath(bank, column)
		const expected = this.#expected(bank, column)
		if (expected.size === 0) return
		await this.#keepUnwritten(bank, column, claims)
		if (gone()) return
		const settings = [...expected.keys()]
		const reported = this.#reported.get(path) ?? new Set()
		this.#reported.delete(path)
		let readings = await Promise.all(settings.map(async (setting) => this.#link.read(`${path}/${setting}`)))
		const inOurMode = claims
			.takenParts(bank, column)
			.filter((part) => readings[settings.indexOf(partSetting(part, 'mode'))]?.whose === 'ours')
		const otherMidi = await claims.withOtherMidi(bank, column, inOurMode)
		if (this.#checks.get(path)?.again) {
			readings = await Promise.all(
				readings.map(async (reading, i) => {
					// Reading the LED again may take as long as before
					if (reading.whose !== 'not-ours' || settings[i] === 'led') return reading
					const again = await this.#link.read(`${path}/${settings[i]}`)
					// Else Companion wrote over it meanwhile
					return again.whose === 'not-ours' ? again : reading
				}),
			)
		}
		const values = readings.map((reading) => reading.value)
		const now = this.#expected(bank, column)
		const found = new Map<ColumnSetting, string>()
		const overwritten: WingEdit = { parts: {} }
		let isOverwritten = false
		settings.forEach((setting, i) => {
			const { value, whose } = readings[i]
			const want = expected.get(setting)
			if (value === undefined || want === undefined) return
			if (sameValue(setting, value, want) || whose === 'in-flight') return
			const isEdit = whose === 'not-ours' || (whose === 'lost' && this.#isReportedEdit(path, setting, value, reported))
			if (now.get(setting) !== want) {
				// The LED is left out: an earlier blink of ours reads as not ours
				if (!isEdit || setting === 'led') return
				addToEdit(overwritten, setting, value)
				isOverwritten = true
				return
			}
			if (isEdit) found.set(setting, value)
			else this.#link.resendLatest(`${path}/${setting}`)
		})
		for (const part of otherMidi) {
			const setting = partSetting(part, 'mode')
			if (now.has(setting) && !found.has(setting)) found.set(setting, modeFor(part))
		}
		if (gone()) return
		if (isOverwritten) await claims.takeBack(bank, column, overwritten)
		if (gone()) return
		await this.#keepOverwrittenNames(bank, column, settings, values, expected)
		if (gone()) return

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
		this.#forgetLeft(taken.flatMap((part) => claims.control(bank, column, part) ?? []))
		if (this.#checks.get(path)?.again) {
			const later: WingEdit = { parts: {} }
			for (const setting of new Set([...settings, ...(this.#unwrittenReports.get(path) ?? [])])) {
				// The warning writes over these before the next check
				if (setting === 'led' || isModeSetting(setting)) continue
				const { value, whose } = await this.#link.read(`${path}/${setting}`)
				if (value === undefined || whose !== 'not-ours') continue
				addToEdit(later, setting, value)
				if (isColumnWide(setting)) restore[setting] = value
				else restore.names[parsePartSetting(setting).part] = value
			}
			await claims.takeBack(bank, column, later)
			if (gone()) return
		}
		const parts = claims.takenParts(bank, column)
		const warned = changedParts(parts, changed).filter((part) => restore.parts.has(part))
		// Given back during the take-back: a warning would leave its red on a column that is the engineer's again
		if (warned.length === 0) return
		// The warning's label and colour are written here, never through the claims, so they are not originals
		this.#restores.set(path, restore)
		this.#warnings.start(bank, column, warned)
		this.#writeWarning(bank, column)
		const takeBack: TakeBack = { bank, column, parts, settings: changed, foundBy }
		this.#log.add(takeBack)
		this.emit('takenBack', takeBack, edit)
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
		const path = columnPath(bank, column)
		const running = this.#restores.get(path)
		const written = this.#written.get(path)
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
			if (this.#drawOptionsOf(bank, column, part).names) continue
			const changed = found.get(partSetting(part, 'name'))
			if (changed !== undefined) restore.names[part] = changed
			else if (running?.parts.has(part)) continue
			else if (written?.names[part] !== undefined) restore.names[part] = written.names[part]
			else toRead.push(partSetting(part, 'name'))
		}
		const source = colorSource(taken)
		if (source && !this.#drawOptionsOf(bank, column, source).colors) {
			for (const setting of ['col', 'led'] as const) {
				const changed = found.get(setting)
				const before = written?.[setting]
				if (changed !== undefined) restore[setting] = changed
				else if (running) continue
				else if (before !== undefined) restore[setting] = String(before)
				else toRead.push(setting)
			}
		}

		const readings = await Promise.all(toRead.map(async (setting) => this.#link.read(`${path}/${setting}`)))
		toRead.forEach((setting, i) => {
			const { value: answer, whose } = readings[i]
			// Written by Companion before it stopped writing labels or colours: not an original
			if (answer !== undefined && whose === 'not-ours') addToEdit(edit, setting, answer)
			// The set menu may have written the colour; the LED's two values do not tell
			const shown = whose === 'ours' && setting !== 'led' ? undefined : answer
			const value = shown ?? this.#claims?.originalOf(bank, column, setting)
			if (value === undefined) return
			if (isColumnWide(setting)) restore[setting] = value
			else restore.names[parsePartSetting(setting).part] = value
		})
		return restore
	}

	/**
	 * Whether an earlier value of ours was set at the WING again rather than left there by a lost write, which the WING
	 * does not report. A report held up by a drop may still be the echo of our own write, and nobody types a label that
	 * Companion wrote.
	 */
	#isReportedEdit(path: string, setting: ColumnSetting, value: string, reported: ReadonlySet<ColumnSetting>): boolean {
		if (!isColumnWide(setting)) return false
		return reported.has(setting) && !this.#link.wroteRecently(`${path}/${setting}`, value)
	}

	/** Changes made during a drop come without a report, so the next check reads what Companion has not written too. */
	checkUnwritten(): void {
		for (const [path, { bank, column }] of this.#settingPaths) {
			const columnKey = columnPath(bank, column)
			const setting = path.slice(columnKey.length + 1) as ColumnSetting
			if (!this.#expected(bank, column).has(setting)) this.#noteUnwritten(columnKey, setting)
		}
	}

	#noteUnwritten(columnKey: string, setting: ColumnSetting): void {
		const reports = this.#unwrittenReports.get(columnKey) ?? new Set()
		this.#unwrittenReports.set(columnKey, reports.add(setting))
	}

	/**
	 * Settings Companion has not written yet (a Compact mode not shown yet) are the engineer's, so an edit of one
	 * becomes the original; Companion writing it later would otherwise lose it on close.
	 */
	async #keepUnwritten(bank: Bank, column: number, claims: ControlClaims): Promise<void> {
		const path = columnPath(bank, column)
		const settings = [...(this.#unwrittenReports.get(path) ?? [])]
		this.#unwrittenReports.delete(path)
		if (settings.length === 0) return
		const reported = this.#reported.get(path) ?? new Set()
		const readings = await Promise.all(settings.map(async (setting) => this.#link.read(`${path}/${setting}`)))
		const now = this.#expected(bank, column)
		const edit: WingEdit = { parts: {} }
		let kept = false
		settings.forEach((setting, i) => {
			const { value, whose } = readings[i]
			if (value === undefined || now.has(setting)) return
			const isPutBack = this.#putBack.delete(`${path}/${setting}`)
			// Written by Companion before it stopped writing labels or colours: still ours, not the engineer's
			if (isPutBack && whose === 'lost' && !reported.has(setting)) this.#link.resendLatest(`${path}/${setting}`)
			if (whose !== 'not-ours' && !(whose === 'lost' && this.#isReportedEdit(path, setting, value, reported))) return
			addToEdit(edit, setting, value)
			kept = true
		})
		if (kept) await claims.takeBack(bank, column, edit)
	}

	/**
	 * A name the WING reported, but that reads as ours: the engineer set it just before our label overwrote it, such as
	 * while the control was being claimed. It is the engineer's latest name, so it becomes the original.
	 */
	async #keepOverwrittenNames(
		bank: Bank,
		column: number,
		settings: readonly ColumnSetting[],
		values: readonly (string | undefined)[],
		expected: ReadonlyMap<ColumnSetting, string>,
	): Promise<void> {
		const claims = this.#claims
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
			if (values[i] !== ours || reported === ours || this.#link.wroteRecently(settingPath, reported)) continue
			const control = claims?.control(bank, column, part)
			if (control) await claims?.keepOriginalName(control, reported)
		}
	}

	/** The LED is left to the blink. */
	#writeWarning(bank: Bank, column: number): void {
		const parts = this.#warnings.parts(bank, column)
		const name = this.#warnings.name(bank, column)
		if (!parts || name === undefined || !this.#link.isReachable) return
		const path = columnPath(bank, column)
		const written = this.#written.get(path) ?? { names: {} }
		this.#written.set(path, written)
		for (const part of parts) {
			written.names[part] = name
			this.#link.write(`${partPath(bank, column, part)}/name`, name)
		}
		written.col = WARNING_COLOR
		this.#link.write(`${path}/col`, String(WARNING_COLOR))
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
			this.#logger.warn(`${settingPath} does not keep the value written to it; leaving it as ${value}`)
			return true
		}
		return false
	}

	/**
	 * Accept a label, colour or LED the WING does not keep as what the column shows, so the 10 s check does not
	 * take it back again. The next change Companion draws is written as usual.
	 */
	#acceptUnkept(bank: Bank, column: number, setting: ColumnSetting, value: string): void {
		const written = this.#written.get(columnPath(bank, column))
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
