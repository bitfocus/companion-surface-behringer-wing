/** After stepping, trust our own target over draw reports for this long, while Companion catches up. */
const SETTLE_MS = 1500
/** If the surface is not on its page, try again at most this often (page changes may be allowed later). */
const RETRY_MS = 5000

export interface PageFollowerOptions {
	/** Read on every use, so a settings change applies at once */
	startPage: () => number
	/** One step, as `SurfaceContext.changePage` */
	changePage: (forward: boolean) => void
	/** Called once if a step did not land, which means page changes are not allowed for the surface */
	onStuck: () => void
	now?: () => number
}

/**
 * Keeps the surface on the page of the view the WING shows: view n goes on page (startPage + n).
 *
 * The surface API can only step pages (`changePage`), and the host ignores that unless the user allowed page
 * changes for the surface. The current page is learned from `pageNumber` in draw calls.
 */
export class PageFollower {
	readonly #options: PageFollowerOptions
	readonly #now: () => number
	#reportedPage: number | undefined
	#view: number | null = null
	#target: number | undefined
	#steppedAt = -Infinity
	#warned = false

	constructor(options: PageFollowerOptions) {
		this.#options = options
		this.#now = options.now ?? Date.now
	}

	/** The page the active view belongs on, or undefined if the console shows a view that is not used. */
	get targetPage(): number | undefined {
		return this.#view === null ? undefined : this.#options.startPage() + this.#view
	}

	/**
	 * Whether a draw for `page` should be written to the console. That is the page the surface is on, because
	 * that is what a press triggers, except while a page step is still settling (the intermediate pages flash by).
	 * Call after `onDraw`.
	 */
	isCurrent(page: number | undefined): boolean {
		const target = this.targetPage
		if (target === undefined) return false
		if (page === undefined || page === target) return true
		return !this.#settling() && page === this.#reportedPage
	}

	/** The page whose labels belong on the console now: the target if the surface can get there, else where it is. */
	get pageToShow(): number | undefined {
		return this.#warned ? this.#reportedPage : this.targetPage
	}

	/** Call for every draw. The first one tells us where the surface is, so it can move to the right page. */
	onDraw(page: number | undefined): void {
		if (page === undefined) return
		const first = this.#reportedPage === undefined
		this.#reportedPage = page

		if (this.#target !== undefined && this.#now() - this.#steppedAt > SETTLE_MS) {
			if (page !== this.#target && !this.#warned) {
				this.#warned = true
				this.#options.onStuck()
			}
			this.#target = undefined
		}
		if (page === this.targetPage) this.#warned = false
		const offTarget = this.targetPage !== undefined && page !== this.targetPage && !this.#settling()
		if (first || (offTarget && this.#now() - this.#steppedAt > RETRY_MS)) this.#align()
	}

	/** Call when the start page changes. */
	realign(): void {
		this.#align()
	}

	onViewChanged(view: number | null): void {
		this.#view = view
		this.#align()
	}

	#settling(): boolean {
		return this.#target !== undefined && this.#now() - this.#steppedAt <= SETTLE_MS
	}

	#align(): void {
		const target = this.targetPage
		if (target === undefined) return
		// While a step is settling, the draws report intermediate pages: count from where we sent it
		const from = this.#settling() ? this.#target : this.#reportedPage
		if (from === undefined || from === target) return

		const steps = target - from
		for (let i = 0; i < Math.abs(steps); i++) this.#options.changePage(steps > 0)
		this.#target = target
		this.#steppedAt = this.#now()
	}
}
