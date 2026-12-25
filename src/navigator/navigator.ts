import type { ConnectionConfig, PageSet } from '../config.js'
import type { PageButton, ViewControl } from '../grid.js'
import type { PartDisplay } from '../wing/display.js'
import {
	defaultSetTimer,
	holdPage,
	MENU_PAGE,
	pageButtonDisplay,
	PageFollower,
	type PageMemory,
	type PageRange,
	type SetTimer,
	WING_PAGE,
} from './pages.js'
import { hasSetMenu, hasWingPage, pageRangeOf, setMenuOf, setNames, setOf } from './ranges.js'

const HOLD_MS = 600
/** A page button that goes to a page is white: the WING's light grey, `col` 18. */
const PAGE_BUTTON_COLOR = '#ffffff'
/**
 * A page button that goes nowhere (the previous one on the first page without a limit, or either in a range of one
 * page) is not lit.
 */
const PAGE_BUTTON_OFF = '#000000'

export interface Clock {
	now: () => number
	setTimer: SetTimer
}

const SYSTEM_CLOCK: Clock = { now: () => Date.now(), setTimer: defaultSetTimer }

export interface NavigatorPort {
	/** One step, as `SurfaceContext.changePage` */
	changePage(forward: boolean): void
	isLocked(): boolean
	selectView(view: number): void
	/** Once, when a step did not land: page changes are not allowed for the surface */
	onStuck(): void
	onScanned(): void
	/** A hold moved the page, with no press or draw to say so */
	onMoved(): void
	onFollowed(): void
}

/** A control the plugin draws itself, not Companion: a page button or a set menu button. */
export interface OwnControl extends ViewControl {
	kind: 'page' | 'menu'
	display: PartDisplay
}

const sameSets = (a: readonly PageSet[], b: readonly PageSet[]) =>
	a.length === b.length &&
	a.every((set, i) => set.name === b[i].name && set.first === b[i].first && set.last === b[i].last)

/**
 * Where one connection's surface is: the current set, each view's page, the set menu, home and the WING page. It
 * outlives the surface, so the surface Companion opens after a network drop goes on where the last one was.
 */
export class Navigator {
	readonly #clock: Clock
	#config: ConnectionConfig
	#pageButtons: readonly PageButton[] = []
	#set = 0
	#view: number | null = null
	#memory: PageMemory | undefined
	#pages: PageFollower | undefined
	#port: NavigatorPort | undefined
	readonly #held = new Map<string, { view: number; cancelHold: () => void }>()
	readonly #menuHeld = new Set<string>()
	#choice: { key: string; set: number } | undefined

	constructor(config: ConnectionConfig, clock: Clock = SYSTEM_CLOCK) {
		this.#config = config
		this.#clock = clock
	}

	setConfig(config: ConnectionConfig): void {
		const setsChanged = !sameSets(config.sets, this.#config.sets)
		this.#config = config
		if (setsChanged) {
			this.#choice = undefined
			this.#set = 0
			this.#memory = undefined
		}
		this.#pages?.realign()
	}

	/**
	 * A new surface. The first one visits every layer's page once (WING and Rack) or starts the Compact on the set
	 * menu; a later one goes on where the last one was, unless the sets changed in between. `viewCount` and
	 * `pageButtons` are the surface's: the console's views, and its grid's page buttons.
	 */
	attach(port: NavigatorPort, viewCount: number, pageButtons: readonly PageButton[]): void {
		this.detach()
		const memory = this.#memory
		this.#port = port
		this.#pageButtons = pageButtons
		const pages = new PageFollower({
			rangeOf: (view) => this.#rangeOf(view),
			// WING and Rack take a control over only once its page is drawn, so draw every layer's page at start.
			// The Compact takes everything over at connect, or (only used buttons) a mode once it is shown.
			scanPages: () =>
				this.#config.model === 'compact' || memory
					? []
					: Array.from({ length: viewCount }, (_, view) => view).flatMap((view) =>
							this.isOnMenu(view) ? [] : (this.#rangeOf(view)?.first ?? []),
						),
			enter: (page) => this.#enterSet(page),
			changePage: (forward) => port.changePage(forward),
			isLocked: () => port.isLocked(),
			onStuck: () => port.onStuck(),
			onScanned: () => port.onScanned(),
			onFollowed: () => port.onFollowed(),
			now: this.#clock.now,
			setTimer: this.#clock.setTimer,
		})
		this.#pages = pages
		if (memory) pages.remember(memory)
		else this.#startCompactOnMenu(pages)
	}

	detach(): void {
		this.#choice = undefined
		this.#menuHeld.clear()
		if (!this.#pages) return
		// Without a memory, the next surface does the start scan that this one did not finish
		if (this.#config.model === 'compact' || this.#pages.started || this.#memory) this.#memory = this.#pages.memory
		this.#pages.close()
		this.#pages = undefined
		this.#port = undefined
		for (const { cancelHold } of this.#held.values()) cancelHold()
		this.#held.clear()
	}

	onDraw(page: number | undefined): void {
		this.#pages?.onDraw(page)
	}

	onViewChanged(view: number | null): void {
		this.#view = view
		this.#choice = undefined
		this.#pages?.onViewChanged(view)
	}

	/** Redo the steps to the shown view's page. A start scan goes on, or starts over if its pages changed. */
	realign(): void {
		this.#pages?.realign()
	}

	/**
	 * A press or release of a control of `view` (null: no chosen view is shown). True: it is the navigator's own (a
	 * page button, or any control of the set menu), and never reaches Companion.
	 */
	press(view: number | null, control: ViewControl, down: boolean): boolean {
		const button = this.#pageButtonAt(control)
		const key = `${control.bankIndex}/${control.column}`
		if (!down) {
			const choice = this.#choice
			const ended = this.cancelPress(control)
			if (this.#menuHeld.size > 0) this.#choice = choice
			else if (choice && view !== null && this.#pages && this.isOnMenu(view)) {
				this.#set = choice.set
				this.#pages.goTo(WING_PAGE, view)
			}
			return ended
		}
		if (view === null || !this.#pages) return false
		if (button) {
			this.#stepFrom(this.#pages, view, key, button.forward)
			return true
		}
		if (!this.isOnMenu(view)) return false
		this.#enterFromMenu(this.#pages, view, key, control)
		return true
	}

	/** The press ended without a release seen on the WING, so it chooses no set. Returns as `press`. */
	cancelPress(control: ViewControl): boolean {
		const key = `${control.bankIndex}/${control.column}`
		const held = this.#held.get(key)
		held?.cancelHold()
		this.#held.delete(key)
		const wasOnMenu = this.#menuHeld.delete(key)
		if (wasOnMenu && this.#choice && !this.#menuHeld.has(this.#choice.key)) this.#choice = undefined
		return this.#pageButtonAt(control) !== undefined || held !== undefined || wasOnMenu
	}

	/** The page buttons of `view` and, while it is on the set menu, the menu's buttons. */
	drawnByPlugin(view: number): OwnControl[] {
		const own: OwnControl[] = []
		if (this.isOnMenu(view) && hasSetMenu(this.#config)) {
			for (const { set: _set, ...button } of setMenuOf(this.#config).buttons(setNames(this.#config), this.#set)) {
				own.push({ ...button, kind: 'menu' })
			}
		}
		const page = this.#pages?.pageOf(view)
		const range = this.#rangeOf(view)
		if (page === undefined || !range) return own
		for (const button of this.#pageButtons) {
			const { text, goes } = pageButtonDisplay(button.forward, page, range)
			// Lit while held even if the step left it going nowhere: only a press that went somewhere is held
			const led = this.#held.has(`${button.bankIndex}/${button.column}`)
			const display = { text, color: goes ? PAGE_BUTTON_COLOR : PAGE_BUTTON_OFF, led }
			own.push({ bankIndex: button.bankIndex, column: button.column, part: 'bu', kind: 'page', display })
		}
		return own
	}

	isOnMenu(view: number | null): boolean {
		return view !== null && this.#pages?.pageOf(view) === MENU_PAGE
	}

	/** On its WING page, on the set menu, or with no page in the current set: its controls are the engineer's. */
	isGivenBack(view: number): boolean {
		return this.#pages?.isOnWingPage(view) === true || this.isOnMenu(view) || !this.#rangeOf(view)
	}

	/** The Companion page the start scan draws for `view` */
	firstPageOf(view: number): number | undefined {
		return this.isOnMenu(view) ? undefined : this.#rangeOf(view)?.first
	}

	isCurrent(page: number | undefined): boolean {
		return this.#pages?.isCurrent(page) ?? false
	}

	get targetPage(): number | undefined {
		return this.#pages?.targetPage
	}

	get pageToShow(): number | undefined {
		return this.#pages?.pageToShow
	}

	get scanning(): boolean {
		return this.#pages?.scanning ?? false
	}

	get stuck(): boolean {
		return this.#pages?.stuck ?? false
	}

	#rangeOf(view: number): PageRange | undefined {
		return pageRangeOf(this.#config, view, this.#set)
	}

	#pageButtonAt(control: ViewControl): PageButton | undefined {
		if (control.part !== 'bu') return undefined
		return this.#pageButtons.find((b) => b.bankIndex === control.bankIndex && b.column === control.column)
	}

	#startCompactOnMenu(pages: PageFollower): void {
		if (this.#config.model !== 'compact') return
		const home = this.#rangeOf(0)?.home
		if (home === undefined || hasWingPage(this.#config)) return
		pages.goTo(home, 0)
	}

	#stepFrom(pages: PageFollower, view: number, key: string, forward: boolean): void {
		const page = pages.shownPage
		const range = this.#rangeOf(view)
		if (page !== undefined && range && pageButtonDisplay(forward, page, range).goes) {
			this.#held.get(key)?.cancelHold()
			const cancelHold = this.#clock.setTimer(() => this.#onHold(view, page, forward), HOLD_MS)
			this.#held.set(key, { view, cancelHold })
		}
		pages.step(forward)
	}

	/** The hold replaces the step the press made, so it counts from `startPage`, read with the settings of now. */
	#onHold(view: number, startPage: number, forward: boolean): void {
		if (this.#view !== view || !this.#pages) return
		const range = this.#rangeOf(view)
		const to = range && holdPage(startPage, forward, range)
		if (to === null || to === undefined) return
		this.#choice = undefined
		this.#pages.goTo(to, view, startPage)
		this.#port?.onMoved()
	}

	#enterFromMenu(pages: PageFollower, view: number, key: string, control: ViewControl): void {
		const config = this.#config
		if (hasWingPage(config)) this.#menuHeld.add(key)
		const set = hasSetMenu(config) ? setMenuOf(config).setAt(control, config.sets.length) : undefined
		if (set === undefined) return
		if (hasWingPage(config)) {
			// The WING page gives this button back: under the finger, the WING could run the engineer's function
			this.#choice = { key, set }
			return
		}
		this.#set = set
		if (config.model === 'compact') pages.goTo(config.sets[set].first, view)
		else this.#port?.selectView(0)
	}

	/**
	 * WING and Rack: a page in a set makes it the current set, and selects the layer that shows the page.
	 * Compact: a page in a set makes it the current set while User mode is shown.
	 */
	#enterSet(page: number): boolean {
		const config = this.#config
		const set = setOf(config, page)
		if (set === undefined) return false
		if (config.model === 'compact') {
			if (this.#view === null) return false
			this.#set = set
			return true
		}
		this.#set = set
		const view = page - config.sets[set].first
		if (view >= config.views.length) return false
		this.#port?.selectView(view)
		return true
	}
}
