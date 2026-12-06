/** After stepping, trust our own target over draw reports for this long, while Companion catches up. */
const SETTLE_MS = 1500
/** If the surface is stuck off its page, try again at most this often (page changes may be allowed later). */
const RETRY_MS = 5000

/** The Companion pages a view may show. A one-page range locks the view to that page. */
export interface PageRange {
	first: number
	/** null: no limit */
	last: number | null
}

export interface PageFollowerOptions {
	/** The range of the n-th view. Read on every use, so a settings change applies at once */
	rangeOf: (view: number) => PageRange
	/** One step, as `SurfaceContext.changePage` */
	changePage: (forward: boolean) => void
	/** Called once if a step did not land, which means page changes are not allowed for the surface */
	onStuck: () => void
	now?: () => number
}

function inRange(page: number, range: PageRange): boolean {
	return page >= range.first && (range.last === null || page <= Math.max(range.first, range.last))
}

/** Past the last page is the first; before the first is the last (or the first, without a limit). */
function wrap(page: number, range: PageRange): number {
	if (inRange(page, range)) return page
	if (page < range.first) return range.last === null ? range.first : Math.max(range.first, range.last)
	return range.first
}

/**
 * Keeps the surface on a page of the view the WING shows. Each view has a range of pages (see `PageRange`):
 * a WING or Rack layer has one page, a Compact mode may have several. Switching view goes to the view's last
 * used page (its first page after a start); a page change made in Companion sticks while it is inside the range
 * and wraps at its limits.
 *
 * The surface API can only step pages (`changePage`), and the host ignores that unless the user allowed page
 * changes for the surface. The current page is learned from `pageNumber` in draw calls.
 */
export class PageFollower {
	readonly #options: PageFollowerOptions
	readonly #now: () => number
	#reportedPage: number | undefined
	#view: number | null = null
	/** The last used page of each view */
	readonly #lastUsed = new Map<number, number>()
	#target: number | undefined
	#steppedAt = -Infinity
	#warned = false

	constructor(options: PageFollowerOptions) {
		this.#options = options
		this.#now = options.now ?? Date.now
	}

	/** The page the active view belongs on, or undefined if the console shows a view that is not used. */
	get targetPage(): number | undefined {
		if (this.#view === null) return undefined
		const range = this.#options.rangeOf(this.#view)
		const used = this.#lastUsed.get(this.#view)
		return used !== undefined && inRange(used, range) ? used : range.first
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
		if (first || this.#settling() || this.#view === null || page === this.targetPage) {
			if (first) this.#align()
			return
		}

		// Companion changed the page: keep it inside the view's range
		const range = this.#options.rangeOf(this.#view)
		if (!this.#warned) this.#lastUsed.set(this.#view, wrap(page, range))
		if (inRange(page, range)) return
		if (!this.#warned || this.#now() - this.#steppedAt > RETRY_MS) this.#align()
	}

	/** Go to the next or previous page of the active view's range, wrapping at its limits. */
	step(forward: boolean): void {
		const target = this.targetPage
		if (this.#view === null || target === undefined) return
		this.#lastUsed.set(this.#view, wrap(target + (forward ? 1 : -1), this.#options.rangeOf(this.#view)))
		this.#align()
	}

	/** Call when the page ranges change. */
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
		if (this.#view !== null) this.#lastUsed.set(this.#view, target)
		// While a step is settling, the draws report intermediate pages: count from where we sent it
		const from = this.#settling() ? this.#target : this.#reportedPage
		if (from === undefined || from === target) return

		const steps = target - from
		for (let i = 0; i < Math.abs(steps); i++) this.#options.changePage(steps > 0)
		this.#target = target
		this.#steppedAt = this.#now()
	}
}
