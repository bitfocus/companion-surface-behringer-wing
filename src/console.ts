import EventEmitter from 'node:events'
import { createModuleLogger, type ModuleLogger } from '@companion-surface/base'
import { WingOscClient } from './wing/osc-client.js'
import {
	columnPath,
	compactViewForMode,
	COLUMN_COUNT,
	MAX_NAME_LENGTH,
	partPath,
	viewsForModel,
	type Bank,
	type ControlPart,
	type View,
} from './wing/banks.js'
import { modelDisplayName, type WingInfo } from './wing/info.js'
import { parseHexColor, toWingColor } from './wing/palette.js'
import { ControlClaims, type ClaimedControl } from './claims.js'
import { ControlInputDecoder, ENCODER_CENTRE, type ControlInput } from './events/decoder.js'
import type { ControlEventSource } from './events/source.js'
import type { ConnectionConfig } from './config.js'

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
}

/** Makes the event source for a console. The OSC client is passed for sources that share it. */
export type EventSourceFactory = (config: ConnectionConfig, client: WingOscClient) => ControlEventSource

export interface InputListener {
	onInput(input: ControlInput): void
}

/** What a part shows, as last drawn by Companion. */
export interface PartDisplay {
	text: string | undefined
	color: string | undefined
}

/** What was last written to the console, so unchanged values are not sent again. */
interface ColumnWritten {
	names: Partial<Record<ControlPart, string>>
	col?: number
	led?: number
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
	#listener: InputListener | null = null

	#claims: ControlClaims | null = null
	/**
	 * WING and Rack: a control is taken over only while Companion uses it (see `isUsedDisplay`). The Compact
	 * takes over every control of the chosen views.
	 */
	#takeOnUse = false
	/** The `…/val` paths of the controls taken over; events on any other control are ignored */
	#claimedValPaths = new Set<string>()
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
			JSON.stringify({ ...c, startPage: 0, compactPages: {}, restoreOnClose: false })
		if (reconnectKey(config) !== reconnectKey(this.#config)) return false
		this.#config = config
		this.emit('configChanged')
		return true
	}

	get info(): WingInfo | null {
		return this.#client.info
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
		// Close the surface now: Companion may open the next connection's surface before this one finishes
		if (this.#client.isConnected) this.emit('lost')
		this.#stopSource()
		if (this.#claims && this.config.restoreOnClose && this.#client.isConnected) {
			await this.#claims.settled()
			this.#claims.restore()
			await new Promise((resolve) => setTimeout(resolve, 250))
		}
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
	 * the control is taken over: a used control is (originals first), an empty one is given back at once.
	 */
	draw(
		bank: Bank,
		column: number,
		part: ControlPart,
		display: PartDisplay,
		options: { names: boolean; colors: boolean },
	): void {
		this.#display.set(partPath(bank, column, part), display)
		const control = this.#takeOnUse ? this.#claims?.control(bank, column, part) : undefined
		if (control) {
			this.#use(control, isUsedDisplay(display), options)
			return
		}
		this.#writeColumn(bank, column, options)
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

	/** Check the claims now; normally run every 10 s. Public for tests. */
	async verifyNow(): Promise<void> {
		if (!this.#claims) return
		const reclaimed = await this.#claims.verify()
		if (reclaimed.length === 0) return
		// The console's state was replaced (snapshot recall): write the display again, and let the native source
		// resolve its ids again, because the `val` nodes were recreated
		const columns = new Map(reclaimed.map((c) => [columnPath(c.bank, c.column), c]))
		for (const [path, control] of columns) {
			this.#written.delete(path)
			this.#writeColumn(control.bank, control.column, { names: true, colors: true })
		}
		this.#source?.setWatchedPaths(this.#watchedPaths())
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
		this.#written.clear()
		this.#claimedValPaths = new Set()
		this.#takeOnUse = info.model !== 'compact'

		// The Compact: every control. WING and Rack: only what was taken over before a reconnect; the rest follows
		// Companion's draws
		await (this.#takeOnUse ? this.#claims.claim(this.#claims.taken) : this.#claims.claim())
		if (this.#stopped) return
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

	/** Hold nothing on a console of another type: no claims to restore, and no Subscription or native connection. */
	#refuse(): void {
		this.#stopSource()
		this.#claims = null
		this.#takeOnUse = false
		this.#claimedValPaths = new Set()
		this.#views = []
		this.#activeView = null
		this.#decoder.reset()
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

	/** Take a control over or give it back, then write its column when that is done. */
	#use(control: ClaimedControl, used: boolean, options: { names: boolean; colors: boolean }): void {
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
				this.#writeColumn(control.bank, control.column, options)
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
		this.#source?.setWatchedPaths(this.#watchedPaths())
	}

	#watchedPaths(): string[] {
		return [...(this.#claims?.valPaths ?? []), LAYER_SELECT_PATH, COMPACT_MODE_PATH]
	}

	#onValue(path: string, value: number): void {
		if (path === LAYER_SELECT_PATH || path === COMPACT_MODE_PATH) {
			// The event's own value may be 0- or 1-based (WRP p.72 fn 66), so read the ascii form instead
			this.readActiveViewNow().catch((e) => this.#logger.debug(`Reading the layer failed: ${e}`))
			return
		}
		if (Number.isNaN(value)) return
		// The Subscription reports every control; a control that is not claimed (or nothing, when nothing is) is
		// someone else's, and must not be decoded, let alone re-centred
		if (!this.#claimedValPaths.has(path)) return
		const input = this.#decoder.decode(path, value)
		if (!input || !this.#listener) return
		this.#logger.debug(`${input.type} ${path}${input.type === 'rotate' ? ` ${input.delta}` : ''}`)
		this.#listener.onInput(input)
	}

	#writeColumn(bank: Bank, column: number, options: { names: boolean; colors: boolean }): void {
		if (!this.#client.isConnected) return
		const claims = this.#claims
		// A column with no control taken over is the engineer's, and so is a control that is not taken over
		if (!claims?.isColumnTaken(bank, column)) return
		const taken = bank.parts.filter((part) => {
			const control = claims.control(bank, column, part)
			return control !== undefined && claims.isTaken(control)
		})
		const path = columnPath(bank, column)
		const written = this.#written.get(path) ?? { names: {} }
		this.#written.set(path, written)

		if (options.names) {
			for (const part of taken) {
				const name = toWingName(this.#display.get(partPath(bank, column, part))?.text)
				if (written.names[part] !== name) {
					written.names[part] = name
					this.#client.set(`${path}/${part}/name`, name)
				}
			}
		}

		if (options.colors) {
			// One `col`/`led` pair per column (WRP p.76): the first control taken over of upper button, lower
			// button and encoder drives it
			const source = COLOR_ORDER.find((part) => taken.includes(part))
			const display = source && this.#display.get(partPath(bank, column, source))
			const color = toWingColor(display?.color, written.col ?? 1)
			const led = color.on ? 1 : 0
			if (written.col !== color.index) {
				written.col = color.index
				// As ascii text, which avoids the unverified int offset (research §2.4)
				this.#client.set(`${path}/col`, String(color.index))
			}
			if (written.led !== led) {
				written.led = led
				this.#client.set(`${path}/led`, led)
			}
		}
	}
}

/** Which control's colour lights a column: the first of these that is taken over. */
const COLOR_ORDER: readonly ControlPart[] = ['bu', 'bd', 'enc']

/**
 * Whether Companion uses a control. Empty is blank text (or only spaces) and a black colour: what Companion 5.1
 * draws for a slot with no button, a new untouched button and page buttons. There is no other signal.
 */
export function isUsedDisplay(display: PartDisplay): boolean {
	if ((display.text ?? '').trim() !== '') return true
	const rgb = display.color === undefined ? null : parseHexColor(display.color)
	return rgb !== null && rgb.some((c) => c !== 0)
}

/** Companion text to a WING label: one line, at most 16 characters. A typed `\n` is a line break in Companion. */
export function toWingName(text: string | undefined): string {
	return (text ?? '').replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH)
}
