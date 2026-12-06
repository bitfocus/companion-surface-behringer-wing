import {
	createModuleLogger,
	type CardGenerator,
	type ModuleLogger,
	type SurfaceContext,
	type SurfaceDrawProps,
	type SurfaceInstance,
} from '@companion-surface/base'
import type { WingConsole } from './console.js'
import { pageButtonDisplay, type PartDisplay } from './wing/display.js'
import type { View } from './wing/banks.js'
import type { ControlInput } from './events/decoder.js'
import type { PageButton, SurfaceGrid, ViewControl } from './grid.js'
import { compactSetMenu, type SetMenu } from './set-menu.js'
import {
	defaultSetTimer,
	holdPage,
	MENU_PAGE,
	PageFollower,
	type PageMemory,
	type PageRange,
	type SetTimer,
} from './page-follower.js'
import {
	setOf,
	COMPACT_USER,
	DEFAULT_SURFACE_CONFIG,
	hasWingPage,
	homeViewOf,
	pageRangeOf,
	parseSurfaceConfig,
	setNames,
	type SurfaceConfig,
} from './config.js'

/** A page button that goes to a page is white: the WING's light grey, `col` 18. */
const PAGE_BUTTON_COLOR = '#ffffff'
/**
 * A page button that goes nowhere (the previous one on the first page without a limit, or either in a range of one
 * page) is not lit.
 */
const PAGE_BUTTON_OFF = '#000000'
const HOLD_MS = 600

const pageButtonKey = (bankId: string, column: number) => `${bankId}/${column}`

interface SurfaceMemory {
	set: number
	sets: string
	pages: PageMemory
}

/** Where the last surface of each console was, for the one Companion opens after a network drop */
const memories = new WeakMap<WingConsole, SurfaceMemory>()

/**
 * One WING as a Companion surface. The grid shows whatever the console shows (a user layer, or the Compact's
 * 16 buttons in one mode), and the surface follows the console onto that view's Companion pages (see PageFollower).
 */
export class WingSurface implements SurfaceInstance {
	readonly surfaceId: string
	readonly productName: string
	readonly #logger: ModuleLogger
	readonly #console: WingConsole
	readonly #grid: SurfaceGrid
	readonly #context: SurfaceContext
	readonly #pages: PageFollower
	/** The last draw of each control on each page, so a view's labels can be written as soon as it is shown */
	readonly #drawn = new Map<number | undefined, Map<string, PartDisplay>>()
	/** Held buttons, by console control, so a release goes to the button that was pressed even if the layer changed */
	readonly #held = new Map<string, string>()
	readonly #heldPageButtons = new Map<string, { view: number; cancelHold: () => void }>()
	readonly #setTimer: SetTimer
	#config: SurfaceConfig = DEFAULT_SURFACE_CONFIG
	#setIndex = 0
	#sets: string
	#wingPages: string | undefined
	#menuShown: string | undefined
	#resumed = false
	#detach: (() => void) | undefined

	constructor(
		surfaceId: string,
		productName: string,
		wing: WingConsole,
		grid: SurfaceGrid,
		context: SurfaceContext,
		setTimer: SetTimer = defaultSetTimer,
	) {
		this.surfaceId = surfaceId
		this.productName = productName
		this.#console = wing
		this.#grid = grid
		this.#context = context
		this.#logger = createModuleLogger(`Surface/${surfaceId}`)
		this.#setTimer = setTimer
		this.#sets = JSON.stringify(wing.config.sets)
		this.#pages = new PageFollower({
			rangeOf: (view) => this.#rangeOf(view),
			// WING and Rack take a control over only once its page is drawn, so draw every layer's page at start.
			// The Compact takes everything over at connect, or (only used buttons) a mode once it is shown.
			scanPages: () =>
				wing.config.model === 'compact' || this.#resumed
					? []
					: wing.views.flatMap((_, view) => this.#rangeOf(view)?.first ?? []),
			enter: (page) => this.#enterSet(page),
			changePage: (forward) => this.#context.changePage(forward),
			onStuck: () => {
				this.#console.showPageLockWarning()
				this.#logger.warn(
					'The surface could not change page. In Companion, open the surface settings and tick "Follows the layer selected on the WING".',
				)
				this.#writeKnown()
			},
			onScanned: () => this.#takeOverUnshown(),
		})
	}

	async init(): Promise<void> {
		const detachInput = this.#console.attach({ onInput: (input) => this.#onInput(input) })
		const onLost = () => this.#context.disconnect(new Error('The WING stopped responding'))
		const onView = (index: number | null) => this.#onViewChanged(index)
		const onConfig = () => {
			const sets = JSON.stringify(this.#console.config.sets)
			if (sets !== this.#sets) this.#setIndex = 0
			this.#sets = sets
			// onStuck does not fire again while the surface stays stuck
			if (this.#pages.stuck) this.#console.showPageLockWarning()
			this.#pages.realign()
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
		this.#console.setPageButtons(
			this.#console.views.flatMap((view) =>
				this.#grid.pageButtons.flatMap(({ bankIndex, column }) => {
					const bank = view.banks[bankIndex]
					return bank ? [{ bank, column }] : []
				}),
			),
		)
		// Not after a network drop: the show goes on where it was
		if (this.#console.reconnected) this.#resume()
		else this.#startAtHome()
		this.#onViewChanged(this.#console.activeView)
		if (!this.#console.reconnected) this.#console.showSetupWarning()
	}

	async close(): Promise<void> {
		memories.set(this.#console, { set: this.#setIndex, sets: this.#sets, pages: this.#pages.memory })
		this.#detach?.()
		this.#detach = undefined
		for (const { cancelHold } of this.#heldPageButtons.values()) cancelHold()
		this.#heldPageButtons.clear()
		this.#pages.close()
	}

	async updateConfig(config: Record<string, unknown>): Promise<void> {
		this.#config = parseSurfaceConfig(config)
	}

	async ready(): Promise<void> {
		// Nothing to prepare: Companion draws every control next
	}

	async setBrightness(_percent: number): Promise<void> {
		// Not supported: the WING's brightness is a console-wide setting (`/$ctl/cfg/lights`)
	}

	async blank(): Promise<void> {
		this.#console.blank()
	}

	async draw(signal: AbortSignal, props: SurfaceDrawProps): Promise<void> {
		if (signal.aborted) return
		const display = { text: props.text, color: props.color }
		let page = this.#drawn.get(props.pageNumber)
		if (!page) this.#drawn.set(props.pageNumber, (page = new Map()))
		page.set(props.controlId, display)

		this.#pages.onDraw(props.pageNumber)
		if (this.#pages.isCurrent(props.pageNumber)) this.#write(props.controlId, display)
		this.#followWingPages()
		this.#writePageButtons()
	}

	async showStatus(_signal: AbortSignal, _cards: CardGenerator, statusMessage: string): Promise<void> {
		this.#logger.debug(`Status: ${statusMessage}`)
	}

	#onViewChanged(index: number | null): void {
		this.#pages.onViewChanged(index)
		this.#writeKnown()
		this.#followWingPages()
	}

	#rangeOf(view: number): PageRange | undefined {
		return pageRangeOf(this.#console.config, view, this.#setIndex)
	}

	/** The views' pages are taken over already, so there is nothing to scan */
	#resume(): void {
		const memory = memories.get(this.#console)
		if (!memory || memory.sets !== this.#sets) return
		this.#resumed = true
		this.#setIndex = memory.set
		this.#pages.remember(memory.pages)
	}

	/** The Compact has no layer to select: its User mode starts on the home page instead. */
	#startAtHome(): void {
		const config = this.#console.config
		if (config.model !== 'compact') {
			this.#goHome()
			return
		}
		const user = config.views.indexOf(COMPACT_USER)
		const home = this.#rangeOf(user)?.home
		if (home === undefined || (home === MENU_PAGE && hasWingPage(config))) return
		this.#pages.goTo(home, user)
	}

	/** WING and Rack: selects the Home layer, if there is one and the home page is set. */
	#goHome(): boolean {
		const config = this.#console.config
		const home = homeViewOf(config)
		if (home === undefined || config.homePage === null) return false
		this.#console.selectView(home)
		return true
	}

	/**
	 * WING and Rack: the home page selects the Home layer; a page in a set makes it the current set, and selects the
	 * layer that shows the page. Compact: a page in a set makes it the current set while User mode is shown.
	 */
	#enterSet(page: number): boolean {
		const config = this.#console.config
		const set = setOf(config, page)
		if (config.model === 'compact') {
			const shown = this.#console.activeView
			if (set === undefined || shown === null || config.views[shown] !== COMPACT_USER) return false
			this.#setIndex = set
			return true
		}
		if (page === config.homePage && this.#goHome()) return true
		if (set === undefined) return false
		this.#setIndex = set
		const view = page - config.sets[set].first
		if (view >= config.views.length) return false
		this.#console.selectView(view)
		return true
	}

	/**
	 * The draws of the page a view goes to are written first, so the console takes over by them, not an older page's.
	 * A view with no page in the current set is given back as a view on its WING page is.
	 */
	#followWingPages(): void {
		this.#followMenu()
		const views = this.#console.views.flatMap((_, index) =>
			this.#pages.isOnWingPage(index) || this.#isOnMenu(index) || !this.#rangeOf(index) ? [index] : [],
		)
		if (views.join() === this.#wingPages) return
		this.#wingPages = views.join()
		this.#writeKnown()
		this.#console.setWingPages(views)
	}

	#isOnMenu(view: number | null): boolean {
		return view !== null && this.#pages.pageOf(view) === MENU_PAGE
	}

	#menuOf(): SetMenu | undefined {
		const config = this.#console.config
		return config.model === 'compact' ? compactSetMenu(config.compactPageButtons) : undefined
	}

	/** Its spare buttons are given back as on the WING page, by `followWingPages`. */
	#followMenu(): void {
		const menu = this.#menuOf()
		const names = setNames(this.#console.config)
		const buttons = this.#console.views.flatMap((view, index) => {
			if (!menu || !this.#isOnMenu(index)) return []
			return menu.buttons(names, this.#setIndex).flatMap(({ bankIndex, column, part, display }) => {
				const bank = view.banks[bankIndex]
				return bank ? [{ bank, column, part, display }] : []
			})
		})
		const shown = JSON.stringify(buttons.map(({ bank, column, part, display }) => [bank.path, column, part, display]))
		if (shown === this.#menuShown) return
		this.#menuShown = shown
		this.#console.showMenu(buttons)
	}

	/**
	 * Write what is already known for the shown view's page; Companion redraws it too once the page changes (or, if
	 * the surface cannot change page, what is on the page it is stuck on).
	 */
	#writeKnown(): void {
		const index = this.#console.activeView
		if (this.#pages.targetPage === undefined || index === null) return
		this.#console.awaitDraws(index)
		const known = this.#drawn.get(this.#pages.pageToShow)
		for (const [controlId, display] of known ?? []) this.#write(controlId, display)
		this.#writePageButtons()
	}

	/**
	 * Write the page buttons' labels for the shown view and its page. They are the plugin's own, so they are
	 * written whatever the surface's name and colour settings say. A view without the bank (Main/Matrix with
	 * the bottom buttons) has none.
	 */
	#writePageButtons(index = this.#console.activeView): void {
		const view = index === null ? undefined : this.#console.views[index]
		if (index === null || !view) return
		const page = this.#pages.pageOf(index)
		const range = this.#rangeOf(index)
		if (page === undefined || !range) return
		for (const button of this.#grid.pageButtons) {
			const bank = view.banks[button.bankIndex]
			if (!bank) continue
			const { text, goes } = pageButtonDisplay(button.forward, page, range)
			// Lit while held even if the step left it going nowhere: only a press that went somewhere is held
			const led = this.#heldPageButtons.has(pageButtonKey(bank.id, button.column))
			const display = { text, color: goes ? PAGE_BUTTON_COLOR : PAGE_BUTTON_OFF, led }
			this.#console.draw(bank, button.column, 'bu', display, { names: true, colors: true })
		}
	}

	/** The hold replaces the step the press made, so it counts from `startPage`, read with the settings of now. */
	#onHold(view: number, startPage: number, forward: boolean): void {
		if (this.#console.activeView !== view) return
		const range = this.#rangeOf(view)
		const to = range && holdPage(startPage, forward, range)
		if (to === null || to === undefined) return
		this.#pages.goTo(to, view, startPage)
		this.#followWingPages()
		this.#writePageButtons()
	}

	/** A press on the menu never reaches Companion. */
	#enterFromMenu(view: number, control: ViewControl): void {
		const sets = this.#console.config.sets
		const set = this.#menuOf()?.setAt(control, sets.length)
		if (set === undefined) return
		this.#setIndex = set
		this.#pages.goTo(sets[set].first, view)
		this.#followWingPages()
		this.#writePageButtons()
	}

	#pageButtonAt(bankIndex: number, column: number): PageButton | undefined {
		return this.#grid.pageButtons.find((b) => b.bankIndex === bankIndex && b.column === column)
	}

	/**
	 * After the start scan: take over the used controls of the views that are not shown, from their pages' draws,
	 * without writing labels or colours. Switching to them then needs no takeover.
	 */
	#takeOverUnshown(): void {
		this.#console.views.forEach((view, index) => {
			if (index === this.#console.activeView) return
			const range = this.#rangeOf(index)
			if (!range) return
			for (const [controlId, display] of this.#drawn.get(range.first) ?? []) {
				this.#drawOn(view, controlId, display, { names: false, colors: false })
			}
		})
	}

	#write(controlId: string, display: PartDisplay): void {
		const index = this.#console.activeView
		if (this.#isOnMenu(index)) return
		const view = index === null ? undefined : this.#console.views[index]
		this.#drawOn(view, controlId, display, { names: true, colors: this.#config.writeColors })
	}

	#drawOn(
		view: View | undefined,
		controlId: string,
		display: PartDisplay,
		options: { names: boolean; colors: boolean },
	): void {
		const control = this.#grid.resolve(controlId)
		const bank = control && view?.banks[control.bankIndex]
		if (!control || !bank || !bank.parts.includes(control.part)) return
		this.#console.draw(bank, control.column, control.part, display, options)
	}

	#onInput(input: ControlInput): void {
		const key = `${input.ref.bankId}/${input.ref.column}/${input.ref.part}`
		const holdKey = pageButtonKey(input.ref.bankId, input.ref.column)
		if (input.type === 'up') {
			const held = this.#heldPageButtons.get(holdKey)
			if (held) {
				held.cancelHold()
				this.#heldPageButtons.delete(holdKey)
				this.#writePageButtons(held.view)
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
		const pageButton = input.ref.part === 'bu' ? this.#pageButtonAt(bankIndex, input.ref.column) : undefined
		if (pageButton) {
			// The plugin's own: a page step, not a Companion press
			if (input.type === 'down') {
				const page = this.#pages.shownPage
				const range = this.#rangeOf(index ?? 0)
				if (page !== undefined && range && pageButtonDisplay(pageButton.forward, page, range).goes) {
					this.#heldPageButtons.get(holdKey)?.cancelHold()
					const cancelHold = this.#setTimer(() => this.#onHold(index ?? 0, page, pageButton.forward), HOLD_MS)
					this.#heldPageButtons.set(holdKey, { view: index ?? 0, cancelHold })
				}
				this.#pages.step(pageButton.forward)
				this.#followWingPages()
				this.#writePageButtons()
			}
			return
		}
		if (this.#isOnMenu(index)) {
			const control = { bankIndex, column: input.ref.column, part: input.ref.part }
			if (input.type === 'down') this.#enterFromMenu(index ?? 0, control)
			return
		}
		const id = this.#grid.idFor({ bankIndex, column: input.ref.column, part: input.ref.part })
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
