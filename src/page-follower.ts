/** After stepping, trust our own target over draw reports for this long, while Companion catches up. */
const SETTLE_MS = 1500
/** If the surface is stuck off its page, try again at most this often (page changes may be allowed later). */
const RETRY_MS = 5000
/** While scanning, a page is drawn once no draw for it came for this long... */
const SCAN_QUIET_MS = 250
/** ...or this long after it first came, whichever is sooner. */
const SCAN_MAX_MS = 2000

/** The Companion pages a view may show. A one-page range locks the view to that page. */
export interface PageRange {
	first: number
	/** null: no limit */
	last: number | null
	/** false: stop at the first and last page instead of going round. Default true */
	wrap?: boolean
	wingPage?: boolean
	/** Default 'none' */
	hold?: PageHold
}

export type PageHold = 'ends' | 'none' | { jump: number }

/** Companion numbers its pages from 1, so 0 can never be one of them. */
export const WING_PAGE = 0

export interface PageFollowerOptions {
	/** The range of the n-th view. Read on every use, so a settings change applies at once */
	rangeOf: (view: number) => PageRange
	/** One step, as `SurfaceContext.changePage` */
	changePage: (forward: boolean) => void
	/** The pages to visit once at start, in order, so Companion draws each of them. Read once, at the first draw. */
	scanPages?: () => number[]
	/** Called once if a step did not land, which means page changes are not allowed for the surface */
	onStuck: () => void
	/** Called when the start scan has visited every page */
	onScanned?: () => void
	now?: () => number
	/** As `setTimeout`, returning a cancel function */
	setTimer?: (fn: () => void, ms: number) => () => void
}

/** The visit of every page at start. */
interface Scan {
	/** The pages to visit, in order */
	readonly pages: number[]
	/** Where the surface was before the scan, to return to if the console shows no chosen view */
	readonly origin: number
	/** The index into `pages` being visited */
	index: number
	/** The page the surface is on (the last one visited) */
	from: number
	/** When the page being visited was first drawn, if it was */
	landedAt: number | undefined
	cancelTimer: (() => void) | undefined
}

function defaultSetTimer(fn: () => void, ms: number): () => void {
	const timer = setTimeout(fn, ms)
	return () => clearTimeout(timer)
}

function inRange(page: number, range: PageRange): boolean {
	return page >= range.first && (range.last === null || page <= Math.max(range.first, range.last))
}

/**
 * Bring a page into the range. Past the last page is the first; before the first is the last (or the first, without
 * a limit). Without wrapping, a page outside stops at the nearest limit.
 */
function wrap(page: number, range: PageRange): number {
	if (inRange(page, range)) return page
	const last = range.last === null ? null : Math.max(range.first, range.last)
	if (page < range.first) return last === null || range.wrap === false ? range.first : last
	return range.wrap === false && last !== null ? last : range.first
}

/** The page one step from `page` within the range, wrapping at its limits unless it stops there (as a page button goes). */
export function stepPage(page: number, forward: boolean, range: PageRange): number {
	if (!range.wingPage) return wrap(page + (forward ? 1 : -1), range)
	const last = range.last === null ? null : Math.max(range.first, range.last)
	const wraps = range.wrap !== false && last !== null
	if (page === WING_PAGE) return forward ? range.first : wraps ? last : WING_PAGE
	if (!forward && page === range.first) return WING_PAGE
	if (forward && wraps && page >= last) return WING_PAGE
	return wrap(page + (forward ? 1 : -1), range)
}

/**
 * Where holding a page button goes from `page`, the page the press started on, or null if the hold does nothing.
 * Never wraps: back stops at the WING page (if there is one) or the first page, forward at the last page.
 */
export function holdPage(page: number, forward: boolean, range: PageRange): number | null {
	const hold = range.hold ?? 'none'
	if (hold === 'none') return null
	const last = range.last === null ? null : Math.max(range.first, range.last)
	const firstEdge = range.wingPage ? WING_PAGE : range.first
	if (hold === 'ends') return forward ? last : firstEdge
	// The WING page counts as the page before the first
	const from = page === WING_PAGE ? range.first - 1 : page
	const to = from + (forward ? hold.jump : -hold.jump)
	if (to < range.first) return firstEdge
	return last === null ? to : Math.min(to, last)
}

/**
 * Keeps the surface on a page of the view the WING shows. Each view has a range of pages (see `PageRange`):
 * a WING or Rack layer has one page, a Compact mode may have several. Switching view goes to the view's last
 * used page (its first page after a start); a page change made in Companion sticks while it is inside the range
 * and wraps at its limits (or stops at them, if the range does not wrap).
 *
 * The surface API can only step pages (`changePage`), and the host ignores that unless the user allowed page
 * changes for the surface. The current page is learned from `pageNumber` in draw calls.
 *
 * At start it can first visit some pages once (`scanPages`), so Companion draws every view's page
 * before it is shown. A page counts as visited when its draws stop coming.
 */
export class PageFollower {
	readonly #options: PageFollowerOptions
	readonly #now: () => number
	readonly #setTimer: (fn: () => void, ms: number) => () => void
	#scan: Scan | undefined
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
		this.#setTimer = options.setTimer ?? defaultSetTimer
	}

	/** Stop any timer. */
	close(): void {
		this.#scan?.cancelTimer?.()
		this.#scan = undefined
	}

	/**
	 * The Companion page the active view belongs on, or undefined if the console shows a view that is not used. On
	 * the WING page, Companion stays on the first page.
	 */
	get targetPage(): number | undefined {
		const shown = this.shownPage
		if (this.#view === null || shown === undefined) return undefined
		return shown === WING_PAGE ? this.#options.rangeOf(this.#view).first : shown
	}

	/** The page the active view is on: a Companion page or `WING_PAGE`. */
	get shownPage(): number | undefined {
		return this.#view === null ? undefined : this.#positionOf(this.#view)
	}

	isOnWingPage(view: number): boolean {
		return this.#positionOf(view) === WING_PAGE
	}

	#positionOf(view: number): number {
		const range = this.#options.rangeOf(view)
		const used = this.#lastUsed.get(view)
		if (used === undefined || used === WING_PAGE) return range.wingPage ? WING_PAGE : range.first
		return inRange(used, range) ? used : range.first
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
		if (this.#scan) return false
		return !this.#settling() && page === this.#reportedPage
	}

	/** The page whose labels belong on the console now: the target if the surface can get there, else where it is. */
	get pageToShow(): number | undefined {
		return this.#warned && !this.#scan ? this.#reportedPage : this.targetPage
	}

	/** Call for every draw. The first one tells us where the surface is, so it can move to the right page. */
	onDraw(page: number | undefined): void {
		if (page === undefined) return
		const first = this.#reportedPage === undefined
		this.#reportedPage = page
		if (this.#scan) {
			this.#onScanDraw(this.#scan, page)
			return
		}
		const pages = first ? (this.#options.scanPages?.() ?? []) : []
		if (pages.length > 0) {
			this.#scan = { pages, origin: page, index: 0, from: page, landedAt: undefined, cancelTimer: undefined }
			this.#scanStep(this.#scan)
			return
		}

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
		const shown = this.shownPage
		if (this.#view === null || shown === undefined) return
		this.#lastUsed.set(this.#view, stepPage(shown, forward, this.#options.rangeOf(this.#view)))
		this.#align()
	}

	/** Go to `page` of the active view's range: a Companion page or `WING_PAGE`. */
	goTo(page: number): void {
		if (this.#view === null) return
		this.#lastUsed.set(this.#view, page)
		this.#align()
	}

	/** Call when the page ranges change. A scan still going is given up. */
	realign(): void {
		if (this.#scan) this.#endScan(this.#scan)
		this.#align()
	}

	onViewChanged(view: number | null): void {
		this.#view = view
		// A scan ends on the page of the view shown then
		if (!this.#scan) this.#align()
	}

	#onScanDraw(scan: Scan, page: number): void {
		if (page !== scan.pages[scan.index]) return // a page passed on the way
		const now = this.#now()
		scan.landedAt ??= now
		scan.cancelTimer?.()
		const wait = Math.max(0, Math.min(SCAN_QUIET_MS, scan.landedAt + SCAN_MAX_MS - now))
		scan.cancelTimer = this.#setTimer(() => {
			scan.from = scan.pages[scan.index]
			scan.index++
			scan.landedAt = undefined
			this.#scanStep(scan)
		}, wait)
	}

	/** Step to the next page of the scan, or back to the target if it has visited every page. */
	#scanStep(scan: Scan): void {
		const page = scan.pages[scan.index]
		if (page === undefined) {
			this.#endScan(scan)
			this.#step(scan.from, this.targetPage ?? scan.origin)
			this.#options.onScanned?.()
			return
		}
		// Already on it (the first page): its draws are coming, so wait for them to stop
		if (page === scan.from) {
			this.#onScanDraw(scan, page)
			return
		}
		this.#step(scan.from, page)
		scan.cancelTimer = this.#setTimer(() => {
			if (scan.landedAt !== undefined) return
			// Page changes are not allowed: stay where the surface is, as without a scan
			this.#endScan(scan)
			this.#target = undefined
			this.#warned = true
			this.#options.onStuck()
		}, SETTLE_MS)
	}

	#endScan(scan: Scan): void {
		scan.cancelTimer?.()
		if (this.#scan === scan) this.#scan = undefined
	}

	#settling(): boolean {
		return this.#target !== undefined && this.#now() - this.#steppedAt <= SETTLE_MS
	}

	#align(): void {
		const target = this.targetPage
		if (target === undefined) return
		if (this.#view !== null) this.#lastUsed.set(this.#view, this.#positionOf(this.#view))
		// While a step is settling, the draws report intermediate pages: count from where we sent it
		const from = this.#settling() ? this.#target : this.#reportedPage
		if (from === undefined) return
		this.#step(from, target)
	}

	#step(from: number, to: number): void {
		if (from === to) return
		const steps = to - from
		for (let i = 0; i < Math.abs(steps); i++) this.#options.changePage(steps > 0)
		this.#target = to
		this.#steppedAt = this.#now()
	}
}
