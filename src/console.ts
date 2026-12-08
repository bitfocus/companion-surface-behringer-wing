import EventEmitter from 'node:events'
import { createModuleLogger, type ModuleLogger } from '@companion-surface/base'
import { GET_TIMEOUT_MS, LOST_AFTER_MS, type WingLink, type WingValue } from './wing/link.js'
import { columnPath, compactViewForMode, viewsForModel, type View } from './wing/banks.js'
import { modelDisplayName, type WingInfo } from './wing/info.js'
import { ControlInputDecoder, ENCODER_CENTRE, type ControlInput } from './events/decoder.js'
import { sameSetup, setupProblems, type ConnectionConfig } from './config.js'
import { PAGE_LOCK_WARNING_NAME, SETUP_WARNING_NAME } from './ownership/warning.js'
import { ControlOwnership, type Route, type TakeBack, type WingEdit } from './ownership/ownership.js'

/** ms. A snapshot recall can undo the claim. */
const VERIFY_INTERVAL = 10000
/**
 * How often to read which layer the console shows. Changes also arrive as events, but whether the console
 * reports them (and in which form) is unverified, so this is the fallback.
 */
const VIEW_POLL_INTERVAL = 1000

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

export interface InputListener {
	onInput(input: ControlInput, to: Exclude<Route, 'nowhere'>): void
}

export class WingConsole extends EventEmitter<WingConsoleEvents> {
	#config: ConnectionConfig
	readonly #logger: ModuleLogger
	readonly #link: WingLink
	readonly #controls: ControlOwnership
	/** Only while the console matches the configured type: a refused console must keep its Subscription free */
	#listening = false
	readonly #decoder: ControlInputDecoder
	#listener: InputListener | null = null
	readonly #confirmingHeld = new Set<string>()
	/** Since the connection started or the settings were last saved */
	#pageLockShown = false
	#activeView: number | null = null
	#selections = 0
	#readyCount = 0
	#verifyTimer: NodeJS.Timeout | undefined
	#viewTimer: NodeJS.Timeout | undefined
	#stopped = false

	constructor(config: ConnectionConfig, link: WingLink) {
		super()
		this.#config = config
		this.#logger = createModuleLogger(`Console/${config.address}`)
		this.#link = link
		this.#decoder = new ControlInputDecoder((valPath) => this.#link.write(valPath, ENCODER_CENTRE))
		this.#controls = new ControlOwnership(link, config, (valPath) => this.#decoder.heldValPaths.includes(valPath))
		this.#controls.on('claimsChanged', ({ released, encoders }) => this.#onClaimsChanged(released, encoders))
		this.#controls.on('takenBack', (takeBack, edit) => this.#onTakenBack(takeBack, edit))

		this.#link.on('reachable', (info) => {
			this.#onConnected(info).catch((e) => this.#logger.error(`Failed to prepare the console: ${e}`))
		})
		this.#link.on('unreachable', () => this.#onLost())
		// The release of a held control may be lost with it: Companion must not keep the key down
		this.#link.on('may-have-missed', () => this.#confirmHeld())
		this.#link.on('change', (path, value) => this.#onValue(path, value))
	}

	get config(): ConnectionConfig {
		return this.#config
	}

	get controls(): ControlOwnership {
		return this.#controls
	}

	/** Returns false if the change needs a new connection. */
	updateConfig(config: ConnectionConfig): boolean {
		const reconnectKey = (c: ConnectionConfig) =>
			JSON.stringify(Object.entries(c).filter(([key]) => !LIVE_SETTINGS.includes(key as keyof ConnectionConfig)))
		if (reconnectKey(config) !== reconnectKey(this.#config)) return false
		const setupChanged = !sameSetup(config, this.#config)
		this.#config = config
		this.#pageLockShown = false
		this.#controls.setConfig(config)
		this.emit('configChanged')
		if (setupChanged) this.showSetupWarning()
		return true
	}

	get info(): WingInfo | null {
		return this.#link.info
	}

	/** Once true, the console emits nothing more, `lost` included. */
	get stopped(): boolean {
		return this.#stopped
	}

	get views(): readonly View[] {
		return this.#controls.views
	}

	/** null: a view that is not used, or not known yet */
	get activeView(): number | null {
		return this.#activeView
	}

	/** Ready again after the console stopped responding, rather than for the first time */
	get reconnected(): boolean {
		return this.#readyCount > 1
	}

	/** Console changes are listened to once the console is known to be the configured type. */
	start(): void {
		this.#link.start()
	}

	/**
	 * Restores the originals if configured, and setup holds and the set menu always. Waits briefly so the restore is
	 * actually sent.
	 */
	async stop(): Promise<void> {
		if (this.#stopped) return
		this.#stopped = true
		this.#clearTimers()
		// Close the surface now: Companion may open the next connection's surface before this one finishes
		if (this.#link.isReachable) this.emit('lost')
		this.#stopListening()
		const written = await this.#controls.close()
		if (written) await new Promise((resolve) => setTimeout(resolve, 250))
		this.#link.stop()
		this.removeAllListeners()
	}

	attach(listener: InputListener): () => void {
		this.#listener = listener
		return () => {
			if (this.#listener === listener) this.#listener = null
		}
	}

	/** WING and Rack only. Emits `viewChanged` at once, without waiting for the console to report the layer. */
	selectView(index: number): void {
		const view = this.views[index]
		if (!view || this.#config.model === 'compact' || !this.#link.isReachable) return
		this.#selections++
		// As ascii, the form a Get answers, which avoids the 0- or 1-based int (WRP p.72 fn 66)
		this.#link.write(LAYER_SELECT_PATH, view.id)
		if (index === this.#activeView) return
		this.#activeView = index
		this.emit('viewChanged', index)
	}

	/**
	 * If the setup is wrong (see `setupProblems`), show the setup warning on column 1 of the view shown (the first
	 * view while none is).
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
		const bank = this.views[this.#activeView ?? 0]?.banks[0]
		if (bank) await this.#controls.warn(bank, name)
	}

	async #readActiveView(): Promise<void> {
		const info = this.#link.info
		if (!info || this.views.length === 0) return

		let viewId: string | null = null
		const selections = this.#selections
		if (info.model === 'compact') {
			const { value: mode } = await this.#link.read(COMPACT_MODE_PATH)
			if (mode === undefined) return
			viewId = compactViewForMode(mode)
		} else {
			const { value: sel } = await this.#link.read(LAYER_SELECT_PATH)
			if (sel === undefined) return
			viewId = String(Number(sel))
		}

		// A read sent before our own selection may still answer the layer it replaced
		if (selections !== this.#selections) return
		const index = this.views.findIndex((v) => v.id === viewId)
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

		this.#activeView = null
		this.#decoder.reset()
		const resumed = await this.#controls.connect(views)
		if (resumed === undefined || this.#stopped) return
		this.#listening = true
		this.#watch()
		// The engineer may have edited the console during the drop: their values become the originals
		if (resumed) await this.#controls.check()
		if (this.#stopped) return
		await this.#readActiveView()
		if (this.#stopped) return

		this.#clearTimers()
		this.#verifyTimer = setInterval(() => {
			this.#controls.check().catch((e) => this.#logger.warn(`Verify failed: ${e}`))
		}, VERIFY_INTERVAL)
		this.#viewTimer = setInterval(() => {
			this.#readActiveView().catch((e) => this.#logger.debug(`Reading the layer failed: ${e}`))
		}, VIEW_POLL_INTERVAL)

		this.#readyCount++
		this.emit('ready', info, views)
	}

	/** Hold nothing on a console of another type: no claims to restore, and no Subscription or native connection. */
	#refuse(): void {
		this.#stopListening()
		this.#controls.refuse()
		this.#activeView = null
		this.#decoder.reset()
	}

	#stopListening(): void {
		this.#listening = false
		this.#link.watch([])
	}

	#watch(): void {
		if (this.#listening) this.#link.watch([...this.#controls.watchedPaths, LAYER_SELECT_PATH, COMPACT_MODE_PATH])
	}

	#onLost(): void {
		if (this.#stopped) return // stop() already closed the surface
		this.#clearTimers()
		this.#controls.lose()
		// Release anything held, so Companion does not keep a button pressed forever
		this.#releaseHeld()
		this.#decoder.reset()
		this.emit('lost')
	}

	#releaseHeld(): void {
		for (const ref of this.#decoder.releaseAll()) this.#listener?.onInput({ type: 'up', ref }, 'companion')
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
			const { value } = await this.#link.read(valPath)
			if (this.#stopped || !this.#decoder.heldValPaths.includes(valPath)) return
			if (value !== undefined && Number(value) > 0) return
			if (value !== undefined || Date.now() >= deadline) break
		}
		const ref = this.#decoder.release(valPath)
		if (ref) this.#listener?.onInput({ type: 'up', ref }, 'companion')
	}

	#clearTimers(): void {
		clearInterval(this.#verifyTimer)
		clearInterval(this.#viewTimer)
		this.#verifyTimer = undefined
		this.#viewTimer = undefined
	}

	/** A control given back while held no longer reports its release, so Companion would keep the key down. */
	#onClaimsChanged(released: readonly string[], encoders: readonly string[]): void {
		for (const path of released) {
			const ref = this.#decoder.release(path)
			if (ref) this.#listener?.onInput({ type: 'up', ref }, 'companion')
		}
		for (const path of encoders) this.#decoder.setEncoderValue(path, ENCODER_CENTRE)
		this.#watch()
	}

	#onTakenBack(takeBack: TakeBack, edit: WingEdit): void {
		if (edit.parts.enc?.mode !== undefined) {
			this.#decoder.setEncoderValue(`${columnPath(takeBack.bank, takeBack.column)}/enc/val`, ENCODER_CENTRE)
		}
		this.emit('takenBack', takeBack)
	}

	#onValue(path: string, value: WingValue): void {
		if (path === LAYER_SELECT_PATH || path === COMPACT_MODE_PATH) {
			// The event's own value may be 0- or 1-based (WRP p.72 fn 66), so read the ascii form instead
			this.#readActiveView().catch((e) => this.#logger.debug(`Reading the layer failed: ${e}`))
			return
		}
		if (this.#controls.onChange(path, typeof value === 'string' ? value : undefined)) return
		const number = Number(value)
		if (Number.isNaN(number)) return
		// The Subscription reports every control; one that is not claimed (or every one, when nothing is) is someone
		// else's, and must not be decoded, let alone re-centred
		const to = this.#controls.routeOf(path)
		if (to === undefined) return
		const input = this.#decoder.decode(path, number)
		if (!input) return
		if (input.type !== 'rotate') this.#controls.pressed(path, input.type === 'down')
		if (!this.#listener || to === 'nowhere') return
		this.#logger.debug(`${input.type} ${path}${input.type === 'rotate' ? ` ${input.delta}` : ''}`)
		this.#listener.onInput(input, to)
	}
}
