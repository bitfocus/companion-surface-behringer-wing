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
import { ControlClaims, modeFor, type ClaimedControl, type WingEdit } from './claims.js'
import { ControlInputDecoder, ENCODER_CENTRE, type ControlInput } from './events/decoder.js'
import type { ControlEventSource } from './events/source.js'
import type { ConnectionConfig } from './config.js'
import { changedParts, TakeBackLog, TakeBackWarnings, WARNING_COLOR, WARNING_NAME } from './warning.js'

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

/** A setting of a column that Companion defends: `<part>/mode`, `<part>/name`, `col` or `led`. */
export type ColumnSetting = `${ControlPart}/mode` | `${ControlPart}/name` | 'col' | 'led'

/**
 * Companion took a column's controls back after they were changed on the WING (an engineer's edit or a snapshot
 * recall). The new values are kept as the originals, the modes are ours again, and the column shows the warning
 * (COMPANION, red, a blinking LED) for 6 s before Companion's label and colour come back (see warning.ts).
 */
export interface TakeBack {
	bank: Bank
	column: number
	/** The controls of the column taken over now */
	parts: ControlPart[]
	/** What was changed on the WING */
	settings: ColumnSetting[]
	/** `event`: the WING reported the change. `check`: the 10 s check found it. */
	foundBy: 'event' | 'check'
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
	/** Companion's colour index, kept while a warning shows red: black keeps it */
	color?: number
}

/** What Companion writes of a control: its label, and the colour and LED of its column. As last drawn. */
interface DrawOptions {
	names: boolean
	colors: boolean
}

/**
 * What a warning column goes back to where Companion does not write: what the WING showed before the warning.
 * Companion's own label and colour are written from its draws instead.
 */
interface WarningRestore {
	/** The controls that showed the warning */
	parts: Set<ControlPart>
	names: Partial<Record<ControlPart, string>>
	col?: string
	led?: string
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
	/** By column path, while the column warns */
	readonly #restores = new Map<string, WarningRestore>()
	#listener: InputListener | null = null

	#claims: ControlClaims | null = null
	/**
	 * WING and Rack: a control is taken over only while Companion uses it (see `isUsedDisplay`). The Compact
	 * takes over every control of the chosen views.
	 */
	#takeOnUse = false
	/** The `…/val` paths of the controls taken over; events on any other control are ignored */
	#claimedValPaths = new Set<string>()
	/** The mode, name, `col` and `led` paths of what is taken over, and the column each belongs to */
	#settingPaths = new Map<string, { bank: Bank; column: number }>()
	/** Columns being checked after a change event; `again` when another event came meanwhile */
	readonly #checks = new Map<string, { again: boolean }>()
	/** The latest take-back of each setting path, to stop when the WING does not keep what is written */
	readonly #recentTakeBacks = new Map<string, { value: string; at: number }>()
	/** Columns showing that Companion took them back */
	readonly #warnings = new TakeBackWarnings({
		led: (bank, column, on) => this.#client.set(`${columnPath(bank, column)}/led`, on ? 1 : 0),
		ended: (bank, column) => this.#endWarning(bank, column),
	})
	/** One line per control taken back, or one for a burst */
	readonly #takeBackLog = new TakeBackLog((line) => this.#logger.info(line))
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
		this.#takeBackLog.stop()
		// Close the surface now: Companion may open the next connection's surface before this one finishes
		if (this.#client.isConnected) this.emit('lost')
		this.#stopSource()
		// A warning ends with Companion's label, colour and LED, which the restore may then replace
		let written = this.#warnings.endAll() && this.#client.isConnected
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
	 * the control is taken over: a used control is (originals first), an empty one is given back at once. Ignored
	 * once stopping, so nothing is taken over again after the restore.
	 */
	draw(
		bank: Bank,
		column: number,
		part: ControlPart,
		display: PartDisplay,
		options: { names: boolean; colors: boolean },
	): void {
		if (this.#stopped) return
		this.#display.set(partPath(bank, column, part), display)
		this.#drawOptions.set(partPath(bank, column, part), { names: options.names, colors: options.colors })
		const control = this.#takeOnUse ? this.#claims?.control(bank, column, part) : undefined
		if (control) {
			const used = isUsedDisplay(display)
			// The last warning control given back ends its column's warning
			const ended = !used && this.#warnings.release(bank, column, part)
			this.#use(control, used, options, ended)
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

	/**
	 * Check every taken-over column now, as a fallback for change events that did not come; normally run every
	 * 10 s. Public for tests.
	 */
	async verifyNow(): Promise<void> {
		const claims = this.#claims
		if (!claims) return
		const columns = new Map(claims.taken.map((c) => [columnPath(c.bank, c.column), c]))
		await Promise.all([...columns.values()].map(async (c) => this.#checkColumn(c.bank, c.column, 'check')))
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
		this.#stopWarnings()
		this.#written.clear()
		this.#claimedValPaths = new Set()
		this.#settingPaths = new Map()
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
		this.#settingPaths = new Map()
		this.#views = []
		this.#activeView = null
		this.#decoder.reset()
		this.#stopWarnings()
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
		this.#stopWarnings()
		this.#takeBackLog.stop()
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
	#use(control: ClaimedControl, used: boolean, options: DrawOptions, warningEnded: boolean): void {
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
				if (warningEnded) this.#endWarning(control.bank, control.column)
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

		const settingPaths = new Map<string, { bank: Bank; column: number }>()
		for (const control of this.#claims?.taken ?? []) {
			const at = { bank: control.bank, column: control.column }
			const path = columnPath(control.bank, control.column)
			for (const setting of [`${control.part}/mode`, `${control.part}/name`, 'col', 'led']) {
				settingPaths.set(`${path}/${setting}`, at)
			}
		}
		this.#settingPaths = settingPaths
		this.#source?.setWatchedPaths(this.#watchedPaths())
	}

	#watchedPaths(): string[] {
		return [...(this.#claims?.valPaths ?? []), ...this.#settingPaths.keys(), LAYER_SELECT_PATH, COMPACT_MODE_PATH]
	}

	/** A setting of a taken-over column changed on the WING: check the column, one check at a time. */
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
			} while (state.again && !this.#stopped)
		}
		run()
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
		for (const part of bank.parts) {
			const control = claims.control(bank, column, part)
			if (!control || !claims.isTaken(control)) continue
			expected.set(`${part}/mode`, modeFor(part))
			const name = written?.names[part]
			if (name !== undefined) expected.set(`${part}/name`, name)
		}
		if (expected.size > 0 && written?.col !== undefined) expected.set('col', String(written.col))
		// The LED of a warning column blinks: its Sets are ours, and it is written again when the warning ends
		const warning = this.#warnings.parts(bank, column)
		if (expected.size > 0 && written?.led !== undefined && !warning) expected.set('led', String(written.led))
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
	async #checkColumn(bank: Bank, column: number, foundBy: TakeBack['foundBy']): Promise<void> {
		const claims = this.#claims
		if (!claims || !this.#client.isConnected) return
		const path = columnPath(bank, column)
		const expected = this.#expected(bank, column)
		if (expected.size === 0) return
		const read = async (settings: ColumnSetting[]) =>
			Promise.all(settings.map(async (setting) => this.#client.get(`${path}/${setting}`)))
		/** The settings whose value differs from ours, while ours is still what we expected when reading */
		const differing = (settings: ColumnSetting[], values: (string | undefined)[]) => {
			const now = this.#expected(bank, column)
			const found = new Map<ColumnSetting, string>()
			settings.forEach((setting, i) => {
				const value = values[i]
				const want = expected.get(setting)
				if (value === undefined || want === undefined || now.get(setting) !== want) return
				if (!sameValue(setting, value, want)) found.set(setting, value)
			})
			return found
		}

		const settings = [...expected.keys()]
		const found = differing(settings, await read(settings))
		if (this.#stopped || claims !== this.#claims) return
		const doubtful = [...found].filter(([s, v]) => this.#client.setRecently(`${path}/${s}`, v)).map(([s]) => s)
		if (doubtful.length > 0) {
			await new Promise((resolve) => setTimeout(resolve, CONFIRM_DELAY))
			const again = differing(doubtful, await read(doubtful))
			if (this.#stopped || claims !== this.#claims) return
			for (const setting of doubtful) if (again.get(setting) !== found.get(setting)) found.delete(setting)
		}

		const edit: WingEdit = { parts: {} }
		const changed: ColumnSetting[] = []
		for (const [setting, value] of found) {
			if (this.#isRepeat(`${path}/${setting}`, value)) {
				this.#leave(bank, column, setting, value)
				continue
			}
			changed.push(setting)
			if (setting === 'col') edit.col = value
			else if (setting === 'led') edit.led = value
			else {
				const [part, key] = setting.split('/') as [ControlPart, 'mode' | 'name']
				edit.parts[part] = { ...edit.parts[part], [key]: value }
			}
		}
		if (changed.length === 0) return

		const taken = bank.parts.filter((part) => {
			const control = claims.control(bank, column, part)
			return control !== undefined && claims.isTaken(control)
		})
		const restore = await this.#warningRestore(bank, column, taken, changedParts(taken, changed), found, edit)
		if (this.#stopped || claims !== this.#claims) return
		if (!(await claims.takeBack(bank, column, edit))) return
		if (this.#stopped || claims !== this.#claims) return
		const parts = bank.parts.filter((part) => {
			const control = claims.control(bank, column, part)
			return control !== undefined && claims.isTaken(control)
		})
		// The warning's label and colour are written here, never through the claims, so they are not originals
		this.#restores.set(path, restore)
		this.#warnings.start(bank, column, changedParts(parts, changed))
		this.#writeWarning(bank, column)
		if (changed.some((s) => s.endsWith('/mode'))) {
			if (edit.parts.enc?.mode !== undefined) this.#decoder.setEncoderValue(`${path}/enc/val`, ENCODER_CENTRE)
			// A recall recreates the `val` nodes: let the native source resolve their ids again
			this.#source?.setWatchedPaths(this.#watchedPaths())
		}
		this.#takeBackLog.add({ bank, column, parts, settings: changed })
		this.emit('takenBack', { bank, column, parts, settings: changed, foundBy })
	}

	/** What the last draw of a control wrote: nothing when it was not drawn. */
	#drawOptionsOf(bank: Bank, column: number, part: ControlPart): DrawOptions {
		return this.#drawOptions.get(partPath(bank, column, part)) ?? { names: false, colors: false }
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
			parts: new Set([...(running?.parts ?? []), ...warned]),
			names: { ...running?.names },
			col: running?.col,
			led: running?.led,
		}
		const toRead: ColumnSetting[] = []
		for (const part of warned) {
			if (this.#drawOptionsOf(bank, column, part).names) continue
			const changed = found.get(`${part}/name`)
			if (changed !== undefined) restore.names[part] = changed
			else if (running?.parts.has(part)) continue
			else if (written?.names[part] !== undefined) restore.names[part] = written.names[part]
			else toRead.push(`${part}/name`)
		}
		const source = COLOR_ORDER.find((part) => taken.includes(part))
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

		const values = await Promise.all(toRead.map(async (setting) => this.#client.get(`${path}/${setting}`)))
		toRead.forEach((setting, i) => {
			const value = values[i]
			if (value === undefined) return
			if (setting === 'col' || setting === 'led') {
				restore[setting] = value
				edit[setting] = value
			} else {
				const part = setting.split('/')[0] as ControlPart
				restore.names[part] = value
				edit.parts[part] = { ...edit.parts[part], name: value }
			}
		})
		return restore
	}

	/** Show the warning's label on the controls that warn, and its red on the column. The LED is the blink's. */
	#writeWarning(bank: Bank, column: number): void {
		const parts = this.#warnings.parts(bank, column)
		if (!parts || !this.#client.isConnected) return
		const path = columnPath(bank, column)
		const written = this.#written.get(path) ?? { names: {} }
		this.#written.set(path, written)
		for (const part of parts) {
			written.names[part] = WARNING_NAME
			this.#client.set(`${path}/${part}/name`, WARNING_NAME)
		}
		written.col = WARNING_COLOR
		this.#client.set(`${path}/col`, String(WARNING_COLOR))
	}

	/** End every warning without writing anything: the connection was lost, or another console answered. */
	#stopWarnings(): void {
		this.#warnings.stopAll()
		this.#restores.clear()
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
		for (const [settingPath, recent] of this.#recentTakeBacks) {
			if (settingPath.startsWith(`${path}/`)) recent.at = now
		}
		const claims = this.#claims
		if (!claims?.isColumnTaken(bank, column) || !this.#client.isConnected) return
		const taken = bank.parts.filter((part) => {
			const control = claims.control(bank, column, part)
			return control !== undefined && claims.isTaken(control)
		})
		const parts = taken.filter((part) => restore?.parts.has(part) ?? true)
		const companionNames = parts.filter((part) => this.#drawOptionsOf(bank, column, part).names)
		const source = COLOR_ORDER.find((part) => taken.includes(part))
		const companionColors = source !== undefined && this.#drawOptionsOf(bank, column, source).colors
		this.#writeColumn(bank, column, { names: true, colors: companionColors, force: true, parts: companionNames })

		const written = this.#written.get(path)
		for (const part of parts) {
			if (companionNames.includes(part)) continue
			// Not Companion's: no longer defended
			if (written) delete written.names[part]
			const name = restore?.names[part]
			if (name !== undefined) this.#client.set(`${path}/${part}/name`, name)
		}
		if (!companionColors) {
			if (written) {
				delete written.col
				delete written.led
			}
			if (restore?.col !== undefined) this.#client.set(`${path}/col`, restore.col)
			if (restore?.led !== undefined) this.#client.set(`${path}/led`, restore.led)
		}
	}

	/**
	 * Whether the WING reports the same changed value again right after it was taken back: it does not keep what
	 * we write (it may change a label's form, for example), and taking it back again would loop.
	 */
	#isRepeat(settingPath: string, value: string): boolean {
		const now = Date.now()
		const recent = this.#recentTakeBacks.get(settingPath)
		this.#recentTakeBacks.set(settingPath, { value, at: now })
		if (recent?.value === value && now - recent.at < REPEAT_WINDOW) {
			this.#logger.warn(`${settingPath} does not keep the value written to it; leaving it as ${value}`)
			return true
		}
		return false
	}

	/**
	 * Count a label, colour or LED the WING does not keep as what the column shows, so the 10 s check does not take
	 * it back again. The next change Companion draws is written as usual.
	 */
	#leave(bank: Bank, column: number, setting: ColumnSetting, value: string): void {
		const written = this.#written.get(columnPath(bank, column))
		if (!written) return
		if (setting === 'col' || setting === 'led') {
			const number = Number(value)
			if (Number.isFinite(number)) written[setting] = number
		} else {
			const [part, key] = setting.split('/') as [ControlPart, 'mode' | 'name']
			if (key === 'name') written.names[part] = value
		}
	}

	#onValue(path: string, value: number): void {
		if (path === LAYER_SELECT_PATH || path === COMPACT_MODE_PATH) {
			// The event's own value may be 0- or 1-based (WRP p.72 fn 66), so read the ascii form instead
			this.readActiveViewNow().catch((e) => this.#logger.debug(`Reading the layer failed: ${e}`))
			return
		}
		const setting = this.#settingPaths.get(path)
		// The warning's own blink
		if (setting && path.endsWith('/led') && this.#warnings.parts(setting.bank, setting.column)) return
		if (setting) {
			// Mode and name are text, so the value only says that something changed
			this.#onSettingChanged(setting.bank, setting.column)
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
		const taken = bank.parts.filter((part) => {
			const control = claims.control(bank, column, part)
			return control !== undefined && claims.isTaken(control)
		})
		const path = columnPath(bank, column)
		const written = this.#written.get(path) ?? { names: {} }
		this.#written.set(path, written)

		const warning = this.#warnings.parts(bank, column)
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
			const source = COLOR_ORDER.find((part) => taken.includes(part))
			const display = source && this.#display.get(partPath(bank, column, source))
			const color = toWingColor(display?.color, written.color ?? written.col ?? 1)
			written.color = color.index
			const col = warning ? WARNING_COLOR : color.index
			const led = color.on ? 1 : 0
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

/** How long to wait before reading again a value that may be a late report of our own Set. */
const CONFIRM_DELAY = 100

/** A take-back of the same value within this time means the WING does not keep what is written. */
const REPEAT_WINDOW = 2000

/**
 * Whether the WING's value is the one Companion wrote. `col` and `led` are compared as numbers; a form we do not
 * know counts as the same, so an unexpected reply never makes us write in a loop.
 */
function sameValue(setting: ColumnSetting, actual: string, expected: string): boolean {
	if (setting !== 'col' && setting !== 'led') return actual === expected
	if (setting === 'led' && /^(on|true)$/i.test(actual)) return expected === '1'
	if (setting === 'led' && /^(off|false)$/i.test(actual)) return expected === '0'
	const number = Number(actual)
	if (!Number.isFinite(number)) return true
	if (setting === 'led') return (number !== 0 ? '1' : '0') === expected
	return String(number) === expected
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
