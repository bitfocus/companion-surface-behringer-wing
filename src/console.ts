import EventEmitter from 'node:events'
import { createModuleLogger, type ModuleLogger } from '@companion-surface/base'
import { GET_TIMEOUT_MS, LOST_AFTER_MS, WingOscClient } from './wing/osc-client.js'
import {
	columnPath,
	compactViewForMode,
	COLUMN_COUNT,
	partPath,
	viewsForModel,
	type Bank,
	type ControlPart,
	type View,
} from './wing/banks.js'
import { modelDisplayName, type WingInfo } from './wing/info.js'
import { toWingColor } from './wing/palette.js'
import { colorSource } from './wing/column.js'
import { isUsedDisplay, toWingName, type PartDisplay } from './wing/display.js'
import { ControlClaims, type ClaimedControl, type WingEdit } from './claims.js'
import {
	BUTTON_LIT_VALUE,
	BUTTON_UNLIT_VALUE,
	ControlInputDecoder,
	ENCODER_CENTRE,
	type ControlInput,
} from './events/decoder.js'
import type { ControlEventSource } from './events/source.js'
import { sameSetup, setupProblems, type ConnectionConfig } from './config.js'
import { hasWingPage } from './navigator/ranges.js'
import { PAGE_LOCK_WARNING_NAME, SETUP_WARNING_NAME, WARNING_COLOR } from './warning.js'
import { TakeBacks, type ColumnWritten, type DrawOptions, type TakeBack } from './takeback.js'

/** ms. A snapshot recall can undo the claim. */
const VERIFY_INTERVAL = 10000
/**
 * How often to read which layer the console shows. Changes also arrive as events, but whether the console
 * reports them (and in which form) is unverified, so this is the fallback.
 */
const VIEW_POLL_INTERVAL = 1000
const CONSOLE_WARNING_COLUMN = 1
/** ms */
const HELD_ECHO_WINDOW_MS = 100
/** ms. After Companion's redraw that follows a release. */
const RELIGHT_FALLBACK_MS = 300
const BUTTON_PRESSED_VALUE = 127

const LIVE_SETTINGS: ReadonlyArray<keyof ConnectionConfig> = [
	'startPage',
	'sets',
	'ignoredSets',
	'compactUserPages',
	'compactWrap',
	'restoreOnClose',
	'compactOnlyUsed',
	'compactWingPage',
	'compactHold',
	'compactHoldPages',
]

// The WING shows an empty name as its own `CC…` label; a space shows blank and is kept as written
const BLANK_NAME = ' '

/** Full and Rack: the selected user layer. A Get answers the ascii 1..16 (WRP p.72 fn 66). */
export const LAYER_SELECT_PATH = '/$ctl/user/sel'
/** Compact: the mode of the 16 buttons, USER/DCA/MAIN/BUS (WRP p.64). Only USER is used. */
export const COMPACT_MODE_PATH = '/$ctl/cfg/cscmode'

export interface WingConsoleEvents {
	/** Views are claimed by now */
	ready: [info: WingInfo, views: View[]]
	lost: []
	/** null: a view that is not used */
	viewChanged: [index: number | null]
	/** Only settings that apply without a reconnect (pages, restore) */
	configChanged: []
	takenBack: [takeBack: TakeBack]
}

/** The OSC client is passed for sources that share it. */
export type EventSourceFactory = (config: ConnectionConfig, client: WingOscClient) => ControlEventSource

export interface InputListener {
	onInput(input: ControlInput): void
}

export class WingConsole extends EventEmitter<WingConsoleEvents> {
	#config: ConnectionConfig
	readonly #logger: ModuleLogger
	readonly #client: WingOscClient
	readonly #createSource: EventSourceFactory
	/** Only while the console matches the configured type: a refused console must keep its Subscription free */
	#source: ControlEventSource | null = null
	readonly #decoder: ControlInputDecoder
	readonly #display = new Map<string, PartDisplay>()
	readonly #written = new Map<string, ColumnWritten>()
	/** Whether the last draw wrote label and colour (the surface's settings) */
	readonly #drawOptions = new Map<string, DrawOptions>()
	#listener: InputListener | null = null

	#claims: ControlClaims | null = null
	/** Set aside while a console of another type answers, for when the configured one comes back */
	#parked: {
		claims: ControlClaims
		views: View[]
		written: Map<string, ColumnWritten>
		onWingPage: Set<string>
	} | null = null
	/** The plugin's own, so always used */
	#pageButtonPaths = new Set<string>()
	readonly #awaitingDraw = new Set<string>()
	#onWingPage = new Set<string>()
	#claimedValPaths = new Set<string>()
	readonly #confirmingHeld = new Set<string>()
	readonly #relightTimers = new Set<NodeJS.Timeout>()
	/** Controls taken over for the setup warning whether Companion uses them or not, by path */
	#setupHolds = new Set<string>()
	/** The set menu's buttons, by path: the plugin's own while it is shown, as the page buttons */
	#menuPaths = new Set<string>()
	/** Menu buttons being given back, before Companion may take them over again */
	readonly #leavingMenu = new Set<string>()
	/** Since the connection started or the settings were last saved */
	#pageLockShown = false
	readonly #takeBacks: TakeBacks
	#views: View[] = []
	#activeView: number | null = null
	#selections = 0
	#readyCount = 0
	#verifyTimer: NodeJS.Timeout | undefined
	#viewTimer: NodeJS.Timeout | undefined
	#stopped = false

	constructor(config: ConnectionConfig, createSource: EventSourceFactory) {
		super()
		this.#config = config
		this.#logger = createModuleLogger(`Console/${config.address}`)
		this.#client = new WingOscClient({ host: config.address, port: config.oscPort })
		this.#createSource = createSource
		this.#decoder = new ControlInputDecoder((valPath) => this.#client.set(valPath, ENCODER_CENTRE))
		this.#takeBacks = new TakeBacks({
			client: this.#client,
			logger: this.#logger,
			written: this.#written,
			claims: () => this.#claims,
			stopped: () => this.#stopped,
			drawOptions: (bank, column, part) => this.#drawOptionsOf(bank, column, part),
			writeCompanion: (bank, column, what) =>
				this.#writeColumn(bank, column, { names: true, colors: what.colors, force: true, parts: what.parts }),
			tookBack: (takeBack, edit) => this.#onTakenBack(takeBack, edit),
			blinkButtons: (bank, column, parts, on) => {
				for (const part of parts) {
					if (part === 'enc' || !this.#claims?.takenParts(bank, column).includes(part)) continue
					this.#writeVal(bank, column, part, on ? BUTTON_LIT_VALUE : BUTTON_UNLIT_VALUE)
				}
			},
			warningEnded: (bank, column) => this.#releaseSetupHolds(bank, column),
		})

		this.#client.on('connected', (info) => {
			this.#onConnected(info).catch((e) => this.#logger.error(`Failed to prepare the console: ${e}`))
		})
		this.#client.on('lost', () => this.#onLost())
		// The release of a held control may be lost with it: Companion must not keep the key down
		this.#client.on('interrupted', () => this.#confirmHeld())
	}

	get config(): ConnectionConfig {
		return this.#config
	}

	/** Returns false if the change needs a new connection. */
	updateConfig(config: ConnectionConfig): boolean {
		const reconnectKey = (c: ConnectionConfig) =>
			JSON.stringify(Object.entries(c).filter(([key]) => !LIVE_SETTINGS.includes(key as keyof ConnectionConfig)))
		if (reconnectKey(config) !== reconnectKey(this.#config)) return false
		const setupChanged = !sameSetup(config, this.#config)
		this.#config = config
		this.#pageLockShown = false
		if (config.model === 'compact' && !hasWingPage(config)) this.#onWingPage = new Set()
		this.#reconcile()
		this.emit('configChanged')
		if (setupChanged) this.showSetupWarning()
		return true
	}

	get info(): WingInfo | null {
		return this.#client.info
	}

	/** Once true, the console emits nothing more, `lost` included. */
	get stopped(): boolean {
		return this.#stopped
	}

	get views(): readonly View[] {
		return this.#views
	}

	/** null: a view that is not used, or not known yet */
	get activeView(): number | null {
		return this.#activeView
	}

	/** Ready again after the console stopped responding, rather than for the first time */
	get reconnected(): boolean {
		return this.#readyCount > 1
	}

	/** The event source starts once the console is known to be the configured type. */
	start(): void {
		this.#client.start()
	}

	/** Restores the originals if configured, and controls borrowed for the setup warning or the set menu always. Waits briefly so the restore is actually sent. */
	async stop(): Promise<void> {
		if (this.#stopped) return
		this.#stopped = true
		this.#clearTimers()
		this.#takeBacks.flushLog()
		// Close the surface now: Companion may open the next connection's surface before this one finishes
		if (this.#client.isConnected) this.emit('lost')
		this.#stopSource()
		const borrowed =
			this.#claims?.controls.filter((control) => this.#isBorrowed(control) || this.#menuPaths.has(control.path)) ?? []
		// A warning ends with Companion's label, colour and LED, which the restore may then replace
		let written = this.#takeBacks.endAll() && this.#client.isConnected
		if (this.#claims && this.#client.isConnected) {
			const claims = this.#claims
			await claims.settled()
			if (this.config.restoreOnClose) claims.restore()
			else await Promise.all(borrowed.map(async (control) => claims.use(control, false)))
			written ||= this.config.restoreOnClose || borrowed.length > 0
		}
		if (written) await new Promise((resolve) => setTimeout(resolve, 250))
		this.#client.stop()
		this.removeAllListeners()
	}

	attach(listener: InputListener): () => void {
		this.#listener = listener
		return () => {
			if (this.#listener === listener) this.#listener = null
		}
	}

	/**
	 * On a WING or Rack this also decides whether the control is taken over: a used control is (originals first),
	 * an empty one is given back at once. A page button counts as used whatever it shows. Ignored once stopping, so
	 * nothing is taken over again after the restore.
	 */
	draw(bank: Bank, column: number, part: ControlPart, display: PartDisplay, options: DrawOptions): void {
		if (this.#stopped) return
		this.#display.set(partPath(bank, column, part), display)
		this.#awaitingDraw.delete(partPath(bank, column, part))
		this.#drawOptions.set(partPath(bank, column, part), { names: options.names, colors: options.colors })
		this.#forgetUnwritten(bank, column, part, options)
		const control = this.#takesOverControlByControl ? this.#claims?.control(bank, column, part) : undefined
		if (control) {
			const used = this.#isUsed(control) === true
			// The last warning control given back ends its column's warning
			const ended = !used && this.#takeBacks.release(bank, column, part)
			void this.#setUsed(control, used, ended)
			return
		}
		const unreadable = this.#claims?.control(bank, column, part)
		if (unreadable && this.#claims?.isUnreadable(unreadable)) {
			void this.#setUsed(unreadable, true, false)
			return
		}
		this.#writeColumn(bank, column, options)
	}

	/** Takes the page buttons over at once, in every view, shown or not. */
	setPageButtons(buttons: ReadonlyArray<{ bank: Bank; column: number }>): void {
		this.#pageButtonPaths = new Set(buttons.map(({ bank, column }) => partPath(bank, column, 'bu')))
		this.#reconcile()
	}

	/**
	 * The set menu's buttons now, none when no menu is shown. They are taken over and show `display` whatever the
	 * surface's settings say; their presses still come to the listener. A button that leaves the menu is given back,
	 * so the WING's own label and colour return, then taken over again if Companion uses it.
	 */
	showMenu(buttons: ReadonlyArray<{ bank: Bank; column: number; part: ControlPart; display: PartDisplay }>): void {
		if (this.#stopped) return
		const paths = new Set(buttons.map(({ bank, column, part }) => partPath(bank, column, part)))
		const left = [...this.#menuPaths].filter((path) => !paths.has(path))
		this.#menuPaths = paths
		for (const path of paths) this.#leavingMenu.delete(path)
		for (const { bank, column, part, display } of buttons) {
			this.draw(bank, column, part, display, { names: true, colors: true })
		}
		this.#reconcileControls((control) => paths.has(control.path))
		if (left.length > 0) {
			this.#leaveMenu(left).catch((e) => this.#logger.warn(`Giving back the set menu failed: ${e}`))
		}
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
		await Promise.all(
			controls.map(async (control) => {
				const ended = this.#takeBacks.release(control.bank, control.column, control.part)
				return this.#setUsed(control, false, ended)
			}),
		)
		const done = paths.filter((path) => this.#leavingMenu.delete(path))
		if (this.#stopped || claims !== this.#claims) return
		this.#reconcileControls((control) => done.includes(control.path))
	}

	/**
	 * Call when the surface goes to another page of a view. Until Companion draws each control of the view again, a
	 * change of WING page or settings leaves it as it is, rather than judging it by the old page's draw.
	 */
	awaitDraws(viewIndex: number): void {
		for (const bank of this.#views[viewIndex]?.banks ?? []) {
			for (let column = 1; column <= COLUMN_COUNT; column++) {
				for (const part of bank.parts) {
					const path = partPath(bank, column, part)
					if (this.#display.has(path)) this.#awaitingDraw.add(path)
				}
			}
		}
	}

	/**
	 * The views (by index) on their WING page (Compact), or with no page in the current set (WING, Rack). Their
	 * buttons get their own function back, except the page buttons; a view that leaves this set is taken over again.
	 */
	setWingPages(views: readonly number[]): void {
		const ids = new Set(views.map((i) => this.#views[i]?.id).filter((id) => id !== undefined))
		const changed = new Set([...ids, ...this.#onWingPage].filter((id) => ids.has(id) !== this.#onWingPage.has(id)))
		if (changed.size === 0) return
		this.#onWingPage = ids
		this.#reconcileControls((control) => changed.has(this.#viewIdOf(control)))
	}

	/** WING and Rack only. Emits `viewChanged` at once, without waiting for the console to report the layer. */
	selectView(index: number): void {
		const view = this.#views[index]
		if (!view || this.#config.model === 'compact' || !this.#client.isConnected) return
		this.#selections++
		// As ascii, the form a Get answers, which avoids the 0- or 1-based int (WRP p.72 fn 66)
		this.#client.set(LAYER_SELECT_PATH, view.id)
		if (index === this.#activeView) return
		this.#activeView = index
		this.emit('viewChanged', index)
	}

	/** Turns the LEDs of the shown view off but keeps the labels, and the controls taken over until the next draw. */
	blank(): void {
		const view = this.#activeView === null ? null : this.#views[this.#activeView]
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
	 * If the setup is wrong (see `setupProblems`), show the setup warning on column 1 of the view shown (the first
	 * view while none is), taking it over for the warning's time if Companion does not use it.
	 */
	showSetupWarning(): void {
		if (setupProblems(this.#config).length === 0) return
		this.#showColumnWarning(SETUP_WARNING_NAME).catch((e) =>
			this.#logger.warn(`Showing the setup warning failed: ${e}`),
		)
	}

	/**
	 * The surface cannot change page, as `showSetupWarning` but labelled PAGE LOCK?: the fix is a surface setting in
	 * Companion. Once per connection start or Save, not on every retry.
	 */
	showPageLockWarning(): void {
		if (this.#pageLockShown) return
		this.#pageLockShown = true
		this.#showColumnWarning(PAGE_LOCK_WARNING_NAME).catch((e) =>
			this.#logger.warn(`Showing the page lock warning failed: ${e}`),
		)
	}

	async #showColumnWarning(name: string): Promise<void> {
		const claims = this.#claims
		if (!claims || !this.#client.isConnected) return
		const bank = this.#views[this.#activeView ?? 0]?.banks[0]
		if (!bank) return
		const controls = bank.parts.flatMap((part) => claims.control(bank, CONSOLE_WARNING_COLUMN, part) ?? [])
		for (const control of controls) this.#setupHolds.add(control.path)
		const changed = await Promise.all(controls.map(async (control) => claims.use(control, true)))
		if (this.#stopped || claims !== this.#claims) return
		if (changed.some(Boolean)) this.#onTakenChanged()
		await this.#takeBacks.warn(bank, CONSOLE_WARNING_COLUMN, name)
	}

	/** A fallback for change events that did not come; normally run every 10 s. Public for tests. */
	async verifyNow(): Promise<void> {
		await this.#takeBacks.checkAll()
	}

	/** Normally run every second. Public for tests. */
	async readActiveViewNow(): Promise<void> {
		const info = this.#client.info
		if (!info || this.#views.length === 0) return

		let viewId: string | null = null
		const selections = this.#selections
		if (info.model === 'compact') {
			const mode = await this.#client.get(COMPACT_MODE_PATH)
			if (mode === undefined) return
			viewId = compactViewForMode(mode)
		} else {
			const sel = await this.#client.get(LAYER_SELECT_PATH)
			if (sel === undefined) return
			viewId = String(Number(sel))
		}

		// A read sent before our own selection may still answer the layer it replaced
		if (selections !== this.#selections) return
		const index = this.#views.findIndex((v) => v.id === viewId)
		const active = index >= 0 ? index : null
		if (active === this.#activeView) return
		this.#activeView = active
		this.#logger.debug(`The console shows ${viewId}${active === null ? ' (not used)' : ''}`)
		this.emit('viewChanged', active)
	}

	async #onConnected(info: WingInfo): Promise<void> {
		if (info.model !== this.config.model) {
			this.#logger.error(
				`Configured as ${modelDisplayName(this.config.model)}, but ${this.config.address} is a ${modelDisplayName(info.model)} ` +
					`(${info.modelString}). Nothing is written to it; change "Console" in the connection settings.`,
			)
			this.#refuse()
			return
		}

		const ids = [...this.config.views, ...(this.config.homeLayer === null ? [] : [this.config.homeLayer])]
		const views = ids.flatMap((id) => viewsForModel(info.model).find((v) => v.id === id) ?? [])
		if (views.length === 0) {
			this.#logger.warn(
				'No layers are chosen, so nothing is claimed. Type layers under "Layers" in the connection settings.',
			)
			return
		}

		const banks = views.flatMap((v) => v.banks)
		if (this.#parked && !this.#claims) {
			this.#claims = this.#parked.claims
			this.#views = this.#parked.views
			this.#onWingPage = this.#parked.onWingPage
			for (const [path, written] of this.#parked.written) this.#written.set(path, written)
		}
		this.#parked = null
		// After a reconnect the same claims go on, so they keep the originals and know what was taken over
		const resumed = this.#claims !== null && this.#views.map((v) => v.id).join() === views.map((v) => v.id).join()
		if (!resumed) {
			this.#claims = new ControlClaims(this.#client, banks, this.config.midiChannel, (control) =>
				this.#restoreOptionsOf(control),
			)
			this.#onWingPage = new Set(hasWingPage(this.config) ? views.map((v) => v.id) : [])
			this.#written.clear()
		}
		const claims = this.#claims!
		this.#views = views
		this.#activeView = null
		this.#decoder.reset()
		this.#takeBacks.stopWarnings()
		this.#claimedValPaths = new Set()
		this.#setupHolds = new Set()
		this.#takeBacks.follow([])

		// The Compact: every control, unless it takes over only what is used. Else only what was taken over before a
		// reconnect; the rest follows Companion's draws
		await (this.#takesOverControlByControl ? claims.claim(claims.taken) : claims.claim())
		if (this.#stopped) return
		if (resumed) this.#takeBacks.endStoppedWarnings()
		else this.#takeBacks.forgetStoppedWarnings()
		this.#relight()
		if (this.#takesOverControlByControl) {
			this.#reconcile()
			this.#reconcileControls((control) => claims.isUnreadable(control))
		}
		this.#startSource()
		this.#onTakenChanged()
		// The engineer may have edited the console during the drop: their values become the originals
		if (resumed) await this.#takeBacks.checkAll(true)
		if (this.#stopped) return
		// After the check, so what Companion wrote during the drop is not taken for the engineer's
		if (resumed) this.#client.resendUnconfirmed()
		else this.#client.dropUnconfirmed()
		await this.readActiveViewNow()
		if (this.#stopped) return

		this.#clearTimers()
		this.#verifyTimer = setInterval(() => {
			this.verifyNow().catch((e) => this.#logger.warn(`Verify failed: ${e}`))
		}, VERIFY_INTERVAL)
		this.#viewTimer = setInterval(() => {
			this.readActiveViewNow().catch((e) => this.#logger.debug(`Reading the layer failed: ${e}`))
		}, VIEW_POLL_INTERVAL)

		this.#readyCount++
		this.emit('ready', info, views)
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
	 * WING and Rack, and the Compact with "Take over only used buttons": a control is taken over only while
	 * Companion uses it (see `isUsedDisplay`) or it is a page button. Else the Compact takes over every control
	 * of the chosen views.
	 */
	get #takeOnUse(): boolean {
		return this.#claims !== null && (this.#config.model !== 'compact' || this.#config.compactOnlyUsed)
	}

	get #takesOverControlByControl(): boolean {
		return this.#takeOnUse || hasWingPage(this.#config)
	}

	/** undefined: not known until the control's next draw */
	#isUsed(control: ClaimedControl): boolean | undefined {
		if (this.#leavingMenu.has(control.path)) return false
		return this.#setupHolds.has(control.path) || this.#isUsedByCompanion(control)
	}

	/** Taken over only to show the setup warning: its input must not reach Companion */
	#isBorrowed(control: ClaimedControl): boolean {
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
		if (this.#client.info?.model !== 'compact') return
		this.#reconcileControls(filter)
	}

	/** Does nothing once stopping, so nothing is taken over again after the restore. */
	#reconcileControls(filter: (control: ClaimedControl) => boolean): void {
		const claims = this.#claims
		if (!claims || !this.#client.isConnected || this.#stopped) return
		for (const control of claims.controls) {
			if (!filter(control)) continue
			const { bank, column, part } = control
			const used = this.#isUsed(control)
			if (used === undefined) continue
			if (used === claims.isTaken(control) && !claims.isPending(control)) continue
			const ended = !used && this.#takeBacks.release(bank, column, part)
			void this.#setUsed(control, used, ended)
		}
	}

	/** Hold nothing on a console of another type: no claims to restore, and no Subscription or native connection. */
	#refuse(): void {
		this.#client.dropUnconfirmed()
		this.#stopSource()
		if (this.#claims) {
			const written = new Map(this.#written)
			this.#parked = { claims: this.#claims, views: this.#views, written, onWingPage: this.#onWingPage }
		}
		this.#claims = null
		this.#onWingPage = new Set()
		this.#claimedValPaths = new Set()
		this.#setupHolds = new Set()
		this.#menuPaths = new Set()
		this.#takeBacks.follow([])
		this.#views = []
		this.#activeView = null
		this.#decoder.reset()
		this.#takeBacks.stopWarnings()
		this.#written.clear()
	}

	#startSource(): ControlEventSource {
		if (this.#source) return this.#source
		const source = this.#createSource(this.#config, this.#client)
		source.on('value', (path, value, text) => this.#onValue(path, value, text))
		source.start()
		this.#source = source
		return source
	}

	#stopSource(): void {
		this.#source?.stop()
		this.#source?.removeAllListeners()
		this.#source = null
	}

	#onLost(): void {
		if (this.#stopped) return // stop() already closed the surface
		this.#clearTimers()
		this.#takeBacks.stopWarnings()
		this.#takeBacks.flushLog()
		// Release anything held, so Companion does not keep a button pressed forever
		this.#releaseHeld()
		this.#decoder.reset()
		this.emit('lost')
	}

	#releaseHeld(): void {
		for (const ref of this.#decoder.releaseAll()) this.#listener?.onInput({ type: 'up', ref })
	}

	/** Releases in Companion what reads as released, or cannot be read before the console counts as lost. */
	#confirmHeld(): void {
		const deadline = Date.now() + LOST_AFTER_MS
		for (const valPath of this.#decoder.heldValPaths) {
			if (this.#confirmingHeld.has(valPath)) continue
			this.#confirmingHeld.add(valPath)
			this.#confirmHeldControl(valPath, deadline)
				.catch((e) => this.#logger.warn(`Reading ${valPath} failed: ${e}`))
				.finally(() => this.#confirmingHeld.delete(valPath))
		}
	}

	async #confirmHeldControl(valPath: string, deadline: number): Promise<void> {
		// Bounded by count too: a Get with no socket answers at once
		for (let read = 0; read < LOST_AFTER_MS / GET_TIMEOUT_MS; read++) {
			const value = await this.#client.get(valPath)
			if (this.#stopped || !this.#decoder.heldValPaths.includes(valPath)) return
			if (value !== undefined && Number(value) > 0) return
			if (value !== undefined || Date.now() >= deadline) break
		}
		const ref = this.#decoder.release(valPath)
		if (ref) this.#listener?.onInput({ type: 'up', ref })
	}

	#releaseSetupHolds(bank: Bank, column: number): void {
		const prefix = `${columnPath(bank, column)}/`
		const held = [...this.#setupHolds].filter((path) => path.startsWith(prefix))
		if (held.length === 0) return
		for (const path of held) this.#setupHolds.delete(path)
		if (!this.#stopped) this.#reconcileControls((control) => held.includes(control.path))
	}

	#clearTimers(): void {
		clearInterval(this.#verifyTimer)
		clearInterval(this.#viewTimer)
		for (const timer of this.#relightTimers) clearTimeout(timer)
		this.#relightTimers.clear()
		this.#verifyTimer = undefined
		this.#viewTimer = undefined
	}

	/**
	 * Take a control over (`used`) or give it back, then write its column, as its latest draw asks, when that is
	 * done. `warningEnded`: the column's warning ended with this give-back, so the rest of the column shows what it
	 * did before.
	 */
	async #setUsed(control: ClaimedControl, used: boolean, warningEnded: boolean): Promise<void> {
		const claims = this.#claims
		if (!claims) return
		return claims
			.use(control, used)
			.then((changed) => {
				if (this.#stopped || claims !== this.#claims) return
				if (changed) this.#onTakenChanged()
				const path = columnPath(control.bank, control.column)
				// A takeover leaves the button unlit (see `ControlClaims`), a give-back the engineer's `val`
				if (changed) delete this.#written.get(path)?.vals?.[control.part]
				if (!claims.isTaken(control)) delete this.#written.get(path)?.names[control.part]
				if (!claims.isColumnTaken(control.bank, control.column)) this.#written.delete(path)
				if (warningEnded) this.#takeBacks.endWarning(control.bank, control.column)
				this.#writeColumn(control.bank, control.column, this.#drawOptionsOf(control.bank, control.column, control.part))
			})
			.catch((e) => this.#logger.warn(`Taking over ${control.path} failed: ${e}`))
	}

	/** Follow the set of controls taken over: listen to their events, and park newly taken encoders. */
	#onTakenChanged(): void {
		const valPaths = new Set(this.#claims?.valPaths ?? [])
		// Given back while held: its release no longer reaches us, so Companion would keep the key down
		for (const path of this.#claimedValPaths) {
			if (valPaths.has(path)) continue
			const ref = this.#decoder.release(path)
			if (ref) this.#listener?.onInput({ type: 'up', ref })
		}
		for (const path of valPaths) {
			if (!this.#claimedValPaths.has(path) && path.endsWith('/enc/val')) {
				this.#decoder.setEncoderValue(path, ENCODER_CENTRE)
			}
		}
		this.#claimedValPaths = valPaths

		this.#takeBacks.follow(this.#claims?.taken ?? [])
		this.#source?.setWatchedPaths(this.#watchedPaths())
	}

	#watchedPaths(): string[] {
		return [...(this.#claims?.valPaths ?? []), ...this.#takeBacks.settingPaths, LAYER_SELECT_PATH, COMPACT_MODE_PATH]
	}

	#drawOptionsOf(bank: Bank, column: number, part: ControlPart): DrawOptions {
		return this.#drawOptions.get(partPath(bank, column, part)) ?? { names: false, colors: false }
	}

	/** The menu writes label and colour whatever the surface's settings say, so it restores both. */
	#restoreOptionsOf(control: ClaimedControl): DrawOptions {
		if (this.#menuPaths.has(control.path) || this.#leavingMenu.has(control.path)) return { names: true, colors: true }
		return this.#drawOptionsOf(control.bank, control.column, control.part)
	}

	#colorsDrawn(bank: Bank, column: number): boolean {
		const source = colorSource(this.#claims?.takenParts(bank, column) ?? [])
		return source !== undefined && this.#drawOptionsOf(bank, column, source).colors
	}

	/** A label or colour Companion no longer writes is no longer defended, and is written again once it does. */
	#forgetUnwritten(bank: Bank, column: number, part: ControlPart, options: DrawOptions): void {
		const written = this.#written.get(columnPath(bank, column))
		const warning = this.#takeBacks.warningParts(bank, column)
		if (!written || warning) return
		if (!options.names) delete written.names[part]
		if (!options.colors && colorSource(this.#claims?.takenParts(bank, column) ?? []) === part) {
			delete written.col
			delete written.led
		}
	}

	/** Lets its encoder and the native source follow a changed mode. */
	#onTakenBack(takeBack: TakeBack, edit: WingEdit): void {
		const modes = Object.values(edit.parts).some((values) => values.mode !== undefined)
		if (modes) {
			const path = columnPath(takeBack.bank, takeBack.column)
			if (edit.parts.enc?.mode !== undefined) this.#decoder.setEncoderValue(`${path}/enc/val`, ENCODER_CENTRE)
			// A recall recreates the `val` nodes: let the native source resolve their ids again
			this.#source?.setWatchedPaths(this.#watchedPaths())
		}
		this.emit('takenBack', takeBack)
	}

	#onValue(path: string, value: number, text?: string): void {
		if (path === LAYER_SELECT_PATH || path === COMPACT_MODE_PATH) {
			// The event's own value may be 0- or 1-based (WRP p.72 fn 66), so read the ascii form instead
			this.readActiveViewNow().catch((e) => this.#logger.debug(`Reading the layer failed: ${e}`))
			return
		}
		if (this.#takeBacks.onValue(path, text)) return
		if (Number.isNaN(value)) return
		// A WING that reports our Sets back would turn our own `val` writes into presses. The native stream always
		// does, and repeats the `val` while the console rebuilds the control (real Compact, FW 3.1.1: +10, +31, +44 ms)
		const heldWindow = this.#heldEchoWindow(path, value)
		const ownSet =
			this.#source?.kind === 'native'
				? this.#client.isReportOfOwnSet(path, String(value), heldWindow)
				: (heldWindow === undefined || this.#client.isReportOfOwnSet(path, String(value), heldWindow)) &&
					this.#client.isEchoOfOwnSet(path, String(value))
		if (ownSet) return
		// The Subscription reports every control; a control that is not claimed (or nothing, when nothing is) is
		// someone else's, and must not be decoded, let alone re-centred
		if (!this.#claimedValPaths.has(path)) return
		const input = this.#decoder.decode(path, value)
		if (!input) return
		const control = this.#claims?.taken.find((c) => `${c.path}/val` === path)
		if (control && input.type !== 'rotate') this.#onButtonMoved(control, input.type === 'down')
		if (!this.#listener) return
		if (control && this.#isBorrowed(control)) return
		this.#logger.debug(`${input.type} ${path}${input.type === 'rotate' ? ` ${input.delta}` : ''}`)
		this.#listener.onInput(input)
	}

	/**
	 * We never write a held button's `val`, so while it is held a report of our unlit value is the release, unless
	 * it is the echo of a Set sent just before the press (real Compact: within 50 ms).
	 */
	#heldEchoWindow(path: string, value: number): number | undefined {
		if (value !== BUTTON_UNLIT_VALUE || !this.#decoder.heldValPaths.includes(path)) return undefined
		return HELD_ECHO_WINDOW_MS
	}

	/**
	 * The WING set the button's `val` to 127 or 0 itself. After a release, Companion's next draw (or, failing one,
	 * the fallback) lights the LED again if it should be: not at once, as the draw still shows the button pressed.
	 */
	#onButtonMoved(control: ClaimedControl, down: boolean): void {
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
	 * `force`: write even what was written before, because the WING changed it. `parts`: write only these labels.
	 * A column showing the take-back warning gets the warning's label and red instead, and its LED is left to the
	 * blink.
	 */
	#writeColumn(
		bank: Bank,
		column: number,
		options: DrawOptions & { force?: boolean; parts?: readonly ControlPart[] },
	): void {
		if (!this.#client.isConnected) return
		const claims = this.#claims
		// A column with no control taken over is the engineer's, and so is a control that is not taken over
		if (!claims?.isColumnTaken(bank, column)) return
		const taken = claims.takenParts(bank, column)
		const path = columnPath(bank, column)
		const written = this.#written.get(path) ?? { names: {} }
		this.#written.set(path, written)

		const warning = this.#takeBacks.warningParts(bank, column)
		const warningName = this.#takeBacks.warningName(bank, column)
		if (options.names) {
			for (const part of taken) {
				if (options.parts && !options.parts.includes(part)) continue
				const name =
					warningName !== undefined && warning?.has(part)
						? warningName
						: toWingName(this.#display.get(partPath(bank, column, part))?.text) || BLANK_NAME
				const unkept = written.unkeptNames?.[part]
				const kept = unkept?.asked === name ? unkept.kept : name
				if (options.force || written.names[part] !== kept) {
					written.names[part] = name
					this.#client.set(`${path}/${part}/name`, name)
				}
			}
		}

		if (options.colors) {
			// One `col`/`led` pair per column (WRP p.76): the first control taken over of upper button, lower
			// button and encoder drives it
			const source = colorSource(taken)
			const display = source && this.#display.get(partPath(bank, column, source))
			const color = toWingColor(display?.color)
			const col = warning ? WARNING_COLOR : color.index
			const led = (display?.led ?? color.on) ? 1 : 0
			if (options.force || written.col !== col) {
				written.col = col
				// As ascii text, which avoids the unverified int offset (research §2.4)
				this.#client.set(`${path}/col`, String(col))
			}
			if (!warning && (options.force || written.led !== led)) {
				written.led = led
				this.#client.set(`${path}/led`, led)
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
		if (this.#decoder.heldValPaths.includes(valPath)) return
		const written = this.#written.get(columnPath(bank, column))
		if (!written) return
		const vals = (written.vals ??= {})
		if (!force && vals[part] === val) return
		vals[part] = val
		this.#client.set(valPath, val)
	}
}
