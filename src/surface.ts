import {
	createModuleLogger,
	type CardGenerator,
	type ModuleLogger,
	type SurfaceContext,
	type SurfaceDrawProps,
	type SurfaceInstance,
} from '@companion-surface/base'
import type { WingConsole } from './console.js'
import type { PartDisplay } from './wing/display.js'
import type { View } from './wing/banks.js'
import type { ControlInput } from './events/decoder.js'
import type { Control, PluginControl, Route } from './ownership/ownership.js'
import type { SurfaceGrid } from './grid.js'
import type { Navigator, NavigatorPort } from './navigator/navigator.js'
import { DEFAULT_SURFACE_CONFIG, parseSurfaceConfig, type SurfaceConfig } from './config.js'

/**
 * One WING as a Companion surface: it passes Companion's draws to the console and the console's presses to
 * Companion, and leaves where the surface is to the connection's navigator.
 */
export class WingSurface implements SurfaceInstance {
	readonly surfaceId: string
	readonly productName: string
	readonly #logger: ModuleLogger
	readonly #console: WingConsole
	readonly #navigator: Navigator
	readonly #grid: SurfaceGrid
	readonly #context: SurfaceContext
	/** The last draw of each control on each page, so a view's labels can be written as soon as it is shown */
	readonly #drawn = new Map<number | undefined, Map<string, PartDisplay>>()
	/** Held buttons, by console control, so a release goes to the button that was pressed even if the layer changed */
	readonly #held = new Map<string, string>()
	#config: SurfaceConfig = DEFAULT_SURFACE_CONFIG
	#wingPages: string | undefined
	#menuShown: string | undefined
	#detach: (() => void) | undefined

	constructor(
		surfaceId: string,
		productName: string,
		wing: WingConsole,
		navigator: Navigator,
		grid: SurfaceGrid,
		context: SurfaceContext,
	) {
		this.surfaceId = surfaceId
		this.productName = productName
		this.#console = wing
		this.#navigator = navigator
		this.#grid = grid
		this.#context = context
		this.#logger = createModuleLogger(`Surface/${surfaceId}`)
	}

	async init(): Promise<void> {
		const detachInput = this.#console.attach({ onInput: (input, to) => this.#onInput(input, to) })
		// The host logs any disconnect as a surface error, so a deliberate stop names itself rather than a lost console
		const onLost = () =>
			this.#context.disconnect(
				new Error(this.#console.stopped ? 'The connection was stopped' : 'The WING stopped responding'),
			)
		const onView = (index: number | null) => this.#onViewChanged(index)
		const onConfig = () => {
			this.#navigator.setConfig(this.#console.config)
			// Without WING pages, the console forgets the views given back
			this.#wingPages = undefined
			// onStuck does not fire again while the surface stays stuck
			if (this.#navigator.stuck) this.#console.controls.showPageLockWarning(this.#console.activeView)
			this.#followWingPages()
			this.#writePageButtons()
		}
		this.#console.on('lost', onLost)
		this.#console.on('viewChanged', onView)
		this.#console.on('configChanged', onConfig)
		this.#detach = () => {
			detachInput()
			this.#console.off('lost', onLost)
			this.#console.off('viewChanged', onView)
			this.#console.off('configChanged', onConfig)
		}
		// Stopped while Companion was opening the surface: its 'lost' came before the listener, so close now, or the
		// surface stays open in Companion and the restarted connection's surface (same id) is refused
		if (this.#console.stopped) {
			onLost()
			return
		}
		this.#console.controls.drawnByPlugin(this.#pageButtons())
		this.#navigator.setConfig(this.#console.config)
		this.#navigator.attach(this.#port(), this.#console.views.length, this.#grid.pageButtons)
		this.#onViewChanged(this.#console.activeView)
		if (!this.#console.reconnected) this.#console.controls.showSetupWarning(this.#console.activeView)
	}

	async close(): Promise<void> {
		this.#detach?.()
		this.#detach = undefined
		this.#navigator.detach()
	}

	async updateConfig(config: Record<string, unknown>): Promise<void> {
		const { writeColors } = this.#config
		this.#config = parseSurfaceConfig(config)
		// Companion draws nothing again for a changed setting
		if (this.#config.writeColors !== writeColors) this.#writeKnown()
	}

	async ready(): Promise<void> {
		// Nothing to prepare: Companion draws every control next
	}

	async setBrightness(_percent: number): Promise<void> {
		// Not supported: the WING's brightness is a console-wide setting (`/$ctl/cfg/lights`)
	}

	async blank(): Promise<void> {
		this.#console.controls.blank(this.#console.activeView)
	}

	async draw(signal: AbortSignal, props: SurfaceDrawProps): Promise<void> {
		if (signal.aborted) return
		// Only `true`: `led: false` would override the colour's own LED
		const display: PartDisplay = { text: props.text, color: props.color, ...(props.pressed && { led: true }) }
		let page = this.#drawn.get(props.pageNumber)
		if (!page) this.#drawn.set(props.pageNumber, (page = new Map()))
		page.set(props.controlId, display)

		this.#navigator.onDraw(props.pageNumber)
		if (this.#navigator.isCurrent(props.pageNumber)) this.#write(props.controlId, display)
		this.#followWingPages()
		this.#writePageButtons()
	}

	async showStatus(_signal: AbortSignal, _cards: CardGenerator, statusMessage: string): Promise<void> {
		this.#logger.debug(`Status: ${statusMessage}`)
	}

	#port(): NavigatorPort {
		return {
			changePage: (forward) => this.#context.changePage(forward),
			isLocked: () => this.#context.isLocked,
			selectView: (view) => this.#console.selectView(view),
			onStuck: () => {
				this.#console.controls.showPageLockWarning(this.#console.activeView)
				this.#logger.warn(
					'The surface could not change page. In Companion, open the surface settings and tick "Follows the layer selected on the WING".',
				)
				this.#writeKnown()
			},
			onScanned: () => this.#claimUnshown(),
			onMoved: () => {
				this.#followWingPages()
				this.#writePageButtons()
			},
			onFollowed: () => {
				this.#writeKnown()
				this.#followWingPages()
			},
		}
	}

	#onViewChanged(index: number | null): void {
		this.#navigator.onViewChanged(index)
		this.#writeKnown()
		this.#followWingPages()
	}

	/**
	 * The draws of the page a view goes to are written first, so the console takes over by them, not an older page's.
	 * A view with no page in the current set is given back as a view on its WING page is.
	 */
	#followWingPages(): void {
		this.#followMenu()
		const views = this.#console.views.flatMap((_, index) => (this.#navigator.isGivenBack(index) ? [index] : []))
		if (views.join() === this.#wingPages) return
		this.#wingPages = views.join()
		this.#writeKnown()
		this.#console.controls.setEngineerViews(views)
	}

	/** Its spare buttons are given back as on the WING page, by `followWingPages`. */
	#followMenu(): void {
		const menu = this.#console.views.flatMap((view, index) =>
			this.#navigator
				.drawnByPlugin(index)
				.filter((own) => own.kind === 'menu')
				.flatMap(({ bankIndex, column, part, display }): PluginControl[] => {
					const bank = view.banks[bankIndex]
					return bank ? [{ bank, column, part, kind: 'menu', display }] : []
				}),
		)
		const shown = JSON.stringify(menu.map(({ bank, column, part, display }) => [bank.path, column, part, display]))
		if (shown === this.#menuShown) return
		this.#menuShown = shown
		this.#console.controls.drawnByPlugin([...this.#pageButtons(), ...menu])
	}

	/** In every view, shown or not; their displays come with `writePageButtons`. */
	#pageButtons(): PluginControl[] {
		return this.#console.views.flatMap((view) =>
			this.#grid.pageButtons.flatMap(({ bankIndex, column }): PluginControl[] => {
				const bank = view.banks[bankIndex]
				return bank ? [{ bank, column, part: 'bu', kind: 'page' }] : []
			}),
		)
	}

	/**
	 * Write what is already known for the shown view's page; Companion redraws it too once the page changes (or, if
	 * the surface cannot change page, what is on the page it is stuck on).
	 */
	#writeKnown(): void {
		const index = this.#console.activeView
		if (this.#navigator.targetPage === undefined || index === null) return
		this.#console.controls.awaitDraws(index)
		const known = this.#drawn.get(this.#navigator.pageToShow)
		for (const [controlId, display] of known ?? []) this.#write(controlId, display)
		this.#writePageButtons()
	}

	/** They are the plugin's own, so they are written whatever the surface's name and colour settings say. */
	#writePageButtons(index = this.#console.activeView): void {
		const view = index === null ? undefined : this.#console.views[index]
		if (index === null || !view) return
		for (const { bankIndex, column, kind, display } of this.#navigator.drawnByPlugin(index)) {
			const bank = view.banks[bankIndex]
			if (kind !== 'page' || !bank) continue
			this.#console.controls.draw({ bank, column, part: 'bu' }, display, { names: true, colors: true })
		}
	}

	/**
	 * After the start scan: claim the used controls of the views that are not shown, from their pages' draws,
	 * without writing labels or colours for the first time. Switching to them then needs no claim.
	 */
	#claimUnshown(): void {
		this.#console.views.forEach((view, index) => {
			if (index === this.#console.activeView) return
			const page = this.#navigator.firstPageOf(index)
			if (page === undefined) return
			for (const [controlId, display] of this.#drawn.get(page) ?? []) {
				const control = this.#controlOf(view, controlId)
				if (control) this.#console.controls.drawUnshown(control, display)
			}
		})
	}

	#write(controlId: string, display: PartDisplay): void {
		const index = this.#console.activeView
		if (this.#navigator.isOnMenu(index)) return
		const control = this.#controlOf(index === null ? undefined : this.#console.views[index], controlId)
		if (control) this.#console.controls.draw(control, display, { names: true, colors: this.#config.writeColors })
	}

	#controlOf(view: View | undefined, controlId: string): Control | undefined {
		const control = this.#grid.resolve(controlId)
		const bank = control && view?.banks[control.bankIndex]
		if (!control || !bank || !bank.parts.includes(control.part)) return undefined
		return { bank, column: control.column, part: control.part }
	}

	#onInput(input: ControlInput, to: Exclude<Route, 'nowhere'>): void {
		const key = `${input.ref.bankId}/${input.ref.column}/${input.ref.part}`
		if (input.type === 'up') {
			// The view may have changed since the press, so the bank is looked up in every view
			const heldIn = this.#console.views.findIndex((v) => v.banks.some((b) => b.id === input.ref.bankId))
			const bankIndex = this.#console.views[heldIn]?.banks.findIndex((b) => b.id === input.ref.bankId) ?? -1
			const control = { bankIndex, column: input.ref.column, part: input.ref.part }
			const isOwn =
				bankIndex >= 0 &&
				(to === 'navigator' ? this.#navigator.press(heldIn, control, false) : this.#navigator.cancelPress(control))
			if (isOwn) {
				this.#followWingPages()
				this.#writePageButtons(heldIn)
			}
			const heldId = this.#held.get(key)
			this.#held.delete(key)
			if (heldId) this.#context.keyUpById(heldId)
			return
		}

		const index = this.#console.activeView
		const view = index === null ? undefined : this.#console.views[index]
		const bankIndex = view?.banks.findIndex((b) => b.id === input.ref.bankId) ?? -1
		if (bankIndex < 0) {
			this.#logger.debug(`Ignoring ${input.type} on ${input.ref.bankId}: not the layer the WING shows`)
			return
		}
		const control = { bankIndex, column: input.ref.column, part: input.ref.part }
		if (to === 'navigator' && input.type === 'down' && this.#navigator.press(index, control, true)) {
			this.#followWingPages()
			this.#writePageButtons()
			return
		}
		if (this.#navigator.isOnMenu(index)) return
		// Companion is on another layer's page, and would run that page's button
		if (this.#navigator.scanning) return
		const id = this.#grid.idFor(control)
		if (!id) return
		switch (input.type) {
			case 'down':
				this.#held.set(key, id)
				this.#context.keyDownById(id)
				break
			case 'rotate':
				this.#context.rotateById(id, input.delta)
				break
		}
	}
}
