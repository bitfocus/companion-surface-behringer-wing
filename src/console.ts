import EventEmitter from 'node:events'
import { createModuleLogger, type ModuleLogger } from '@companion-surface/base'
import { WingOscClient } from './wing/osc-client.js'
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
import { ControlInputDecoder, ENCODER_CENTRE, type ControlInput } from './events/decoder.js'
import type { ControlEventSource } from './events/source.js'
import { hasWingPage, type ConnectionConfig } from './config.js'
import { WARNING_COLOR, WARNING_NAME } from './warning.js'
import { TakeBacks, type ColumnWritten, type DrawOptions, type TakeBack } from './takeback.js'

/** How often to check that the claimed controls are still ours (a snapshot recall can undo the claim). */
const VERIFY_INTERVAL = 10000
/**
 * How often to read which layer the console shows. Changes also arrive as events, but whether the console
 * reports them (and in which form) is unverified, so this is the fallback.
 */
const VIEW_POLL_INTERVAL = 1000

/** Full and Rack: the selected user layer. A Get answers the ascii 1..16 (WRP p.72 fn 66). */
export const LAYER_SELECT_PATH = '/$ctl/user/sel'
/** Compact: the mode of the 16 buttons, USER/DCA/MAIN/BUS (WRP p.64). */
export const COMPACT_MODE_PATH = '/$ctl/cfg/cscmode'

export interface WingConsoleEvents {
	/** The console answered and its views are claimed: open the surface */
	ready: [info: WingInfo, views: View[]]
	/** The console stopped answering: close the surface */
	lost: []
	/** The console now shows another view: an index into the ready views, or null for one that is not used */
	viewChanged: [index: number | null]
	/** Settings that apply without a reconnect changed (pages, restore) */
	configChanged: []
	/** A taken-over control was changed on the WING, and Companion took it back (see {@link TakeBack}) */
	takenBack: [takeBack: TakeBack]
}

/** Makes the event source for a console. The OSC client is passed for sources that share it. */
export type EventSourceFactory = (config: ConnectionConfig, client: WingOscClient) => ControlEventSource

export interface InputListener {
	onInput(input: ControlInput): void
}

/**
 * One WING: the OSC client, the event source, the claimed views, which view the console shows, and the display
 * state of every column.
 */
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
	/** By part path: whether the last draw of the control wrote its label and colour (the surface's settings) */
	readonly #drawOptions = new Map<string, DrawOptions>()
	#listener: InputListener | null = null

	#claims: ControlClaims | null = null
	/**
	 * WING and Rack, and the Compact with "Take over only used buttons": a control is taken over only while
	 * Companion uses it (see `isUsedDisplay`) or it is a page button. Else the Compact takes over every control
	 * of the chosen views.
	 */
	#takeOnUse = false
	/** The plugin's own, so always used */
	#pageButtonPaths = new Set<string>()
	readonly #awaitingDraw = new Set<string>()
	#onWingPage = new Set<string>()
	/** The `…/val` paths of the controls taken over; events on any other control are ignored */
	#claimedValPaths = new Set<string>()
	/** Notices when what is taken over is changed on the WING, takes it back and warns */
	readonly #takeBacks: TakeBacks
	#views: View[] = []
	#activeView: number | null = null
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
		})

		this.#client.on('connected', (info) => {
			this.#onConnected(info).catch((e) => this.#logger.error(`Failed to set up the console: ${e}`))
		})
		this.#client.on('lost', () => this.#onLost())
	}

	get config(): ConnectionConfig {
		return this.#config
	}

	/** Apply settings that need no reconnect. Returns false if the change needs a new connection. */
	updateConfig(config: ConnectionConfig): boolean {
		const reconnectKey = (c: ConnectionConfig) =>
			JSON.stringify({
				...c,
				startPage: 0,
				compactPages: {},
				compactWrap: true,
				restoreOnClose: false,
				compactOnlyUsed: false,
				compactWingPage: false,
				compactHold: 'ends',
				compactHoldPages: 0,
			})
		if (reconnectKey(config) !== reconnectKey(this.#config)) return false
		this.#config = config
		if (!hasWingPage(config)) this.#onWingPage = new Set()
		this.#reconcile()
		this.emit('configChanged')
		return true
	}

	get info(): WingInfo | null {
		return this.#client.info
	}

	/** Whether `stop()` was called: the console emits nothing more, `lost` included. */
	get stopped(): boolean {
		return this.#stopped
	}

	get views(): readonly View[] {
		return this.#views
	}

	/** The index of the view the console shows, or null if it shows one that is not used (or is unknown). */
	get activeView(): number | null {
		return this.#activeView
	}

	/** Start talking to the console. The event source starts once the console is known to be the configured type. */
	start(): void {
		this.#client.start()
	}

	/** Restore the originals if configured, then stop. Waits briefly so the restore is actually sent. */
	async stop(): Promise<void> {
		if (this.#stopped) return
		this.#stopped = true
		this.#clearTimers()
		this.#takeBacks.flushLog()
		// Close the surface now: Companion may open the next connection's surface before this one finishes
		if (this.#client.isConnected) this.emit('lost')
		this.#stopSource()
		// A warning ends with Companion's label, colour and LED, which the restore may then replace
		let written = this.#takeBacks.endAll() && this.#client.isConnected
		if (this.#claims && this.config.restoreOnClose && this.#client.isConnected) {
			await this.#claims.settled()
			this.#claims.restore()
			written = true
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
	 * Called by the surface when Companion draws one of its controls. On a WING or Rack this also decides whether
	 * the control is taken over: a used control is (originals first), an empty one is given back at once. A page
	 * button counts as used whatever it shows. Ignored once stopping, so nothing is taken over again after the
	 * restore.
	 */
	draw(bank: Bank, column: number, part: ControlPart, display: PartDisplay, options: DrawOptions): void {
		if (this.#stopped) return
		this.#display.set(partPath(bank, column, part), display)
		this.#awaitingDraw.delete(partPath(bank, column, part))
		this.#drawOptions.set(partPath(bank, column, part), { names: options.names, colors: options.colors })
		const control = this.#perControl ? this.#claims?.control(bank, column, part) : undefined
		if (control) {
			const used = this.#isUsed(control) === true
			// The last warning control given back ends its column's warning
			const ended = !used && this.#takeBacks.release(bank, column, part)
			this.#setUsed(control, used, ended)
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
	 * The views (by index) on their WING page. Their buttons get their own function back, except the page buttons;
	 * a view that leaves its WING page is taken over again.
	 */
	setWingPages(views: readonly number[]): void {
		const ids = new Set(
			hasWingPage(this.#config) ? views.map((i) => this.#views[i]?.id).filter((id) => id !== undefined) : [],
		)
		const changed = new Set([...ids, ...this.#onWingPage].filter((id) => ids.has(id) !== this.#onWingPage.has(id)))
		if (changed.size === 0) return
		this.#onWingPage = ids
		this.#reconcile((control) => changed.has(this.#viewOf(control)?.id ?? ''))
	}

	/** Called by the surface when Companion blanks it. Turns the LEDs of the shown view off but keeps the labels. */
	blank(): void {
		const view = this.#activeView === null ? null : this.#views[this.#activeView]
		for (const bank of view?.banks ?? []) {
			for (let column = 1; column <= COLUMN_COUNT; column++) {
				for (const part of bank.parts)
					this.#display.set(partPath(bank, column, part), { text: undefined, color: undefined })
				this.#writeColumn(bank, column, { names: false, colors: true })
			}
		}
	}

	/**
	 * Check every taken-over column now, as a fallback for change events that did not come; normally run every
	 * 10 s. Public for tests.
	 */
	async verifyNow(): Promise<void> {
		await this.#takeBacks.checkAll()
	}

	/** Read which view the console shows now; normally run every second. Public for tests. */
	async readActiveViewNow(): Promise<void> {
		const info = this.#client.info
		if (!info || this.#views.length === 0) return

		let viewId: string | null = null
		if (info.model === 'compact') {
			const mode = await this.#client.get(COMPACT_MODE_PATH)
			if (mode === undefined) return
			viewId = compactViewForMode(mode)
		} else {
			const sel = await this.#client.get(LAYER_SELECT_PATH)
			if (sel === undefined) return
			viewId = String(Number(sel))
		}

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

		const views = viewsForModel(info.model).filter((v) => this.config.views.includes(v.id))
		if (views.length === 0) {
			this.#logger.warn(
				'No layers are chosen, so nothing is claimed. Type layers under "Layers" (WING, WING Rack) or tick views (WING Compact) in the connection settings.',
			)
			return
		}

		const banks = views.flatMap((v) => v.banks)
		// After a reconnect the same claims go on, so they keep the originals and know what was taken over
		if (!this.#claims || this.#views.map((v) => v.id).join() !== views.map((v) => v.id).join()) {
			this.#claims = new ControlClaims(this.#client, banks, this.config.midiChannel)
		}
		this.#views = views
		this.#activeView = null
		this.#decoder.reset()
		this.#takeBacks.stopWarnings()
		this.#written.clear()
		this.#claimedValPaths = new Set()
		this.#takeBacks.follow([])
		this.#takeOnUse = info.model !== 'compact' || this.config.compactOnlyUsed
		this.#onWingPage = new Set(hasWingPage(this.config) ? views.map((v) => v.id) : [])

		// The Compact: every control, unless it takes over only what is used. Else only what was taken over before a
		// reconnect; the rest follows Companion's draws
		await (this.#perControl ? this.#claims.claim(this.#claims.taken) : this.#claims.claim())
		if (this.#stopped) return
		if (this.#perControl) this.#reconcile()
		this.#startSource()
		this.#onTakenChanged()
		await this.readActiveViewNow()

		this.#clearTimers()
		this.#verifyTimer = setInterval(() => {
			this.verifyNow().catch((e) => this.#logger.warn(`Verify failed: ${e}`))
		}, VERIFY_INTERVAL)
		this.#viewTimer = setInterval(() => {
			this.readActiveViewNow().catch((e) => this.#logger.debug(`Reading the layer failed: ${e}`))
		}, VIEW_POLL_INTERVAL)

		this.emit('ready', info, views)
	}

	/** Whether each control is decided on its own, rather than every control of the chosen views being taken over. */
	get #perControl(): boolean {
		return this.#takeOnUse || hasWingPage(this.#config)
	}

	/** undefined: not known until the control's next draw */
	#isUsed(control: ClaimedControl): boolean | undefined {
		if (this.#pageButtonPaths.has(control.path)) return true
		if (this.#onWingPage.has(this.#viewOf(control)?.id ?? '')) return false
		if (!this.#takeOnUse) return true
		if (this.#awaitingDraw.has(control.path)) return undefined
		const display = this.#display.get(control.path)
		return display !== undefined && isUsedDisplay(display)
	}

	#viewOf(control: ClaimedControl): View | undefined {
		return this.#views.find((v) => v.banks.includes(control.bank))
	}

	/** Does nothing before the console answers: connecting applies it then. */
	#reconcile(filter: (control: ClaimedControl) => boolean = () => true): void {
		const claims = this.#claims
		if (!claims || this.#client.info?.model !== 'compact' || !this.#client.isConnected) return
		this.#takeOnUse = this.#config.compactOnlyUsed
		for (const control of claims.controls) {
			if (!filter(control)) continue
			const { bank, column, part } = control
			const used = this.#isUsed(control)
			if (used === undefined) continue
			if (used === claims.isTaken(control) && !claims.isPending(control)) continue
			const ended = !used && this.#takeBacks.release(bank, column, part)
			this.#setUsed(control, used, ended)
		}
	}

	/** Hold nothing on a console of another type: no claims to restore, and no Subscription or native connection. */
	#refuse(): void {
		this.#stopSource()
		this.#claims = null
		this.#takeOnUse = false
		this.#onWingPage = new Set()
		this.#claimedValPaths = new Set()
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
		source.on('value', (path, value) => this.#onValue(path, value))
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
		for (const ref of this.#decoder.heldControls()) this.#listener?.onInput({ type: 'up', ref })
		this.#decoder.reset()
		this.emit('lost')
	}

	#clearTimers(): void {
		clearInterval(this.#verifyTimer)
		clearInterval(this.#viewTimer)
		this.#verifyTimer = undefined
		this.#viewTimer = undefined
	}

	/**
	 * Take a control over (`used`) or give it back, then write its column, as its latest draw asks, when that is
	 * done. `warningEnded`: the column's warning ended with this give-back, so the rest of the column shows what it
	 * did before.
	 */
	#setUsed(control: ClaimedControl, used: boolean, warningEnded: boolean): void {
		const claims = this.#claims
		if (!claims) return
		claims
			.use(control, used)
			.then((changed) => {
				if (this.#stopped || claims !== this.#claims) return
				if (changed) this.#onTakenChanged()
				const path = columnPath(control.bank, control.column)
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

	/** What the last draw of a control wrote: nothing when it was not drawn. */
	#drawOptionsOf(bank: Bank, column: number, part: ControlPart): DrawOptions {
		return this.#drawOptions.get(partPath(bank, column, part)) ?? { names: false, colors: false }
	}

	/** A column was taken back: let its encoder and the native source follow a changed mode, and tell the surface. */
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

	#onValue(path: string, value: number): void {
		if (path === LAYER_SELECT_PATH || path === COMPACT_MODE_PATH) {
			// The event's own value may be 0- or 1-based (WRP p.72 fn 66), so read the ascii form instead
			this.readActiveViewNow().catch((e) => this.#logger.debug(`Reading the layer failed: ${e}`))
			return
		}
		if (this.#takeBacks.onValue(path)) return
		if (Number.isNaN(value)) return
		// The Subscription reports every control; a control that is not claimed (or nothing, when nothing is) is
		// someone else's, and must not be decoded, let alone re-centred
		if (!this.#claimedValPaths.has(path)) return
		const input = this.#decoder.decode(path, value)
		if (!input || !this.#listener) return
		this.#logger.debug(`${input.type} ${path}${input.type === 'rotate' ? ` ${input.delta}` : ''}`)
		this.#listener.onInput(input)
	}

	/**
	 * `force`: write even what was written before, because the WING changed it. `parts`: write only these labels.
	 * A column showing the take-back
	 * warning gets the warning's label and red instead, and its LED is left to the blink.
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
		if (options.names) {
			for (const part of taken) {
				if (options.parts && !options.parts.includes(part)) continue
				const name = warning?.has(part)
					? WARNING_NAME
					: toWingName(this.#display.get(partPath(bank, column, part))?.text)
				if (options.force || written.names[part] !== name) {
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
	}
}
