/** After stepping, trust our own target over draw reports for this long, while Companion catches up. */
const SETTLE_MS = 1500
/** If the surface is not on its page, try again at most this often (page changes may be allowed later). */
const RETRY_MS = 5000
/** While scanning, a page is drawn once no draw for it came for this long... */
const SCAN_QUIET_MS = 250
/** ...or this long after it first came, whichever is sooner. */
const SCAN_MAX_MS = 2000

export interface PageFollowerOptions {
	/** Read on every use, so a settings change applies at once */
	startPage: () => number
	/** One step, as `SurfaceContext.changePage` */
	changePage: (forward: boolean) => void
	/**
	 * How many pages from the start page to visit once at start, so Companion draws each of them (0: none). Read
	 * once, at the first draw.
	 */
	scanPageCount?: () => number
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

/**
 * Keeps the surface on the page of the view the WING shows: view n goes on page (startPage + n).
 *
 * The surface API can only step pages (`changePage`), and the host ignores that unless the user allowed page
 * changes for the surface. The current page is learned from `pageNumber` in draw calls.
 *
 * At start it can first visit a range of pages once (`scanPageCount`), so Companion draws every view's page
 * before it is shown. A page counts as visited when its draws stop coming.
 */
export class PageFollower {
	readonly #options: PageFollowerOptions
	readonly #now: () => number
	readonly #setTimer: (fn: () => void, ms: number) => () => void
	#scan: Scan | undefined
	#reportedPage: number | undefined
	#view: number | null = null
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
		const scanPageCount = first ? (this.#options.scanPageCount?.() ?? 0) : 0
		if (scanPageCount > 0) {
			const start = this.#options.startPage()
			const pages = Array.from({ length: scanPageCount }, (_, i) => start + i)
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
		const offTarget = this.targetPage !== undefined && page !== this.targetPage && !this.#settling()
		if (first || (offTarget && this.#now() - this.#steppedAt > RETRY_MS)) this.#align()
	}

	/** Call when the start page changes. A scan still going is given up. */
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
