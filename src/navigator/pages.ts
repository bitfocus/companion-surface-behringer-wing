import { LAST_COMPANION_PAGE, type PageSpan } from '../config.js'
import { MAX_NAME_LENGTH } from '../wing/banks.js'
import { toWingName } from '../wing/display.js'

/** After stepping, trust our own target over draw reports for this long, while Companion catches up. */
const SETTLE_MS = 1500
/** If the surface is stuck off its page, try again at most this often (page changes may be allowed later). */
const RETRY_MS = 5000
/**
 * Companion queues draws per control, so one of a page passed on the way can still arrive after the target's first. The
 * target's own draw of that control follows it: only without one for this long did Companion change the page.
 */
const LATE_DRAW_MS = 250
/** While scanning, a page is drawn once no draw for it came for this long... */
const SCAN_QUIET_MS = 250
/** ...or this long after it first came, whichever is sooner. */
const SCAN_MAX_MS = 2000

/** A one-page range locks the view to that page. */
export interface PageRange extends PageSpan {
	/** Default true */
	wrap?: boolean
	wingPage?: boolean
	hold?: PageHold
	/** A page before the first page (and the WING page): paging back goes there even without wrapping, never past it */
	home?: number
	/** The current set, to name it on home */
	set?: string
	/** The view never leaves home: the WING's Home layer */
	homeOnly?: boolean
}

export type PageHold = 'ends' | 'none' | { jump: number }

/** Where each view was, so a new follower can go on from there */
export interface PageMemory {
	lastUsed: ReadonlyMap<number, number>
	leftForHome: ReadonlyMap<number, number>
}

/** Companion numbers its pages from 1, so 0 can never be one of them. */
export const WING_PAGE = 0

/** The set menu, a home the plugin draws itself, so it is no Companion page either. */
export const MENU_PAGE = -1

export interface PageFollowerOptions {
	/**
	 * The range of the n-th view. Read on every use, so a settings change applies at once. undefined: the view has
	 * no page now, and is followed as a view that is not used.
	 */
	rangeOf: (view: number) => PageRange | undefined
	/** One step, as `SurfaceContext.changePage` */
	changePage: (forward: boolean) => void
	/** The host drops page changes and sends no draws while the surface is locked, whatever its settings */
	isLocked?: () => boolean
	/** The pages to visit once at start, in order, so Companion draws each of them. Read at the first draw and on `realign`. */
	scanPages?: () => number[]
	/** Called once if a step did not land, which means page changes are not allowed for the surface */
	onStuck: () => void
	onScanned?: () => void
	/**
	 * Companion moved the surface to `page`, outside the shown view's range (or with no view shown). Return true to
	 * stay there (the view shown changes to one whose range holds it), false to be pulled back.
	 */
	enter?: (page: number) => boolean
	/** A timer, not a draw, showed that Companion had changed the page: its draws may all have come already */
	onFollowed?: () => void
	now?: () => number
	setTimer?: SetTimer
}

/** As `setTimeout`, returning a cancel function */
export type SetTimer = (fn: () => void, ms: number) => () => void

interface Scan {
	readonly pages: number[]
	/** Where the surface was before the scan, to return to if the console shows no chosen view */
	readonly origin: number
	index: number
	currentPage: number
	landedAt: number | undefined
	awaitsUnlock: boolean
	cancelTimer: (() => void) | undefined
}

export function defaultSetTimer(fn: () => void, ms: number): () => void {
	const timer = setTimeout(fn, ms)
	return () => clearTimeout(timer)
}

/** A last page before the first counts as the first. */
function lastPage(range: PageRange): number | null {
	return range.last === null ? null : Math.max(range.first, range.last)
}

function inRange(page: number, range: PageRange): boolean {
	if (page === range.home) return true
	const last = lastPage(range)
	return page >= range.first && page <= (last ?? LAST_COMPANION_PAGE)
}

/**
 * Bring a page into the range. Past the last page is the first; before the first is the last (or the first, without
 * a limit). Without wrapping, a page outside stops at the nearest limit.
 */
function wrap(page: number, range: PageRange): number {
	if (inRange(page, range)) return page
	const last = lastPage(range)
	if (page < range.first) return last === null || range.wrap === false ? range.first : last
	if (last === null) return LAST_COMPANION_PAGE
	return range.wrap === false ? last : range.first
}

/**
 * The page one step from `page` within the range, wrapping at its limits unless it stops there (as a page button goes).
 * A step never goes home: only a hold does (see `holdPage`).
 */
export function stepPage(page: number, forward: boolean, range: PageRange): number {
	if (range.home !== undefined) {
		if (page === range.home) return forward ? entryPage(range) : page
		return stepPage(page, forward, { ...range, home: undefined })
	}
	if (!range.wingPage) return wrap(page + (forward ? 1 : -1), range)
	const last = lastPage(range)
	const wraps = range.wrap !== false && last !== null
	if (page === WING_PAGE) return forward ? range.first : wraps ? last : WING_PAGE
	if (!forward && page === range.first) return WING_PAGE
	if (forward && wraps && page >= last) return WING_PAGE
	return wrap(page + (forward ? 1 : -1), range)
}

function entryPage(range: PageRange): number {
	return range.wingPage ? WING_PAGE : range.first
}

/**
 * Where holding a page button goes from `page`, the page the press started on, or null if the hold does nothing.
 * Never wraps: back stops at the WING page or the first page, forward at the last page. Holding back on the WING
 * page (or the first page, without one) goes home, whatever the hold setting.
 */
export function holdPage(page: number, forward: boolean, range: PageRange): number | null {
	if (!forward && range.home !== undefined) {
		if (page === entryPage(range)) return range.home
		if (page !== range.home) return holdPage(page, forward, { ...range, home: undefined })
	}
	const hold = range.hold ?? 'none'
	if (hold === 'none') return null
	const last = lastPage(range)
	if (hold === 'ends') return forward ? last : (range.home ?? entryPage(range))
	// Home and the WING page count as the pages before the first, in that order
	const before = [...(range.home === undefined ? [] : [range.home]), ...(range.wingPage ? [WING_PAGE] : [])]
	const index = before.indexOf(page)
	// A page outside the range (the range changed during the hold) counts as its nearest end
	const from = index < 0 ? Math.min(Math.max(page, range.first), last ?? page) : range.first - before.length + index
	const to = from + (forward ? hold.jump : -hold.jump)
	if (to < range.first) return before[Math.max(0, to - range.first + before.length)] ?? range.first
	return Math.min(to, last ?? LAST_COMPANION_PAGE)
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
	readonly #setTimer: SetTimer
	#scan: Scan | undefined
	#reportedPage: number | undefined
	#view: number | null = null
	readonly #lastUsed = new Map<number, number>()
	readonly #leftForHome = new Map<number, number>()
	#target: number | undefined
	#passing: [number, number] = [0, 0]
	#stepFrom: number | undefined
	#steppedAt = -Infinity
	#landed = false
	/** Companion may have left the page the steps were counted from, as a late draw was still being checked */
	#countedFromLeftPage = false
	#warned = false
	#cancelLandCheck: (() => void) | undefined
	#cancelLateDrawCheck: (() => void) | undefined

	constructor(options: PageFollowerOptions) {
		this.#options = options
		this.#now = options.now ?? Date.now
		this.#setTimer = options.setTimer ?? defaultSetTimer
	}

	close(): void {
		this.#cancelLandCheck?.()
		this.#cancelLateDrawCheck?.()
		this.#scan?.cancelTimer?.()
		this.#scan = undefined
	}

	get memory(): PageMemory {
		return { lastUsed: new Map(this.#lastUsed), leftForHome: new Map(this.#leftForHome) }
	}

	/** Before the first draw */
	remember(memory: PageMemory): void {
		for (const [view, page] of memory.lastUsed) this.#lastUsed.set(view, page)
		for (const [view, page] of memory.leftForHome) this.#leftForHome.set(view, page)
	}

	/**
	 * The Companion page the active view belongs on, or undefined if the console shows a view that is not used. On
	 * the WING page, Companion stays on the first page.
	 */
	get targetPage(): number | undefined {
		const shown = this.shownPage
		if (this.#view === null || shown === undefined) return undefined
		return shown === WING_PAGE || shown === MENU_PAGE ? this.#options.rangeOf(this.#view)?.first : shown
	}

	get shownPage(): number | undefined {
		return this.#view === null ? undefined : this.pageOf(this.#view)
	}

	isOnWingPage(view: number): boolean {
		return this.pageOf(view) === WING_PAGE
	}

	/** undefined: the view has no page now */
	pageOf(view: number): number | undefined {
		const range = this.#options.rangeOf(view)
		if (!range) return undefined
		if (range.homeOnly && range.home !== undefined) return range.home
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
		// A retry while stuck settles too, but until it lands the surface is still where it started
		if (this.#settling()) return this.#warned && page === this.#stepFrom
		return page === this.#reportedPage
	}

	/** The page whose labels belong on the console now: the target if the surface can get there, else where it is. */
	get pageToShow(): number | undefined {
		return this.#warned && !this.#scan ? this.#reportedPage : this.targetPage
	}

	get scanning(): boolean {
		return this.#scan !== undefined
	}

	/** The first draw came, and the start scan is over */
	get started(): boolean {
		return this.#reportedPage !== undefined && !this.#scan
	}

	/** Since `onStuck`, until the surface reaches its target page */
	get stuck(): boolean {
		return this.#warned
	}

	/** The first draw tells us where the surface is, so it can move to the right page. */
	onDraw(page: number | undefined): void {
		if (page === undefined) return
		const previous = this.#reportedPage
		const first = previous === undefined
		const moved = page !== previous || this.#cancelLateDrawCheck !== undefined
		this.#cancelLateDrawCheck?.()
		this.#cancelLateDrawCheck = undefined
		this.#reportedPage = page
		if (this.#scan) {
			const { currentPage, pages, index } = this.#scan
			if (page >= Math.min(currentPage, pages[index]) && page <= Math.max(currentPage, pages[index])) {
				if (this.#scan.awaitsUnlock) {
					this.#scan.awaitsUnlock = false
					this.#scan.currentPage = page
					this.#scanStep(this.#scan)
				} else this.#onScanDraw(this.#scan, page)
				return
			}
			// Companion's own page change: the scan's next steps would not land
			this.#endScan(this.#scan)
			this.#target = undefined
			this.#options.onScanned?.()
		}
		const pages = first ? (this.#options.scanPages?.() ?? []) : []
		if (pages.length > 0) {
			this.#scan = {
				pages,
				origin: page,
				index: 0,
				currentPage: page,
				landedAt: undefined,
				awaitsUnlock: false,
				cancelTimer: undefined,
			}
			this.#scanStep(this.#scan)
			return
		}

		// Steps only pass the pages between where they started and the target: any other page is Companion's own move
		if (this.#settling() && (page < this.#passing[0] || page > this.#passing[1])) this.#target = undefined
		if (page === this.#target) this.#landed = true
		if (this.#target !== undefined && this.#now() - this.#steppedAt > SETTLE_MS) {
			if (!this.#landed && !this.#warned) {
				this.#warned = true
				this.#options.onStuck()
			}
			this.#target = undefined
		}
		if (page === this.targetPage) this.#warned = false
		if (first || this.#settling() || page === this.targetPage) {
			if (first) this.#align()
			else if (this.#landed && this.#settling() && page !== this.#target) this.#checkLateDraw(page)
			return
		}
		this.#followCompanion(page, moved)
	}

	#checkLateDraw(page: number): void {
		this.#cancelLateDrawCheck = this.#setTimer(() => {
			this.#cancelLateDrawCheck = undefined
			const steppedSince = !this.#landed
			if (steppedSince) return
			this.#target = undefined
			this.#followCompanion(page, true)
			this.#options.onFollowed?.()
		}, LATE_DRAW_MS)
	}

	#followCompanion(page: number, moved: boolean): void {
		const range = this.#view === null ? undefined : this.#options.rangeOf(this.#view)
		if (moved && !(range && inRange(page, range)) && this.#options.enter?.(page)) {
			const entered = this.#view === null ? undefined : this.#options.rangeOf(this.#view)
			if (this.#view !== null && entered && inRange(page, entered)) this.#use(this.#view, page)
			return
		}
		if (this.#view === null || !range) return
		// The menu is left only for a page of the set: any other page is pulled back to it
		const staysOnMenu = this.shownPage === MENU_PAGE && !inRange(page, range)
		const isLeftBehind = !moved && !inRange(page, range)
		if (!this.#warned && !staysOnMenu && !isLeftBehind) this.#use(this.#view, wrap(page, range))
		if (inRange(page, range)) return
		if (!this.#warned || this.#now() - this.#steppedAt > RETRY_MS) this.#align()
	}

	step(forward: boolean): void {
		const shown = this.shownPage
		const range = this.#view === null ? undefined : this.#options.rangeOf(this.#view)
		if (this.#view === null || shown === undefined || !range) return
		const left = this.#leftForHome.get(this.#view)
		const back = shown === range.home && forward && left !== undefined && this.#isPageOf(left, range)
		this.#use(this.#view, back ? left : stepPage(shown, forward, range))
		this.#align()
	}

	/**
	 * A view that is not shown only remembers the page, for when it is. `left` is the page that going home leaves,
	 * if not the view's page now.
	 */
	goTo(page: number, view = this.#view, left?: number): void {
		if (view === null) return
		this.#use(view, page, left)
		if (view === this.#view) this.#align()
	}

	/** A scan still going goes on, or starts over if its pages changed. */
	realign(): void {
		const scan = this.#scan
		if (!scan) {
			this.#align()
			return
		}
		const pages = this.#options.scanPages?.() ?? []
		if (pages.join() === scan.pages.join()) return
		this.#endScan(scan)
		const currentPage = scan.awaitsUnlock ? scan.currentPage : scan.pages[scan.index]
		this.#scan = { ...scan, pages, index: 0, currentPage, landedAt: undefined, awaitsUnlock: false }
		this.#scanStep(this.#scan)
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
			scan.currentPage = scan.pages[scan.index]
			scan.landedAt = undefined
			if (this.#pausesForLock(scan)) return
			scan.index++
			this.#scanStep(scan)
		}, wait)
	}

	/** Step to the next page of the scan, or back to the target if it has visited every page. */
	#scanStep(scan: Scan): void {
		const page = scan.pages[scan.index]
		if (page === undefined) {
			this.#endScan(scan)
			// The scan's last step landed (its draws came), and the step back may be none
			this.#target = undefined
			this.#step(scan.currentPage, this.targetPage ?? scan.origin)
			this.#options.onScanned?.()
			return
		}
		if (this.#pausesForLock(scan)) return
		// Already on it (the first page): its draws are coming, so wait for them to stop
		if (page === scan.currentPage) {
			this.#onScanDraw(scan, page)
			return
		}
		this.#step(scan.currentPage, page)
		scan.cancelTimer = this.#setTimer(() => {
			if (scan.landedAt !== undefined || this.#pausesForLock(scan)) return
			// Page changes are not allowed: stay where the surface is, as without a scan
			this.#endScan(scan)
			this.#target = undefined
			this.#warned = true
			this.#options.onStuck()
		}, SETTLE_MS)
	}

	/** The first draw after the unlock goes on with the scan. */
	#pausesForLock(scan: Scan): boolean {
		scan.awaitsUnlock = this.#options.isLocked?.() ?? false
		return scan.awaitsUnlock
	}

	#endScan(scan: Scan): void {
		scan.cancelTimer?.()
		if (this.#scan === scan) this.#scan = undefined
	}

	#use(view: number, page: number, from = this.pageOf(view)): void {
		const range = this.#options.rangeOf(view)
		if (range?.home !== undefined && page === range.home && from !== undefined && from !== range.home) {
			this.#leftForHome.set(view, from)
		}
		this.#lastUsed.set(view, page)
	}

	#isPageOf(page: number, range: PageRange): boolean {
		return page === WING_PAGE ? range.wingPage === true : page !== range.home && inRange(page, range)
	}

	#settling(): boolean {
		return this.#target !== undefined && this.#now() - this.#steppedAt <= SETTLE_MS
	}

	#align(): void {
		const target = this.targetPage
		if (target === undefined) return
		const shown = this.shownPage
		if (this.#view !== null && shown !== undefined) this.#lastUsed.set(this.#view, shown)
		// While a step is settling, the draws report intermediate pages: count from where we sent it
		const from = this.#settling() ? this.#target : this.#reportedPage
		if (from === undefined) return
		this.#step(from, target)
	}

	#step(from: number, to: number): void {
		if (from === to) return
		if (this.#options.isLocked?.()) {
			// Else the draws after an unlock, of the page an earlier step reached, would count as this one's
			this.#target = undefined
			return
		}
		if (!this.#settling()) this.#stepFrom = from
		this.#countedFromLeftPage =
			this.#cancelLateDrawCheck !== undefined || (this.#settling() && this.#countedFromLeftPage)
		const [low, high] = this.#settling() ? this.#passing : [from, from]
		this.#passing = [Math.min(low, from, to), Math.max(high, from, to)]
		const steps = to - from
		for (let i = 0; i < Math.abs(steps); i++) this.#options.changePage(steps > 0)
		this.#target = to
		this.#landed = false
		this.#steppedAt = this.#now()
		this.#cancelLandCheck?.()
		// A step the host ignores brings no draw, so waiting for one would never notice it
		this.#cancelLandCheck = this.#setTimer(() => {
			this.#cancelLandCheck = undefined
			if (this.#scan || this.#landed || this.#target !== to) return
			this.#target = undefined
			if (this.#options.isLocked?.()) return
			if (this.#warned) {
				if (this.#reportedPage !== this.#stepFrom) this.#options.onFollowed?.()
				return
			}
			if (this.#countedFromLeftPage && this.#reportedPage !== undefined) {
				this.#followCompanion(this.#reportedPage, true)
				this.#options.onFollowed?.()
				return
			}
			this.#warned = true
			this.#options.onStuck()
		}, SETTLE_MS)
	}
}

/**
 * A page button's WING label, and whether it goes anywhere from `page`. The label names the page the button goes
 * to, counting the mode's pages from 1: `< PAGE 2` and `PAGE 4 >`. A step into the set from outside it (from home or
 * the WING page) names the set instead; where holding back goes home, back says so.
 * A button that goes nowhere (before the first page without a limit, at a limit without wrapping, or in a range of
 * one page) has an empty label. ASCII, as the WING shows nothing else.
 */
export function pageButtonDisplay(forward: boolean, page: number, range: PageRange): { text: string; goes: boolean } {
	if (page === range.home) {
		if (!forward) return { text: '', goes: false }
		return { text: arrowed(range.set ?? 'USER', forward), goes: true }
	}
	if (!forward && range.home !== undefined && holdPage(page, forward, range) === range.home)
		return { text: 'HOLD HOME', goes: true }
	const to = stepPage(page, forward, range)
	if (to === page) return { text: '', goes: false }
	if (to === WING_PAGE) return { text: forward ? 'WING >' : '< WING', goes: true }
	if (page === WING_PAGE && range.set !== undefined) return { text: arrowed(range.set, forward), goes: true }
	const number = to - range.first + 1
	return { text: forward ? `PAGE ${number} >` : `< PAGE ${number}`, goes: true }
}

function arrowed(name: string, forward: boolean): string {
	const text = toWingName(name, MAX_NAME_LENGTH - ' >'.length)
	return forward ? `${text} >` : `< ${text}`
}
