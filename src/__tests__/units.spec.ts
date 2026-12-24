import { describe, expect, it, vi } from 'vitest'
import { ParseExpression, ResolveExpression, type ResolveExpressionOptions } from '@companion-app/expressions'
import type { OptionsObject } from '@companion-surface/base'
import { banksForModel, compactViewForMode, parseControlId, parseValPath, viewsForModel } from '../wing/banks.js'
import { createGrid } from '../grid.js'
import { compactBankColumn, compactPhysicalPosition, type CompactPhysicalPosition } from '../wing/compact.js'
import {
	holdPage,
	MENU_PAGE,
	pageButtonDisplay,
	PageFollower,
	stepPage,
	WING_PAGE,
	type PageRange,
} from '../navigator/pages.js'
import { homeViewOf, pageRangeOf } from '../navigator/ranges.js'
import { parseInfoReply } from '../wing/info.js'
import { toWingColor } from '../wing/palette.js'
import { BUTTON_LIT_VALUE, ControlInputDecoder } from '../events/decoder.js'
import {
	CONNECTION_CONFIG_FIELDS,
	defaultConnectionOptions,
	parseSetList,
	parseConnectionConfig,
	parseLayerList,
	settingsBlockingSave,
	setupProblems,
} from '../config.js'
import { colorSource, isColumnWide, parsePartSetting, sameValue } from '../wing/column.js'
import { changedParts } from '../ownership/warning.js'
import { isUsedDisplay, toWingName } from '../wing/display.js'
import { discoveredConnection } from '../remote.js'

describe('parseInfoReply', () => {
	it('reads a Compact reply and keeps commas in the firmware', () => {
		const info = parseInfoReply('WING,192.168.1.10,PGM,wing-compact,S123,3.1.1,extra', '10.0.0.1')
		expect(info).toMatchObject({
			address: '10.0.0.1',
			name: 'PGM',
			model: 'compact',
			serial: 'S123',
			firmware: '3.1.1,extra',
		})
	})
	it('keeps the model and serial when the console name holds a comma', () => {
		expect(parseInfoReply('WING,192.168.1.20,FOH, Main,wing-compact,S123456,3.1.1')).toMatchObject({
			name: 'FOH, Main',
			model: 'compact',
			serial: 'S123456',
			firmware: '3.1.1',
		})
	})
	it('treats ngc-full as full and rejects other text', () => {
		expect(parseInfoReply('WING,1,a,ngc-full,s,3')?.model).toBe('full')
		expect(parseInfoReply('X32,1,a,b,c,d')).toBeNull()
	})
})

describe('banks', () => {
	it('gives the Compact its 4 one-row User banks and the full console 16 three-row layers', () => {
		const compact = banksForModel('compact')
		expect(compact.map((b) => b.id)).toEqual(['U1', 'U2', 'U3', 'U4'])
		expect(compact[0].parts).toEqual(['bu'])
		const full = banksForModel('full')
		expect(full).toHaveLength(16)
		expect(full[0]).toMatchObject({ id: '1', path: '/$ctl/user/1', parts: ['enc', 'bu', 'bd'] })
	})

	it('gives the Compact one view, User mode, and no view in any other mode', () => {
		const views = viewsForModel('compact')
		expect(views.map((v) => [v.id, v.banks.map((b) => b.id)])).toEqual([['U', ['U1', 'U2', 'U3', 'U4']]])
		expect(compactViewForMode('user')).toBe('U')
		for (const mode of ['DCA', 'MAIN', 'BUS']) expect(compactViewForMode(mode)).toBeNull()
		expect(viewsForModel('rack')[15]).toMatchObject({ id: '16', label: 'Layer 16' })
	})

	it('parses val paths and control ids', () => {
		expect(parseValPath('/$ctl/user/U1/2/bu/val')).toEqual({ bankId: 'U1', column: 2, part: 'bu' })
		expect(parseValPath('/$ctl/user/U1/2/bu/$val')).toBeNull()
		expect(parseValPath('/$ctl/user/3/5/bu/val')).toBeNull()
		expect(parseControlId('enc-4')).toEqual({ part: 'enc', column: 4 })
		expect(parseControlId('bu-0')).toBeNull()
	})

	it('lays out a layer as encoders, upper and lower buttons', () => {
		const grid = createGrid('full', { grid: '8x2', pageButtons: 'none' })
		expect(grid.layout.controls['enc-1']).toEqual({ row: 0, column: 0 })
		expect(grid.layout.controls['bd-4']).toEqual({ row: 2, column: 3 })
		expect(Object.keys(grid.layout.controls)).toHaveLength(12)
		expect(grid.resolve('bu-2')).toEqual({ bankIndex: 0, column: 2, part: 'bu' })
	})

	it('numbers a Compact bank left to right, then top to bottom, across both sets', () => {
		// bank 1: U1/1 U1/2 on row 0, U1/3 U1/4 on row 1; bank 2 on rows 2 and 3; and so on (unverified, C3)
		expect(compactPhysicalPosition(0, 1)).toEqual({ set: 0, row: 0 })
		expect(compactPhysicalPosition(0, 2)).toEqual({ set: 1, row: 0 })
		expect(compactPhysicalPosition(0, 3)).toEqual({ set: 0, row: 1 })
		expect(compactPhysicalPosition(0, 4)).toEqual({ set: 1, row: 1 })
		expect(compactPhysicalPosition(1, 1)).toEqual({ set: 0, row: 2 })
		expect(compactPhysicalPosition(2, 2)).toEqual({ set: 1, row: 4 })
		expect(compactPhysicalPosition(3, 4)).toEqual({ set: 1, row: 7 })
	})

	it('maps every Compact button to a bank column and back', () => {
		for (let p = 0; p < 16; p++) {
			const position: CompactPhysicalPosition = { set: p < 8 ? 0 : 1, row: p % 8 }
			const { bankIndex, column } = compactBankColumn(position)
			expect(compactPhysicalPosition(bankIndex, column)).toEqual(position)
		}
		expect(compactBankColumn({ set: 1, row: 0 })).toEqual({ bankIndex: 0, column: 2 })
		expect(compactBankColumn({ set: 0, row: 7 })).toEqual({ bankIndex: 3, column: 3 })
	})

	it('lays out all 16 Compact buttons without page buttons: 2 wide × 8 high or 8 wide × 2 high', () => {
		// Control ids are physical: b1..b8 the left set top to bottom, b9..b16 the right set
		const cells = (grid: '8x2' | '2x8') => {
			const g = createGrid('compact', { grid, pageButtons: 'none' })
			const ids = (bankIndex: number) =>
				[1, 2, 3, 4].map((column) => g.layout.controls[g.idFor({ bankIndex, column, part: 'bu' })!])
			return [0, 1, 2, 3].map(ids)
		}
		// As on the console: each bank fills two rows of the two sets
		expect(cells('2x8')[0]).toEqual([
			{ row: 0, column: 0 },
			{ row: 0, column: 1 },
			{ row: 1, column: 0 },
			{ row: 1, column: 1 },
		])
		expect(cells('2x8')[3][3]).toEqual({ row: 7, column: 1 })
		// 8 × 2: banks 1 and 2 on row 0, banks 3 and 4 on row 1
		expect(cells('8x2')[1]).toEqual([4, 5, 6, 7].map((column) => ({ row: 0, column })))
		expect(cells('8x2')[2]).toEqual([0, 1, 2, 3].map((column) => ({ row: 1, column })))

		const wide = createGrid('compact', { grid: '8x2', pageButtons: 'none' })
		expect(wide.idFor({ bankIndex: 0, column: 1, part: 'bu' })).toBe('b1')
		expect(wide.idFor({ bankIndex: 0, column: 2, part: 'bu' })).toBe('b9')
		expect(wide.resolve('b9')).toEqual({ bankIndex: 0, column: 2, part: 'bu' })
		expect(wide.idFor({ bankIndex: 3, column: 4, part: 'bu' })).toBe('b16')
		expect(wide.idFor({ bankIndex: 0, column: 1, part: 'bd' })).toBeNull()
		expect(Object.keys(wide.layout.controls)).toHaveLength(16)
		expect(wide.pageButtons).toEqual([])
	})

	it('leaves the bottom page buttons (U4/3, U4/4) out of the Compact grid: 2 × 7 or 7 × 2, no gaps', () => {
		const tall = createGrid('compact', { grid: '2x8', pageButtons: 'bottom' })
		expect(Object.keys(tall.layout.controls)).toHaveLength(14)
		expect(tall.layout.controls['b1']).toEqual({ row: 0, column: 0 })
		expect(tall.layout.controls['b15']).toEqual({ row: 6, column: 1 })
		expect(tall.layout.controls['b8']).toBeUndefined()
		expect(tall.layout.controls['b16']).toBeUndefined()
		expect(tall.idFor({ bankIndex: 3, column: 3, part: 'bu' })).toBeNull()
		expect(tall.resolve('b16')).toBeNull()
		expect(tall.pageButtons).toEqual([
			{ bankIndex: 3, column: 3, forward: false },
			{ bankIndex: 3, column: 4, forward: true },
		])

		// 7 × 2: each set of 7 is a row, top to bottom
		const wide = createGrid('compact', { grid: '8x2', pageButtons: 'bottom' })
		expect(Object.keys(wide.layout.controls)).toHaveLength(14)
		expect(wide.layout.controls['b1']).toEqual({ row: 0, column: 0 })
		expect(wide.layout.controls['b7']).toEqual({ row: 0, column: 6 })
		expect(wide.layout.controls['b9']).toEqual({ row: 1, column: 0 })
		expect(wide.layout.controls['b15']).toEqual({ row: 1, column: 6 })
	})

	it('leaves the top page buttons (U1/1, U1/2) out of the Compact grid: 2 × 7 or 7 × 2, no gaps', () => {
		const tall = createGrid('compact', { grid: '2x8', pageButtons: 'top' })
		expect(Object.keys(tall.layout.controls)).toHaveLength(14)
		expect(tall.layout.controls['b1']).toBeUndefined()
		expect(tall.layout.controls['b9']).toBeUndefined()
		expect(tall.layout.controls['b2']).toEqual({ row: 0, column: 0 })
		expect(tall.layout.controls['b16']).toEqual({ row: 6, column: 1 })
		expect(tall.idFor({ bankIndex: 0, column: 2, part: 'bu' })).toBeNull()
		expect(tall.resolve('b1')).toBeNull()
		expect(tall.pageButtons).toEqual([
			{ bankIndex: 0, column: 1, forward: false },
			{ bankIndex: 0, column: 2, forward: true },
		])

		const wide = createGrid('compact', { grid: '8x2', pageButtons: 'top' })
		expect(wide.layout.controls['b2']).toEqual({ row: 0, column: 0 })
		expect(wide.layout.controls['b8']).toEqual({ row: 0, column: 6 })
		expect(wide.layout.controls['b10']).toEqual({ row: 1, column: 0 })
		expect(wide.layout.controls['b16']).toEqual({ row: 1, column: 6 })
	})
})

describe('PageFollower', () => {
	/** WING and Rack: view n is locked to page (startPage + n). With `scanCount`, those views' pages are scanned */
	function setup(startPage = 10, scanCount = 0) {
		const scanPages = Array.from({ length: scanCount }, (_, view) => startPage + view)
		return setupRanges((view) => ({ first: startPage + view, last: startPage + view }), scanPages)
	}

	function setupRanges(
		rangeOf: (view: number) => PageRange | undefined,
		scanPages: number[] = [],
		enter?: (page: number) => boolean,
	) {
		let now = 0
		const steps: boolean[] = []
		let stuck = 0
		let scanned = 0
		const timers: Array<{ at: number; fn: () => void }> = []
		const follower = new PageFollower({
			rangeOf,
			scanPages: () => scanPages,
			changePage: (forward) => steps.push(forward),
			onStuck: () => stuck++,
			onScanned: () => scanned++,
			enter,
			now: () => now,
			setTimer: (fn, ms) => {
				const timer = { at: now + ms, fn }
				timers.push(timer)
				return () => {
					const i = timers.indexOf(timer)
					if (i >= 0) timers.splice(i, 1)
				}
			},
		})
		/** Runs the timers that fall due on the way */
		const advance = (ms: number) => {
			const end = now + ms
			for (;;) {
				const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0]
				if (!due) break
				timers.splice(timers.indexOf(due), 1)
				now = due.at
				due.fn()
			}
			now = end
		}
		const landed = (from: number) => steps.reduce((page, forward) => page + (forward ? 1 : -1), from)
		return { follower, steps, landed, stuck: () => stuck, scanned: () => scanned, advance }
	}

	it("at start visits every layer's page once, then ends on the shown layer's page", () => {
		const { follower, steps, advance, scanned } = setup(10, 3)
		follower.onViewChanged(1)
		follower.onDraw(8)
		expect(steps).toEqual([true, true]) // 8 -> 10, the first layer's page
		follower.onDraw(10)
		follower.onDraw(10)
		expect(steps).toHaveLength(2) // still drawing page 10
		advance(300)
		expect(steps).toEqual([true, true, true]) // -> 11
		follower.onDraw(11)
		advance(300)
		follower.onDraw(12)
		expect(scanned()).toBe(0)
		advance(300)
		expect(steps).toEqual([true, true, true, true, false]) // 12 -> 11, the shown layer's page
		expect(scanned()).toBe(1)
		follower.onDraw(11)
		expect(follower.isCurrent(11)).toBe(true)
		expect(follower.isCurrent(12)).toBe(false)
	})

	it('pulls a Companion page change back, without a warning, after a scan that ends on the page it was on', () => {
		const { follower, steps, landed, stuck, advance } = setup(1, 2)
		follower.onViewChanged(1)
		follower.onDraw(9)
		follower.onDraw(1)
		advance(300)
		follower.onDraw(2)
		advance(300)
		advance(2000)
		steps.length = 0
		follower.onDraw(21)
		expect(stuck()).toBe(0)
		expect(landed(21)).toBe(2)
	})

	it("writes only the shown layer's page while scanning", () => {
		const { follower, advance } = setup(10, 2)
		follower.onViewChanged(1)
		follower.onDraw(10)
		expect(follower.isCurrent(10)).toBe(false)
		advance(300)
		follower.onDraw(11)
		expect(follower.isCurrent(11)).toBe(true)
		expect(follower.pageToShow).toBe(11)
	})

	it('gives up the scan and warns once if the first step does not land', () => {
		const { follower, steps, advance, stuck, scanned } = setup(10, 3)
		follower.onViewChanged(0)
		follower.onDraw(1)
		expect(steps).toHaveLength(9)
		follower.onDraw(1)
		advance(1600)
		expect(stuck()).toBe(1)
		expect(scanned()).toBe(0)
		expect(follower.pageToShow).toBe(1)
		expect(follower.isCurrent(1)).toBe(true)
		advance(10000)
		expect(stuck()).toBe(1)
		expect(steps).toHaveLength(9)
	})

	it('steps from the first reported page to the start page plus the view index', () => {
		const { follower, steps } = setup(10)
		follower.onViewChanged(1)
		expect(steps).toEqual([]) // page not known yet
		follower.onDraw(8)
		expect(steps).toEqual([true, true, true]) // 8 -> 11
		expect(follower.isCurrent(8)).toBe(false)
		expect(follower.isCurrent(11)).toBe(true)
	})

	it('counts from its own target while settling, and steps back', () => {
		const { follower, steps, advance } = setup(10)
		follower.onDraw(10)
		follower.onViewChanged(2) // 10 -> 12
		follower.onDraw(11) // intermediate draw
		follower.onViewChanged(0) // from 12 (not 11) -> 10
		expect(steps).toEqual([true, true, false, false])
		advance(2000)
		follower.onDraw(10)
		follower.onViewChanged(null)
		expect(follower.isCurrent(10)).toBe(false)
		expect(steps).toHaveLength(4)
	})

	it('warns once when the page does not change, and retries every 5 s', () => {
		const { follower, stuck, advance, steps } = setup(10)
		follower.onDraw(1)
		follower.onViewChanged(0)
		advance(2000)
		follower.onDraw(1)
		follower.onDraw(1)
		expect(stuck()).toBe(1)
		// Stuck on page 1: its draws are what a press triggers, so they are shown
		expect(follower.isCurrent(1)).toBe(true)
		expect(follower.pageToShow).toBe(1)
		// Page changes get allowed later: the next draw after 5 s tries again
		expect(steps).toHaveLength(9)
		advance(6000)
		follower.onDraw(1)
		expect(steps).toHaveLength(18)
		advance(2000)
		follower.onDraw(10)
		expect(follower.pageToShow).toBe(10)
	})

	it('warns when a step does not land, without waiting for another draw', () => {
		const { follower, stuck, advance } = setup(10)
		follower.onDraw(1)
		follower.onViewChanged(0)
		advance(1400)
		expect(stuck()).toBe(0)
		advance(200)
		expect(stuck()).toBe(1)
		expect(follower.pageToShow).toBe(1)
	})

	it('does not warn when a step lands', () => {
		const { follower, stuck, advance } = setup(10)
		follower.onDraw(1)
		follower.onViewChanged(0)
		follower.onDraw(10)
		advance(6000)
		expect(stuck()).toBe(0)
	})

	it('does not count a step that landed as stuck when Companion moves the surface after it settles', () => {
		const { follower, steps, stuck, advance } = setup(10)
		follower.onDraw(10)
		follower.onViewChanged(1)
		follower.onDraw(11)
		advance(2000)
		follower.onDraw(15)
		expect(stuck()).toBe(0)
		expect(steps).toEqual([true, false, false, false, false])
	})

	it('takes a draw of a page passed on the way for a late one if the target is drawn again', () => {
		const { follower, steps, advance } = setup()
		follower.onDraw(10)
		follower.onViewChanged(2)
		expect(steps).toEqual([true, true])
		for (const page of [11, 12, 11, 12, 11, 11]) {
			follower.onDraw(page)
			advance(100)
			expect(follower.isCurrent(11)).toBe(false)
		}
		follower.onDraw(12)
		advance(10000)
		expect(steps).toEqual([true, true])
	})

	it('follows Companion to a page passed on the way once the target is not drawn again', () => {
		const entered: number[] = []
		const { follower, advance } = setupRanges(
			(view) => ({ first: 10 + view, last: 10 + view }),
			[],
			(page) => entered.push(page) > 0,
		)
		follower.onDraw(10)
		follower.onViewChanged(2)
		follower.onDraw(12)
		advance(1400)
		follower.onDraw(11)
		advance(150) // past the settling, before the check of the late draw
		follower.onDraw(11)
		expect(entered).toEqual([11])
		advance(1000)
		expect(entered).toEqual([11])
	})

	it('pulls a locked WING layer back when Companion moves the surface', () => {
		const { follower, steps, advance } = setup(10)
		follower.onDraw(10)
		follower.onViewChanged(0)
		advance(6000)
		follower.onDraw(11) // Companion paged forward
		expect(steps).toEqual([false])
		expect(follower.targetPage).toBe(10)
	})

	describe('with sets', () => {
		let set = 0
		const sets = [
			{ first: 21, last: 25 },
			{ first: 31, last: 32 },
		]
		const rangeOf = (view: number) => {
			const page = sets[set].first + view
			return page <= sets[set].last ? { first: page, last: page } : undefined
		}

		it('offers a page change made in Companion outside the range to enter, and stays if it is taken', () => {
			set = 0
			const offered: number[] = []
			const { follower, steps, advance } = setupRanges(rangeOf, [], (page) => {
				offered.push(page)
				set = 1
				follower.onViewChanged(page - 31)
				return true
			})
			follower.onDraw(21)
			follower.onViewChanged(0)
			advance(2000)
			follower.onDraw(32)
			follower.onDraw(32)
			expect(offered).toEqual([32])
			expect(steps).toEqual([])
			expect(follower.targetPage).toBe(32)
		})

		it('pulls back a page enter does not take, and offers nothing for redraws of the same page', () => {
			set = 0
			const offered: number[] = []
			const { follower, steps, advance } = setupRanges(rangeOf, [], (page) => offered.push(page) < 0)
			follower.onDraw(21)
			follower.onViewChanged(null)
			follower.onDraw(21)
			advance(2000)
			follower.onDraw(50)
			follower.onDraw(50)
			expect(offered).toEqual([50])
			expect(steps).toEqual([])
			follower.onViewChanged(1)
			expect(steps).toHaveLength(28) // 50 -> 22
		})

		it('follows a view with no page in the set as a view that is not used', () => {
			set = 1
			const { follower, steps } = setupRanges(rangeOf)
			follower.onDraw(31)
			follower.onViewChanged(2)
			expect(follower.targetPage).toBeUndefined()
			expect(follower.isOnWingPage(2)).toBe(false)
			follower.step(true)
			expect(steps).toEqual([])
			follower.onViewChanged(1)
			expect(steps).toEqual([true])
		})
	})

	describe('views with their own page ranges', () => {
		// View 0: pages 1-3, view 1: pages 10 onwards (no limit), view 2: page 5 only
		const ranges: PageRange[] = [
			{ first: 1, last: 3 },
			{ first: 10, last: null },
			{ first: 5, last: 5 },
		]

		it("goes to a mode's first page after a start, and to its last used page after that", () => {
			const { follower, steps, landed, advance } = setupRanges((v) => ranges[v])
			follower.onDraw(7) // the surface starts on page 7
			follower.onViewChanged(0)
			expect(landed(7)).toBe(1)
			advance(2000)
			follower.onDraw(1)
			follower.onDraw(2) // Companion pages forward inside the User range: it sticks
			expect(landed(7)).toBe(1)
			expect(follower.targetPage).toBe(2)
			expect(follower.isCurrent(2)).toBe(true)

			steps.length = 0
			follower.onViewChanged(1) // view 1: its first page
			expect(landed(2)).toBe(10)
			advance(2000)
			follower.onDraw(10)
			follower.onDraw(14) // a jump, still inside the open range of view 1
			expect(follower.targetPage).toBe(14)

			steps.length = 0
			follower.onViewChanged(0) // back to view 0: page 2, where it was left
			expect(landed(14)).toBe(2)
			advance(2000)
			follower.onDraw(2)
			steps.length = 0
			follower.onViewChanged(1) // and view 1: page 14
			expect(landed(2)).toBe(14)
		})

		it('wraps past the last page to the first, and before the first to the last', () => {
			const { follower, steps, landed, advance } = setupRanges((v) => ranges[v])
			follower.onDraw(1)
			follower.onViewChanged(0)
			follower.onDraw(2)
			follower.onDraw(3)
			follower.onDraw(4) // past the last page
			expect(landed(4)).toBe(1)
			expect(follower.targetPage).toBe(1)
			advance(2000)
			follower.onDraw(1)
			steps.length = 0
			follower.onDraw(0) // before the first page
			expect(landed(0)).toBe(3)
			expect(follower.targetPage).toBe(3)
		})

		it('without wrapping, stops at the first and last page, for page buttons and Companion page changes', () => {
			const range: PageRange = { first: 1, last: 3, wrap: false }
			const { follower, steps, landed, advance } = setupRanges(() => range)
			follower.onDraw(1)
			follower.onViewChanged(0)
			follower.step(false) // on the first page: goes nowhere
			expect(steps).toEqual([])
			expect(follower.targetPage).toBe(1)
			follower.step(true)
			follower.step(true)
			follower.step(true) // on the last page: stays
			expect(follower.targetPage).toBe(3)
			expect(landed(1)).toBe(3)

			advance(2000)
			follower.onDraw(3)
			steps.length = 0
			follower.onDraw(4) // Companion pages past the last page: pulled back to it
			expect(landed(4)).toBe(3)
			expect(follower.targetPage).toBe(3)
			advance(2000)
			follower.onDraw(3)
			follower.onDraw(1)
			steps.length = 0
			follower.onDraw(0) // and before the first page: pulled back to the first
			expect(landed(0)).toBe(1)
			expect(follower.targetPage).toBe(1)
		})

		it('pages freely without a limit, but not before the first page', () => {
			const { follower, steps, landed } = setupRanges((v) => ranges[v])
			follower.onDraw(10)
			follower.onViewChanged(1)
			follower.onDraw(11)
			follower.onDraw(60)
			expect(steps).toEqual([])
			expect(follower.targetPage).toBe(60)
			follower.onDraw(9)
			expect(landed(9)).toBe(10)
		})

		it('steps to the next and previous page within the range, wrapping at the limits', () => {
			const { follower, landed } = setupRanges((v) => ranges[v])
			follower.onDraw(1)
			follower.onViewChanged(0)
			follower.step(false) // 1 -> 3
			expect(follower.targetPage).toBe(3)
			follower.step(true) // 3 -> 1
			follower.step(true) // 1 -> 2
			expect(follower.targetPage).toBe(2)
			expect(landed(1)).toBe(2)

			follower.onViewChanged(1) // no limit: 10 -> 11, and never before 10
			follower.step(true)
			expect(follower.targetPage).toBe(11)
			follower.step(false)
			follower.step(false)
			expect(follower.targetPage).toBe(10)
			expect(landed(1)).toBe(10)
		})

		describe('with a WING page', () => {
			const withWing: PageRange[] = ranges.map((r) => ({ ...r, wingPage: true }))

			it("starts each mode on its WING page, with Companion on the mode's first page", () => {
				const { follower, landed } = setupRanges((v) => withWing[v])
				follower.onDraw(7)
				follower.onViewChanged(0)
				expect(follower.shownPage).toBe(WING_PAGE)
				expect(follower.targetPage).toBe(1)
				expect(landed(7)).toBe(1)
				follower.onViewChanged(1)
				expect(follower.shownPage).toBe(WING_PAGE)
				expect(landed(7)).toBe(10)
			})

			it('steps from the WING page to page 1 without a Companion page change, and remembers it per mode', () => {
				const { follower, steps, landed, advance } = setupRanges((v) => withWing[v])
				follower.onDraw(1)
				follower.onViewChanged(0)
				follower.step(true)
				expect(follower.shownPage).toBe(1)
				expect(steps).toEqual([])
				follower.step(true)
				expect(follower.shownPage).toBe(2)
				advance(2000)
				follower.onDraw(2)
				follower.onViewChanged(1)
				expect(follower.shownPage).toBe(WING_PAGE)
				follower.onViewChanged(0)
				expect(follower.shownPage).toBe(2)
				follower.step(false)
				follower.step(false)
				expect(follower.shownPage).toBe(WING_PAGE)
				expect(landed(1)).toBe(1)
				follower.onViewChanged(1)
				follower.onViewChanged(0)
				expect(follower.shownPage).toBe(WING_PAGE)
				expect(follower.isOnWingPage(0)).toBe(true)
				expect(follower.isOnWingPage(1)).toBe(true)
			})

			it('leaves the WING page for the Companion page a page change made in Companion goes to', () => {
				const { follower, advance } = setupRanges((v) => withWing[v])
				follower.onDraw(1)
				follower.onViewChanged(0)
				advance(2000)
				follower.onDraw(2)
				expect(follower.shownPage).toBe(2)
			})

			it('drops the WING page when the range no longer has one', () => {
				let range: PageRange = { first: 1, last: 3, wingPage: true }
				const { follower } = setupRanges(() => range)
				follower.onDraw(1)
				follower.onViewChanged(0)
				range = { first: 1, last: 3 }
				follower.realign()
				expect(follower.shownPage).toBe(1)
				expect(follower.isOnWingPage(0)).toBe(false)
			})
		})

		describe('with a home page', () => {
			const user: PageRange = { first: 21, last: 25, wrap: false, wingPage: true, home: 10 }

			it('starts at home when told to, and pages from home onto the WING page, but not back home', () => {
				const { follower, landed } = setupRanges(() => user)
				follower.onDraw(7)
				follower.goTo(10, 0)
				follower.onViewChanged(0)
				expect(follower.shownPage).toBe(10)
				expect(landed(7)).toBe(10)
				follower.step(true)
				expect(follower.shownPage).toBe(WING_PAGE)
				follower.step(false)
				expect(follower.shownPage).toBe(WING_PAGE)
				follower.goTo(10)
				expect(follower.shownPage).toBe(10)
			})

			it('goes back from home to the page left, and keeps home when Companion goes there', () => {
				const { follower, steps, advance } = setupRanges(() => user)
				follower.onDraw(21)
				follower.onViewChanged(0)
				follower.goTo(23)
				advance(2000)
				follower.onDraw(23)
				follower.goTo(10)
				expect(follower.shownPage).toBe(10)
				follower.step(true)
				expect(follower.shownPage).toBe(23)
				advance(2000)
				follower.onDraw(23)
				steps.length = 0
				// Companion goes home: it stays
				follower.onDraw(10)
				expect(steps).toEqual([])
				expect(follower.shownPage).toBe(10)
				follower.step(true)
				expect(follower.shownPage).toBe(23)
			})
		})

		it('moves to the first page when the range changes and the page is no longer in it', () => {
			let range: PageRange = { first: 1, last: 3 }
			const { follower, landed, advance } = setupRanges(() => range)
			follower.onDraw(1)
			follower.onViewChanged(0)
			follower.onDraw(3)
			advance(2000)
			range = { first: 1, last: 2 }
			follower.realign()
			expect(landed(3)).toBe(1)
		})
	})
})

describe('holdPage: where holding a page button goes, from the page the press started on', () => {
	const range: PageRange = { first: 10, last: 20 }

	it('goes nowhere with Nothing, or without a hold setting', () => {
		expect(holdPage(12, true, range)).toBeNull()
		expect(holdPage(12, false, { ...range, hold: 'none' })).toBeNull()
	})

	it('jumps to the first or the last page, whatever Wrap around says', () => {
		for (const wrap of [true, false]) {
			const ends: PageRange = { ...range, wrap, hold: 'ends' }
			expect(holdPage(15, false, ends)).toBe(10)
			expect(holdPage(15, true, ends)).toBe(20)
			expect(holdPage(20, true, ends)).toBe(20)
		}
	})

	it('goes back to the WING page if there is one, and forward nowhere without a last page', () => {
		expect(holdPage(15, false, { ...range, wingPage: true, hold: 'ends' })).toBe(WING_PAGE)
		expect(holdPage(15, true, { first: 10, last: null, hold: 'ends' })).toBeNull()
	})

	it('jumps by N pages, stopping at the first and last page even with Wrap around', () => {
		const jump: PageRange = { ...range, wrap: true, hold: { jump: 5 } }
		expect(holdPage(12, true, jump)).toBe(17)
		expect(holdPage(17, true, jump)).toBe(20)
		expect(holdPage(20, true, jump)).toBe(20)
		expect(holdPage(17, false, jump)).toBe(12)
		expect(holdPage(12, false, jump)).toBe(10)
	})

	it('jumps the full N pages forward without a last page, and stops at the WING page going back', () => {
		expect(holdPage(12, true, { first: 10, last: null, hold: { jump: 5 } })).toBe(17)
		const wing: PageRange = { ...range, wingPage: true, hold: { jump: 5 } }
		expect(holdPage(12, false, wing)).toBe(WING_PAGE)
		expect(holdPage(WING_PAGE, false, wing)).toBe(WING_PAGE)
		expect(holdPage(WING_PAGE, true, wing)).toBe(14)
	})

	it('never goes back holding forward from a page before the range, as after the sets changed during the hold', () => {
		const range: PageRange = { first: 41, last: 45, home: 10, wingPage: true, hold: { jump: 5 } }
		expect(holdPage(22, true, range)).toBe(45)
	})
})

describe("Companion's last page, 99", () => {
	const open: PageRange = { first: 95, last: null, wrap: false, hold: { jump: 5 } }

	it('a range without a last page stops at page 99', () => {
		expect(stepPage(99, true, open)).toBe(99)
		expect(stepPage(99, true, { ...open, wrap: true })).toBe(99)
		expect(holdPage(97, true, open)).toBe(99)
		expect(pageButtonDisplay(true, 99, open)).toEqual({ text: '', goes: false })
	})

	it('stays in step with Companion at its last page: a step past it does not land', () => {
		let companionPage = 98
		let now = 0
		let stuck = 0
		const follower = new PageFollower({
			rangeOf: () => ({ first: 98, last: null }),
			changePage: (forward) => {
				companionPage = Math.min(99, Math.max(1, companionPage + (forward ? 1 : -1)))
			},
			onStuck: () => stuck++,
			now: () => now,
			setTimer: () => () => {},
		})
		follower.onDraw(98)
		follower.onViewChanged(0)
		follower.step(true)
		now = 50
		follower.onDraw(99)
		now = 100
		follower.step(true)
		now = 150
		follower.step(false)
		now = 5000
		follower.onDraw(companionPage)
		expect(follower.targetPage).toBe(companionPage)
		expect(stuck).toBe(0)
	})

	it('caps the page settings at 99', () => {
		for (const id of ['startPage', 'compactUserFirstPage', 'compactUserLastPage']) {
			expect(
				CONNECTION_CONFIG_FIELDS.find((f) => f.id === id),
				id,
			).toMatchObject({ max: 99 })
		}
	})

	it('gives no page to a layer past page 99, and says so', () => {
		const config = parseConnectionConfig({ model: 'full', layers: '1-4', startPage: 98 })
		expect([0, 1, 2, 3].map((view) => pageRangeOf(config, view)?.first)).toEqual([98, 99, undefined, undefined])
		expect(setupProblems(config)).toEqual([
			"Layers 3, 4 would go past page 99, Companion's last page, so they have no page.",
		])
	})

	it('reads a stored page setting past 99 as page 99, and says so', () => {
		const config = parseConnectionConfig({ model: 'compact', compactUserFirstPage: 150, compactUserLastPage: 200 })
		expect(config.compactUserPages).toEqual({ first: 99, last: 99 })
		expect(setupProblems(config)).toEqual([
			'"User mode First page" 150 is past page 99, Companion\'s last page, so page 99 is used.',
			'"User mode Last page" 200 is past page 99, Companion\'s last page, so page 99 is used.',
		])
	})

	it('skips a set past page 99, and says so', () => {
		expect(setupProblems(parseConnectionConfig({ model: 'full', sets: '11-15, 95-105', homeLayer: '16' }))).toEqual([
			'Set "95-105" is not a page 1–99 or a range such as 11-15, with or without a name before it, so it is ignored.',
		])
	})
})

describe('how presses are received', () => {
	it('uses native TCP for a new connection', () => {
		expect(parseConnectionConfig(defaultConnectionOptions()).eventSource).toBe('native')
		expect(parseConnectionConfig({}).eventSource).toBe('native')
	})

	it('keeps the OSC Subscription for a connection that chose it', () => {
		expect(parseConnectionConfig({ eventSource: 'osc-subscription' }).eventSource).toBe('osc-subscription')
	})

	it('offers the OSC Subscription only under the advanced settings', () => {
		const field = CONNECTION_CONFIG_FIELDS.find((f) => f.id === 'eventSource')
		expect(field).toMatchObject({ isVisibleExpression: expect.stringContaining('showAdvanced') })
		expect(field && 'choices' in field ? field.choices.map((c) => c.id) : []).toEqual(['native', 'osc-subscription'])
	})
})

describe('toWingColor', () => {
	const PICKER: Array<[number, string]> = [
		[1, '#F2B84A'],
		[2, '#F0DE50'],
		[3, '#62C0FA'],
		[4, '#3E80F6'],
		[5, '#4A64C8'],
		[6, '#5A40F6'],
		[7, '#9640F0'],
		[8, '#E64CF0'],
		[9, '#CC3848'],
		[10, '#EA6848'],
		[11, '#EC8080'],
		[12, '#B27038'],
		[13, '#A6CA44'],
		[14, '#52AC52'],
		[15, '#78E4AA'],
		[16, '#62CCCE'],
		[17, '#707070'],
		[18, '#E0E0E0'],
	]

	it.each(PICKER)('maps the picker colour of col %i to itself', (index, hex) => {
		expect(toWingColor(hex)).toEqual({ index, on: true })
	})

	it('maps white and near-white to the light grey col 18', () => {
		expect(toWingColor('#ffffff')).toEqual({ index: 18, on: true })
		expect(toWingColor('#f0f0f0')).toEqual({ index: 18, on: true })
		expect(toWingColor('#c0c0c0')).toEqual({ index: 18, on: true })
		expect(toWingColor('#fff8f0')).toEqual({ index: 18, on: true })
	})

	it('maps mid and dark greys to the grey col 17', () => {
		expect(toWingColor('#808080')).toEqual({ index: 17, on: true })
		expect(toWingColor('#606060')).toEqual({ index: 17, on: true })
		expect(toWingColor('#303030')).toEqual({ index: 17, on: true })
	})

	it('maps low-saturation colours to grey rather than to a hue', () => {
		expect(toWingColor('#c8b4b4')).toEqual({ index: 18, on: true })
		expect(toWingColor('#6a7078')).toEqual({ index: 17, on: true })
	})

	it("maps Companion's common colours by hue", () => {
		expect(toWingColor('#ff0000')).toEqual({ index: 9, on: true }) // red
		expect(toWingColor('#00ff00')).toEqual({ index: 14, on: true }) // green
		expect(toWingColor('#00cc00')).toEqual({ index: 14, on: true }) // green
		expect(toWingColor('#0000ff')).toEqual({ index: 6, on: true }) // blue: the picker's blue-violet is nearest
		expect(toWingColor('#ffff00')).toEqual({ index: 2, on: true }) // yellow
		expect(toWingColor('#ff8000')).toEqual({ index: 1, on: true }) // orange: amber
		expect(toWingColor('#8000ff')).toEqual({ index: 7, on: true }) // purple
		expect(toWingColor('#ff00ff')).toEqual({ index: 8, on: true }) // magenta
		expect(toWingColor('#00ffff')).toEqual({ index: 16, on: true }) // cyan: turquoise
	})

	it('maps a dim saturated colour by hue, not to grey or brown', () => {
		expect(toWingColor('#800000')).toEqual({ index: 9, on: true })
		expect(toWingColor('#400000')).toEqual({ index: 9, on: true })
	})

	it('maps black (or no colour) to the neutral col 18 with the LED off, so no old colour stays on the display', () => {
		expect(toWingColor('#000000')).toEqual({ index: 18, on: false })
		expect(toWingColor('#0a0a0a')).toEqual({ index: 18, on: false })
		expect(toWingColor(undefined)).toEqual({ index: 18, on: false })
	})
})

describe('isUsedDisplay', () => {
	it('counts blank text on black as empty', () => {
		expect(isUsedDisplay({ text: '', color: '#000000' })).toBe(false)
		expect(isUsedDisplay({ text: '   ', color: '#000000' })).toBe(false)
		expect(isUsedDisplay({ text: undefined, color: undefined })).toBe(false)
	})

	it('counts any text, or any colour but black, as used', () => {
		expect(isUsedDisplay({ text: 'Go', color: '#000000' })).toBe(true)
		expect(isUsedDisplay({ text: '', color: '#010000' })).toBe(true)
		expect(isUsedDisplay({ text: undefined, color: '#00ff00' })).toBe(true)
	})
})

describe('page buttons with a home page before the first page', () => {
	const set = { first: 21, last: 25, wrap: false, home: 10, set: 'SET 2' }
	const withWing = { ...set, wingPage: true }

	it('never steps home: back from the WING page stays, or wraps round to the last page', () => {
		expect(stepPage(21, false, withWing)).toBe(WING_PAGE)
		expect(stepPage(WING_PAGE, false, withWing)).toBe(WING_PAGE)
		expect(stepPage(WING_PAGE, false, { ...withWing, wrap: true })).toBe(25)
		expect(stepPage(10, true, withWing)).toBe(WING_PAGE)
	})

	it('without the WING page, back from the first page stays, or wraps round to the last page', () => {
		expect(stepPage(21, false, set)).toBe(21)
		expect(stepPage(21, false, { ...set, wrap: true })).toBe(25)
		expect(stepPage(10, true, set)).toBe(21)
	})

	it('does not step onto a home page just before the first page', () => {
		expect(stepPage(21, false, { ...set, home: 20 })).toBe(21)
		expect(stepPage(21, false, { ...set, home: 20, wrap: true })).toBe(25)
	})

	it('labels back HOLD HOME where holding it goes home, and names the set on home', () => {
		expect(pageButtonDisplay(false, WING_PAGE, withWing)).toEqual({ text: 'HOLD HOME', goes: true })
		expect(pageButtonDisplay(false, WING_PAGE, { ...withWing, wrap: true })).toEqual({ text: 'HOLD HOME', goes: true })
		expect(pageButtonDisplay(false, 21, withWing)).toEqual({ text: '< WING', goes: true })
		expect(pageButtonDisplay(false, 21, set)).toEqual({ text: 'HOLD HOME', goes: true })
		expect(pageButtonDisplay(false, 22, set)).toEqual({ text: '< PAGE 1', goes: true })
		expect(pageButtonDisplay(true, 25, { ...withWing, wrap: true })).toEqual({ text: 'WING >', goes: true })
		expect(pageButtonDisplay(true, 10, set)).toEqual({ text: 'SET 2 >', goes: true })
		expect(pageButtonDisplay(false, 10, set)).toEqual({ text: '', goes: false })
	})

	it("names a named set on home, cut to fit the WING's 16-character label", () => {
		expect(pageButtonDisplay(true, 10, { ...set, set: 'Opener' })).toEqual({ text: 'Opener >', goes: true })
		expect(pageButtonDisplay(true, 10, { ...set, set: 'The Second Half Encore' })).toEqual({
			text: 'The Second Hal >',
			goes: true,
		})
		expect(pageButtonDisplay(true, 10, { ...set, set: 'Encore Number  Two' })).toEqual({
			text: 'Encore Number >',
			goes: true,
		})
	})

	it('names the set on a step that enters it from the WING page', () => {
		expect(pageButtonDisplay(true, WING_PAGE, { ...withWing, set: 'Opener' })).toEqual({ text: 'Opener >', goes: true })
		expect(pageButtonDisplay(true, WING_PAGE, withWing)).toEqual({ text: 'SET 2 >', goes: true })
		expect(pageButtonDisplay(false, WING_PAGE, { ...withWing, home: undefined, wrap: true, set: 'Opener' })).toEqual({
			text: '< Opener',
			goes: true,
		})
	})

	it('keeps page numbers on steps inside the set, and hides edge arrows without wrap', () => {
		expect(pageButtonDisplay(false, 23, withWing)).toEqual({ text: '< PAGE 2', goes: true })
		expect(pageButtonDisplay(true, 23, withWing)).toEqual({ text: 'PAGE 4 >', goes: true })
		expect(pageButtonDisplay(true, 25, withWing)).toEqual({ text: '', goes: false })
		expect(pageButtonDisplay(false, WING_PAGE, withWing)).toEqual({ text: 'HOLD HOME', goes: true })
	})

	it('without sets, labels the step from the WING page with its page number', () => {
		expect(pageButtonDisplay(true, WING_PAGE, { first: 21, last: 25, wingPage: true, home: 10 })).toEqual({
			text: 'PAGE 1 >',
			goes: true,
		})
	})

	it('names User mode on home without sets', () => {
		expect(pageButtonDisplay(true, 10, { first: 21, last: 25, home: 10 })).toEqual({ text: 'USER >', goes: true })
	})

	it('holds back home only from the WING page, whatever the hold setting', () => {
		for (const hold of ['none', 'ends', { jump: 1 }, { jump: 5 }] as const) {
			expect(holdPage(WING_PAGE, false, { ...withWing, hold })).toBe(10)
		}
	})

	it('without the WING page, holds back home only from the first page', () => {
		expect(holdPage(21, false, { ...set, hold: 'none' })).toBe(10)
		expect(holdPage(21, false, { ...set, hold: { jump: 2 } })).toBe(10)
	})

	it('holds back elsewhere as without a home page, never home', () => {
		expect(holdPage(24, false, { ...set, hold: 'ends' })).toBe(21)
		expect(holdPage(24, false, { ...withWing, hold: 'ends' })).toBe(WING_PAGE)
		expect(holdPage(24, false, { ...set, hold: { jump: 2 } })).toBe(22)
		expect(holdPage(22, false, { ...set, hold: { jump: 2 } })).toBe(21)
		expect(holdPage(22, false, { ...withWing, hold: { jump: 5 } })).toBe(WING_PAGE)
		expect(holdPage(21, false, { ...withWing, hold: { jump: 1 } })).toBe(WING_PAGE)
		expect(holdPage(24, false, { ...set, hold: 'none' })).toBeNull()
	})

	it('holds forward from home as from before the first page', () => {
		expect(holdPage(10, true, { ...set, hold: 'ends' })).toBe(25)
		expect(holdPage(10, true, { ...set, hold: { jump: 2 } })).toBe(22)
		expect(holdPage(10, true, { ...withWing, hold: { jump: 1 } })).toBe(WING_PAGE)
	})
})

describe('pageButtonDisplay', () => {
	const five = { first: 10, last: 14 }
	const unlimited = { first: 3, last: null }

	it("shows the page each button goes to, counted from the mode's first page", () => {
		expect(pageButtonDisplay(false, 12, five)).toEqual({ text: '< PAGE 2', goes: true })
		expect(pageButtonDisplay(true, 12, five)).toEqual({ text: 'PAGE 4 >', goes: true })
	})

	it('wraps with a last page: before the first is the last, past the last is the first', () => {
		expect(pageButtonDisplay(false, 10, five)).toEqual({ text: '< PAGE 5', goes: true })
		expect(pageButtonDisplay(true, 14, five)).toEqual({ text: 'PAGE 1 >', goes: true })
	})

	it('without a limit, goes on forward, and nowhere before the first page', () => {
		expect(pageButtonDisplay(true, 3, unlimited)).toEqual({ text: 'PAGE 2 >', goes: true })
		expect(pageButtonDisplay(true, 98, unlimited)).toEqual({ text: 'PAGE 97 >', goes: true })
		expect(pageButtonDisplay(false, 3, unlimited)).toEqual({ text: '', goes: false })
		expect(pageButtonDisplay(false, 4, unlimited)).toEqual({ text: '< PAGE 1', goes: true })
	})

	it('goes nowhere in a range of one page (a last page before the first counts as one), with an empty label', () => {
		expect(pageButtonDisplay(false, 5, { first: 5, last: 2 })).toEqual({ text: '', goes: false })
		expect(pageButtonDisplay(true, 5, { first: 5, last: 5 })).toEqual({ text: '', goes: false })
	})

	it('without wrapping, stops at the first and last page with an empty label', () => {
		const noWrap = { first: 10, last: 14, wrap: false }
		expect(pageButtonDisplay(false, 10, noWrap)).toEqual({ text: '', goes: false })
		expect(pageButtonDisplay(true, 10, noWrap)).toEqual({ text: 'PAGE 2 >', goes: true })
		expect(pageButtonDisplay(true, 14, noWrap)).toEqual({ text: '', goes: false })
		expect(pageButtonDisplay(false, 14, noWrap)).toEqual({ text: '< PAGE 4', goes: true })
		expect(pageButtonDisplay(true, 50, { first: 3, last: null, wrap: false })).toEqual({
			text: 'PAGE 49 >',
			goes: true,
		})
	})

	describe('with a WING page before the first page', () => {
		const wing = (range: PageRange) => ({ ...range, wingPage: true })

		it('goes to page 1 from the WING page, and back to the WING page from page 1', () => {
			expect(pageButtonDisplay(true, WING_PAGE, wing({ first: 10, last: 14, wrap: false }))).toEqual({
				text: 'PAGE 1 >',
				goes: true,
			})
			expect(pageButtonDisplay(false, 10, wing({ first: 10, last: 14 }))).toEqual({
				text: '< WING',
				goes: true,
			})
			expect(pageButtonDisplay(false, 11, wing({ first: 10, last: 14 }))).toEqual({
				text: '< PAGE 1',
				goes: true,
			})
		})

		it('wraps through the WING page with a last page: past the last page is the WING page, before it the last', () => {
			expect(pageButtonDisplay(true, 14, wing({ first: 10, last: 14 }))).toEqual({
				text: 'WING >',
				goes: true,
			})
			expect(pageButtonDisplay(false, WING_PAGE, wing({ first: 10, last: 14 }))).toEqual({
				text: '< PAGE 5',
				goes: true,
			})
		})

		it('goes nowhere before the WING page without a last page or without wrapping', () => {
			expect(pageButtonDisplay(false, WING_PAGE, wing({ first: 3, last: null }))).toEqual({
				text: '',
				goes: false,
			})
			expect(pageButtonDisplay(false, WING_PAGE, wing({ first: 3, last: 5, wrap: false }))).toEqual({
				text: '',
				goes: false,
			})
			expect(pageButtonDisplay(true, 5, wing({ first: 3, last: 5, wrap: false }))).toEqual({
				text: '',
				goes: false,
			})
		})

		it('steps between the WING page and the only page of a one-page range', () => {
			expect(stepPage(5, true, wing({ first: 5, last: 5 }))).toBe(WING_PAGE)
			expect(stepPage(WING_PAGE, true, wing({ first: 5, last: 5 }))).toBe(5)
			expect(stepPage(WING_PAGE, false, wing({ first: 5, last: 5 }))).toBe(5)
		})
	})

	it('fits a WING label', () => {
		expect(pageButtonDisplay(true, 1, { first: 1, last: null }).text.length).toBeLessThanOrEqual(16)
		expect(pageButtonDisplay(false, 1, { first: 1, last: 99 }).text).toBe('< PAGE 99')
	})
})

describe('column settings', () => {
	it('tells the column-wide settings from those of one control', () => {
		expect(isColumnWide('col')).toBe(true)
		expect(isColumnWide('led')).toBe(true)
		expect(isColumnWide('bu/name')).toBe(false)
		expect(parsePartSetting('enc/mode')).toEqual({ part: 'enc', key: 'mode' })
		expect(parsePartSetting('bd/name')).toEqual({ part: 'bd', key: 'name' })
	})

	it('compares modes and names as text, colour and LED as numbers', () => {
		expect(sameValue('bu/name', 'Go', 'Go')).toBe(true)
		expect(sameValue('bu/name', 'GO', 'Go')).toBe(false)
		expect(sameValue('col', '9.0', '9')).toBe(true)
		expect(sameValue('col', '3', '9')).toBe(false)
		expect(sameValue('led', 'ON', '1')).toBe(true)
		expect(sameValue('led', 'off', '1')).toBe(false)
		expect(sameValue('led', '2', '1')).toBe(true)
		expect(sameValue('led', '0', '1')).toBe(false)
	})

	it('counts a colour or LED in a form it does not know as unchanged', () => {
		expect(sameValue('col', 'Red', '9')).toBe(true)
		expect(sameValue('led', 'blink', '0')).toBe(true)
	})

	it('lights a column from the upper button, else the lower button, else the encoder', () => {
		expect(colorSource(['enc', 'bu', 'bd'])).toBe('bu')
		expect(colorSource(['enc', 'bd'])).toBe('bd')
		expect(colorSource(['enc'])).toBe('enc')
		expect(colorSource([])).toBeUndefined()
	})

	it('names the controls whose own settings changed, or every control for the colour or LED', () => {
		expect(changedParts(['enc', 'bu', 'bd'], ['bu/name', 'bd/mode'])).toEqual(['bu', 'bd'])
		expect(changedParts(['enc', 'bu'], ['led'])).toEqual(['enc', 'bu'])
		expect(changedParts(['bu'], ['enc/mode'])).toEqual([])
	})
})

describe('parseLayerList', () => {
	it('reads layers and ranges, sorted and without duplicates', () => {
		expect(parseLayerList('9, 1-4 2')).toEqual({ layers: ['1', '2', '3', '4', '9'], ignored: [] })
		expect(parseLayerList(' 3 - 5 ')).toEqual({ layers: ['3', '4', '5'], ignored: [] })
		expect(parseLayerList('')).toEqual({ layers: [], ignored: [] })
	})

	it('returns what it cannot read as typed', () => {
		expect(parseLayerList('1, 17, x, 5-2, 0, 2-3-4')).toEqual({
			layers: ['1'],
			ignored: ['17', 'x', '5-2', '0', '2-3-4'],
		})
	})

	it('reads a range typed with an en dash or an em dash, with or without spaces', () => {
		for (const dash of ['–', '—']) {
			expect(parseLayerList(`1 ${dash} 4`).layers).toEqual(['1', '2', '3', '4'])
			expect(parseLayerList(`1${dash}4`).layers).toEqual(['1', '2', '3', '4'])
			expect(parseSetList(`11 ${dash} 15, 21${dash}25`).sets).toEqual([
				{ first: 11, last: 15 },
				{ first: 21, last: 25 },
			])
		}
	})
})

describe('parseSetList', () => {
	it('reads blocks of pages and single pages, in the order typed', () => {
		expect(parseSetList('11-15, 21-25, 31 - 35, 40')).toEqual({
			sets: [
				{ first: 11, last: 15 },
				{ first: 21, last: 25 },
				{ first: 31, last: 35 },
				{ first: 40, last: 40 },
			],
			ignored: [],
		})
		expect(parseSetList('')).toEqual({ sets: [], ignored: [] })
	})

	it('reads a name before the pages: everything before the last page or range', () => {
		expect(parseSetList('Opener 11-15, Headliner 21 – 25,Part 2 31—35 , Encore 40, 50')).toEqual({
			sets: [
				{ name: 'Opener', first: 11, last: 15 },
				{ name: 'Headliner', first: 21, last: 25 },
				{ name: 'Part 2', first: 31, last: 35 },
				{ name: 'Encore', first: 40, last: 40 },
				{ first: 50, last: 50 },
			],
			ignored: [],
		})
	})

	it('skips a named set it cannot read, naming the whole entry, and one whose name is only numbers', () => {
		expect(
			parseSetList('Opener, Headliner 0-3, Encore 25-21, 11-15 21-25, 1-2-3, Opener 11-15, Headliner 14-18'),
		).toEqual({
			sets: [{ name: 'Opener', first: 11, last: 15 }],
			ignored: [
				{ set: 'Opener', reason: 'unreadable' },
				{ set: 'Headliner 0-3', reason: 'unreadable' },
				{ set: 'Encore 25-21', reason: 'unreadable' },
				{ set: '11-15 21-25', reason: 'unreadable' },
				{ set: '1-2-3', reason: 'unreadable' },
				{ set: 'Headliner 14-18', reason: 'overlaps', other: 'Opener 11-15' },
			],
		})
	})

	it.each(['11-15; 21-25', '11-15 / 21-25', '11; 21-25', 'Opener 11-15 Headliner 21-25'])(
		'skips an entry that holds two blocks of pages: %s',
		(entry) => {
			expect(parseSetList(`${entry}, 31`)).toEqual({
				sets: [{ first: 31, last: 31 }],
				ignored: [{ set: entry, reason: 'unreadable' }],
			})
		},
	)

	it.each(['#1', '2.', '1)', 'Act 2', 'Part 1/2', '24/7', '24-7 Band', 'Tour 2026-27', 'AC/DC'])(
		'reads %s as a name',
		(name) => {
			expect(parseSetList(`${name} 11-15`)).toEqual({ sets: [{ name, first: 11, last: 15 }], ignored: [] })
		},
	)

	it('skips a set it cannot read, and a set that overlaps an earlier one, saying why', () => {
		expect(parseSetList('abc, 25-21, 11-15, 0-3, 14-18, 21-25, 25')).toEqual({
			sets: [
				{ first: 11, last: 15 },
				{ first: 21, last: 25 },
			],
			ignored: [
				{ set: 'abc', reason: 'unreadable' },
				{ set: '25-21', reason: 'unreadable' },
				{ set: '0-3', reason: 'unreadable' },
				{ set: '14-18', reason: 'overlaps', other: '11-15' },
				{ set: '25', reason: 'overlaps', other: '21-25' },
			],
		})
	})
})

describe('toWingName', () => {
	it('makes one line of at most 16 characters', () => {
		expect(toWingName('Line one\nline two is long')).toBe('Line one line tw')
		expect(toWingName(undefined)).toBe('')
		expect(toWingName('EG\\nSOLO')).toBe('EG SOLO')
	})

	it('does not end a cut label with a space', () => {
		expect(toWingName('Play cue number 12')).toBe('Play cue number')
	})

	it('spells out what the WING cannot show', () => {
		expect(toWingName('Gäste')).toBe('Gaeste')
		expect(toWingName('Ärzte')).toBe('Aerzte')
		expect(toWingName('GRÜN')).toBe('GRUEN')
		expect(toWingName('Straße')).toBe('Strasse')
		expect(toWingName('Café Señor')).toBe('Cafe Senor')
		expect(toWingName('Gäste'.normalize('NFD'))).toBe('Gaeste')
		expect(toWingName('Song 1 – „Intro“')).toBe('Song 1 - "Intro"')
		expect(toWingName('Next ▶')).toBe('Next >')
	})

	it('leaves out characters that have no spelling', () => {
		expect(toWingName('🎤 Mic 1')).toBe('Mic 1')
		expect(toWingName('🎤')).toBe('')
	})

	it('cuts after spelling out, as a name holds 16 bytes', () => {
		expect(toWingName('Begrüssung Gäste')).toBe('Begruessung Gaes')
	})
})

describe('ControlInputDecoder', () => {
	it('turns 127/0 into down/up and ignores repeats', () => {
		const d = new ControlInputDecoder(() => {})
		const p = '/$ctl/user/U1/1/bu/val'
		expect(d.decode(p, 127)).toMatchObject({ type: 'down', ref: { bankId: 'U1', column: 1, part: 'bu' } })
		expect(d.decode(p, 127)).toBeNull()
		expect(d.heldControls()).toHaveLength(1)
		expect(d.decode(p, 0)).toMatchObject({ type: 'up' })
		expect(d.decode('/$ctl/user/U1/1/bu/name', 1)).toBeNull()
	})

	it("takes the plugin's lit value neither for a press nor for a release", () => {
		const d = new ControlInputDecoder(() => {})
		const p = '/$ctl/user/U1/1/bu/val'
		expect(d.decode(p, BUTTON_LIT_VALUE)).toBeNull()
		expect(d.decode(p, 127)).toMatchObject({ type: 'down' })
		expect(d.decode(p, BUTTON_LIT_VALUE)).toBeNull()
		expect(d.decode(p, 0)).toMatchObject({ type: 'up' })
	})

	it('turns encoder values into deltas and re-centres near the ends', () => {
		const recentre = vi.fn()
		const d = new ControlInputDecoder(recentre)
		const p = '/$ctl/user/1/1/enc/val'
		d.setEncoderValue(p, 64)
		expect(d.decode(p, 67)).toMatchObject({ type: 'rotate', delta: 3 })
		expect(d.decode(p, 65)).toMatchObject({ type: 'rotate', delta: -2 })
		expect(d.decode(p, 10)).toMatchObject({ type: 'rotate', delta: -55 })
		expect(recentre).toHaveBeenCalledWith(p)
		expect(d.decode(p, 66)).toMatchObject({ type: 'rotate', delta: 2 }) // after the re-centre landed
		expect(d.decode(p, 68)).toMatchObject({ type: 'rotate', delta: 2 })
	})

	it('reads turns right while a re-centre is still on its way', () => {
		const d = new ControlInputDecoder(() => {})
		const p = '/$ctl/user/1/1/enc/val'
		d.setEncoderValue(p, 109)
		expect(d.decode(p, 111)).toMatchObject({ delta: 2 }) // at the edge: re-centre sent
		expect(d.decode(p, 113)).toMatchObject({ delta: 2 }) // the console had not applied it yet
		expect(d.decode(p, 64)).toBeNull() // the re-centre itself, if the console reports it
		expect(d.decode(p, 65)).toMatchObject({ delta: 1 })
		expect(d.decode(p, 62)).toMatchObject({ delta: -3 })
	})
})

describe('parseConnectionConfig', () => {
	it('fills defaults and rejects bad values', () => {
		expect(parseConnectionConfig({ address: ' 10.0.0.2 ', midiChannel: 40, eventSource: 'nope' })).toMatchObject({
			address: '10.0.0.2',
			midiChannel: 16,
			eventSource: 'native',
			oscPort: 2223,
			restoreOnClose: true,
		})
	})

	it('rounds a whole-number setting typed with a fraction, which Companion lets through', () => {
		expect(
			parseConnectionConfig({ startPage: 10.5, midiChannel: 2.4, compactHoldPages: 2.5, compactUserLastPage: 14.6 }),
		).toMatchObject({
			startPage: 11,
			midiChannel: 2,
			compactHoldPages: 3,
			compactUserPages: { first: 11, last: 15 },
		})
	})

	it('reads the typed layers of a WING: numbers, ranges, commas and spaces, sorted and without duplicates', () => {
		for (const model of ['full', 'rack']) {
			expect(parseConnectionConfig({ model, layers: '9, 1-4' }).views).toEqual(['1', '2', '3', '4', '9'])
			expect(parseConnectionConfig({ model, layers: '16 2,2  3-3,,1-2' }).views).toEqual(['1', '2', '3', '16'])
			expect(parseConnectionConfig({ model, layers: ' 4 - 6 ' }).views).toEqual(['4', '5', '6'])
		}
	})

	it('skips invalid parts of the layer list, names them, and uses the rest', () => {
		const config = parseConnectionConfig({ layers: '1, 17, abc, 4-1, 0, 2-20, 3' })
		expect(config.views).toEqual(['1', '3'])
		expect(config.ignoredLayers).toEqual(['17', 'abc', '4-1', '0', '2-20'])
		expect(parseConnectionConfig({ layers: '1-2' }).ignoredLayers).toEqual([])
	})

	it('uses layer 1 when no layer list is stored, and nothing when the list is empty', () => {
		expect(parseConnectionConfig({}).views).toEqual(['1'])
		expect(parseConnectionConfig({ layers: '' }).views).toEqual([])
		expect(parseConnectionConfig({ layers: ' , ' }).views).toEqual([])
		expect(parseConnectionConfig({ layers: 5 }).views).toEqual(['1'])
	})

	it('ignores the old layer checkboxes and the Compact checkboxes on a WING', () => {
		expect(parseConnectionConfig({ layers: '2', layer9: true, compactUser: true }).views).toEqual(['2'])
	})

	it('always uses User mode on a Compact, and ignores a typed layer list there', () => {
		expect(parseConnectionConfig({ model: 'compact' }).views).toEqual(['U'])
		expect(parseConnectionConfig({ model: 'compact', layers: '1-4' }).views).toEqual(['U'])
		expect(parseConnectionConfig({ model: 'compact', layers: '1-4, abc' }).ignoredLayers).toEqual([])
	})

	it('loads a Compact connection saved with User mode unticked and DCA and Main/Matrix ticked as User mode only', () => {
		const config = parseConnectionConfig({
			model: 'compact',
			compactUser: false,
			compactUserFirstPage: 4,
			compactUserLastPage: 6,
			compactDca: true,
			compactDcaFirstPage: 20,
			compactDcaLastPage: 0,
			compactMain: true,
			compactMainFirstPage: 30,
			compactMainLastPage: 0,
			compactWingPage: false,
		})
		expect(config.views).toEqual(['U'])
		expect(pageRangeOf(config, 0)).toEqual({ first: 4, last: 6, wrap: false, hold: 'ends' })
		expect(setupProblems(config)).toEqual([])
		expect(settingsBlockingSave({ ...defaultConnectionOptions(), compactUser: false, compactDca: true })).toEqual([])
	})

	it("with Sets, shows the n-th layer on the current set's n-th page, and leaves extra layers without a page", () => {
		const config = parseConnectionConfig({ model: 'full', layers: '1-4, 9', sets: '21-25, 31-33, 41-47', startPage: 5 })
		expect(config.sets).toEqual([
			{ first: 21, last: 25 },
			{ first: 31, last: 33 },
			{ first: 41, last: 47 },
		])
		const pages = (set: number) => [0, 1, 2, 3, 4].map((view) => pageRangeOf(config, view, set)?.first)
		expect(pages(0)).toEqual([21, 22, 23, 24, 25])
		expect(pages(1)).toEqual([31, 32, 33, undefined, undefined])
		expect(pages(2)).toEqual([41, 42, 43, 44, 45])
		expect(pageRangeOf(config, 2, 0)).toEqual({ first: 23, last: 23 })
		// Before any set is entered, the first set is current
		expect(pageRangeOf(config, 4)).toEqual({ first: 25, last: 25 })
	})

	it('keeps the unreadable and overlapping sets aside, and uses First page without sets', () => {
		const config = parseConnectionConfig({ layers: '1-2', sets: 'abc, 11-15, 14-18', startPage: 5 })
		expect(config.sets).toEqual([{ first: 11, last: 15 }])
		expect(config.ignoredSets.map((a) => a.set)).toEqual(['abc', '14-18'])
		expect(parseConnectionConfig({}).sets).toEqual([])
		expect(defaultConnectionOptions().sets).toBe('')
		const noSets = parseConnectionConfig({ layers: '1-2', sets: '', startPage: 5 })
		expect(pageRangeOf(noSets, 1, 0)).toEqual({ first: 6, last: 6 })
	})

	it('reads the Home layer, empty by default, and ignores a stored Home page', () => {
		expect(defaultConnectionOptions()).toMatchObject({ homeLayer: '' })
		expect(defaultConnectionOptions()).not.toHaveProperty('homePage')
		expect(parseConnectionConfig(defaultConnectionOptions())).toMatchObject({ homeLayer: null })
		expect(parseConnectionConfig({ homePage: '10', homeLayer: '16' })).not.toHaveProperty('homePage')
		for (const bad of ['abc', '0', '17', '1-2']) expect(parseConnectionConfig({ homeLayer: bad }).homeLayer).toBe(null)
		expect(parseConnectionConfig({ model: 'compact', homeLayer: '5' }).homeLayer).toBe(null)
	})

	it("makes the Home layer one more view after the chosen layers, always on the set menu, at the current set's first page", () => {
		const config = parseConnectionConfig({
			layers: '1-3',
			homeLayer: '8',
			homePage: '10',
			sets: 'Opener 21-23, Headliner 31-33',
		})
		expect(config.views).toEqual(['1', '2', '3'])
		expect(homeViewOf(config)).toBe(3)
		expect(pageRangeOf(config, 3, 0)).toEqual({ first: 21, last: 21, home: MENU_PAGE, homeOnly: true })
		expect(pageRangeOf(config, 3, 1)).toEqual({ first: 31, last: 31, home: MENU_PAGE, homeOnly: true })
		expect(pageRangeOf(config, 2, 1)).toEqual({ first: 33, last: 33 })
		expect(pageRangeOf(parseConnectionConfig({ layers: '1-3', homeLayer: '8' }), 3)).toBe(undefined)
		expect(homeViewOf(parseConnectionConfig({ layers: '1-3' }))).toBe(undefined)
	})

	it("on a Compact, gives User mode the current set's pages and the set menu as home", () => {
		const config = parseConnectionConfig({
			model: 'compact',
			compactWrap: false,
			compactWingPage: true,
			sets: 'Opener 11-15, Headliner 21-25, Encore 40',
			homePage: '10',
		})
		expect(config.views).toEqual(['U'])
		expect(pageRangeOf(config, 0, 0)).toMatchObject({ first: 11, last: 15, home: MENU_PAGE, set: 'Opener' })
		expect(pageRangeOf(config, 0, 2)).toMatchObject({ first: 40, last: 40, home: MENU_PAGE, set: 'Encore' })
		const noSets = parseConnectionConfig({
			model: 'compact',
			compactUserFirstPage: 3,
			compactUserLastPage: 4,
			homePage: '1',
		})
		expect(pageRangeOf(noSets, 0)?.home).toBe(undefined)
	})

	it('drops the Home layer from Layers, and notes that it did', () => {
		const config = parseConnectionConfig({ layers: '1-4', homeLayer: '2' })
		expect(config.views).toEqual(['1', '3', '4'])
		expect(config.homeLayer).toBe('2')
		expect(config.homeLayerInLayers).toBe(true)
		expect(parseConnectionConfig({ layers: '1-4', homeLayer: '5' }).homeLayerInLayers).toBe(false)
	})

	it('locks each WING and Rack layer to one page, from the first page on', () => {
		const config = parseConnectionConfig({ model: 'rack', layers: '3, 7', startPage: 20, compactUserLastPage: 30 })
		expect([0, 1].map((i) => pageRangeOf(config, i))).toEqual([
			{ first: 20, last: 20 },
			{ first: 21, last: 21 },
		])
	})

	it.each([null, ''])(
		"reads the Compact's Last page stored as %j as missing, not as 0 (no limit)",
		(compactUserLastPage) => {
			const stored = { ...defaultConnectionOptions(), model: 'compact', compactUserLastPage }
			expect(settingsBlockingSave(stored as OptionsObject)).toEqual(['compactUserLastPage'])
			expect(parseConnectionConfig(stored as OptionsObject).compactUserPages).toEqual({ first: 11, last: 15 })
		},
	)

	it('uses the top page buttons and the 2 wide grid on a Compact by default, and drops a saved 4 × 4', () => {
		const defaults = parseConnectionConfig({ model: 'compact' })
		expect(defaults.compactPageButtons).toBe('top')
		// Added by hand, discovered, and stored without the field (an earlier version): Top in each case
		expect(defaultConnectionOptions().compactPageButtons).toBe('top')
		const discovered = discoveredConnection(parseInfoReply('WING,10.0.0.5,FOH,wing-compact,S1,3.1.1')!)
		expect(discovered.config.compactPageButtons).toBe('top')
		expect(parseConnectionConfig({ model: 'compact', compactPageButtons: 'bottom' }).compactPageButtons).toBe('bottom')
		expect(defaults.compactGrid).toBe('2x8')
		expect(parseConnectionConfig({ model: 'compact', compactGrid: '4x4' }).compactGrid).toBe('2x8')
		expect(parseConnectionConfig({ model: 'compact', compactPageButtons: 'none' }).compactPageButtons).toBe('none')
		expect(parseConnectionConfig({ model: 'compact', compactPageButtons: 'left' }).compactPageButtons).toBe('top')
		const grid = CONNECTION_CONFIG_FIELDS.find((f) => f.id === 'compactGrid')
		expect(grid?.type === 'dropdown' && grid.choices.map((c) => c.id)).toEqual(['2x8', '8x2'])
	})

	it("gives the Compact's User mode its first and last page, 0 meaning no limit", () => {
		const config = parseConnectionConfig({
			model: 'compact',
			compactUserFirstPage: 4,
			compactUserLastPage: 6,
			compactWrap: true,
			compactWingPage: false,
			startPage: 50,
		})
		expect(config.views).toEqual(['U'])
		expect(pageRangeOf(config, 0)).toEqual({ first: 4, last: 6, wrap: true, hold: 'ends' })
		const open = parseConnectionConfig({ model: 'compact', compactUserFirstPage: 5, compactUserLastPage: 0 })
		expect(pageRangeOf(open, 0)).toMatchObject({ first: 5, last: null })
		expect(pageRangeOf(parseConnectionConfig({ model: 'compact' }), 0)).toEqual({
			first: 11,
			last: 15,
			wrap: false,
			hold: 'ends',
			wingPage: true,
		})
	})

	it('stops the Compact page buttons at the first and last page unless Wrap around is ticked', () => {
		expect(defaultConnectionOptions().compactWrap).toBe(false)
		const discovered = discoveredConnection(parseInfoReply('WING,10.0.0.5,FOH,wing-compact,S1,3.1.1')!)
		expect(discovered.config.compactWrap).toBe(false)
		expect(parseConnectionConfig({ model: 'compact' }).compactWrap).toBe(false)
		const config = parseConnectionConfig({
			model: 'compact',
			compactUserFirstPage: 1,
			compactUserLastPage: 4,
			compactWrap: true,
			compactWingPage: false,
		})
		expect(config.compactWrap).toBe(true)
		expect(pageRangeOf(config, 0)).toEqual({ first: 1, last: 4, wrap: true, hold: 'ends' })
		expect(CONNECTION_CONFIG_FIELDS.find((f) => f.id === 'compactWrap')).toMatchObject({
			type: 'checkbox',
			label: 'Wrap around',
			default: false,
		})
	})

	it('takes over every Compact button in User mode unless Take over only used buttons is ticked', () => {
		expect(defaultConnectionOptions().compactOnlyUsed).toBe(false)
		const discovered = discoveredConnection(parseInfoReply('WING,10.0.0.5,FOH,wing-compact,S1,3.1.1')!)
		expect(discovered.config.compactOnlyUsed).toBe(false)
		// Stored by an earlier version, without the field: every button, as before
		expect(parseConnectionConfig({ model: 'compact' }).compactOnlyUsed).toBe(false)
		expect(parseConnectionConfig({ model: 'compact', compactOnlyUsed: true }).compactOnlyUsed).toBe(true)
		expect(CONNECTION_CONFIG_FIELDS.find((f) => f.id === 'compactOnlyUsed')).toMatchObject({
			type: 'checkbox',
			label: 'Take over only used buttons',
			default: false,
		})
	})

	it("starts the Compact's User mode on a WING page with Start on the WING's own buttons, if there are page buttons", () => {
		expect(defaultConnectionOptions().compactWingPage).toBe(true)
		const discovered = discoveredConnection(parseInfoReply('WING,10.0.0.5,FOH,wing-compact,S1,3.1.1')!)
		expect(discovered.config.compactWingPage).toBe(true)
		const config = parseConnectionConfig({ model: 'compact' })
		expect(config.compactWingPage).toBe(true)
		expect(pageRangeOf(config, 0)?.wingPage).toBe(true)
		const off = parseConnectionConfig({ model: 'compact', compactWingPage: false })
		expect(pageRangeOf(off, 0)?.wingPage).toBeFalsy()
		const none = parseConnectionConfig({ model: 'compact', compactWingPage: true, compactPageButtons: 'none' })
		expect(pageRangeOf(none, 0)?.wingPage).toBeFalsy()
		expect(pageRangeOf(parseConnectionConfig({ model: 'full', compactWingPage: true }), 0)?.wingPage).toBeFalsy()
		expect(CONNECTION_CONFIG_FIELDS.find((f) => f.id === 'compactWingPage')).toMatchObject({
			type: 'checkbox',
			label: "Start on the WING's own buttons",
			default: true,
		})
	})

	it('reads Hold a page button for a Compact: jump to the first / last page by default, 5 pages per jump', () => {
		expect(defaultConnectionOptions()).toMatchObject({ compactHold: 'ends', compactHoldPages: 5 })
		expect(pageRangeOf(parseConnectionConfig({ model: 'compact' }), 0)?.hold).toBe('ends')
		const jump = parseConnectionConfig({ model: 'compact', compactHold: 'jump', compactHoldPages: 3 })
		expect(pageRangeOf(jump, 0)?.hold).toEqual({ jump: 3 })
		expect(pageRangeOf(parseConnectionConfig({ model: 'compact', compactHold: 'none' }), 0)?.hold).toBe('none')
		expect(parseConnectionConfig({ model: 'compact', compactHold: 'x', compactHoldPages: 0 })).toMatchObject({
			compactHold: 'ends',
			compactHoldPages: 5,
		})
		expect(pageRangeOf(parseConnectionConfig({ model: 'full' }), 0)?.hold).toBeUndefined()
		expect(CONNECTION_CONFIG_FIELDS.find((f) => f.id === 'compactHold')).toMatchObject({
			type: 'dropdown',
			label: 'Hold a page button',
			default: 'ends',
			choices: [
				{ id: 'ends', label: 'Jump to the first / last page' },
				{ id: 'jump', label: 'Jump by N pages' },
				{ id: 'none', label: 'Nothing' },
			],
		})
		expect(CONNECTION_CONFIG_FIELDS.find((f) => f.id === 'compactHoldPages')).toMatchObject({
			type: 'number',
			label: 'Pages per jump',
			default: 5,
			min: 1,
		})
	})

	it('reads the console type, WING by default', () => {
		expect(parseConnectionConfig({}).model).toBe('full')
		expect(parseConnectionConfig({ model: 'compact' }).model).toBe('compact')
		expect(parseConnectionConfig({ model: 'rack' }).model).toBe('rack')
		expect(parseConnectionConfig({ model: 'ngc-full' }).model).toBe('full')
	})
})

describe('CONNECTION_CONFIG_FIELDS', () => {
	const checkboxes = (visible: string) =>
		CONNECTION_CONFIG_FIELDS.filter((f) => f.type === 'checkbox' && f.isVisibleExpression === visible)

	it('shows a Layers text field for WING and WING Rack only, with layer 1 by default', () => {
		const layers = CONNECTION_CONFIG_FIELDS.find((f) => f.id === 'layers')
		expect(layers).toMatchObject({
			type: 'textinput',
			label: 'Layers',
			default: '1',
			isVisibleExpression: `$(options:model) != 'compact'`,
		})
	})

	it('has no layer or mode checkboxes, and keeps Wrap around for WING Compact only', () => {
		expect(CONNECTION_CONFIG_FIELDS.some((f) => /^layer\d+$/.test(f.id))).toBe(false)
		expect(CONNECTION_CONFIG_FIELDS.some((f) => /^compact(User|Dca|Main)$|ViewsInfo/.test(f.id))).toBe(false)
		expect(checkboxes(`$(options:model) != 'compact'`)).toEqual([])
		expect(
			checkboxes(`$(options:model) == 'compact'`).map((f) => [f.id, f.label, 'default' in f && f.default]),
		).toEqual([
			['compactWrap', 'Wrap around', false],
			['compactWingPage', "Start on the WING's own buttons", true],
		])
	})

	it("has a first and a last page for the Compact's User mode, on 11-15, and none for DCA or Main/Matrix", () => {
		const field = (id: string) => CONNECTION_CONFIG_FIELDS.find((f) => f.id === id)
		expect(field('compactUserFirstPage')).toMatchObject({ type: 'number', label: 'First page', default: 11, min: 1 })
		expect(field('compactUserLastPage')).toMatchObject({ type: 'number', label: 'Last page', default: 15, min: 0 })
		expect(CONNECTION_CONFIG_FIELDS.filter((f) => /^compact(Dca|Main)/.test(f.id))).toEqual([])
	})
})

/**
 * Evaluates each isVisibleExpression as Companion 5.1.3 does (shared-lib/lib/IsVisible.ts and Expressions.ts, with
 * @companion-app/expressions 1.1.1). Its edit form starts from the stored config as it is, without the defaults
 * (webui Surfaces/Remote/EditPanel.tsx l.71-73), so an option missing there resolves to undefined.
 */
function visibleInCompanion(stored: Record<string, unknown>): string[] {
	return CONNECTION_CONFIG_FIELDS.filter((f) => {
		if (f.isVisibleExpression === undefined) return true
		try {
			const val = ResolveExpression(ParseExpression(f.isVisibleExpression), {
				getVariableValue: (idOrLabel, name) => {
					const [label, option] = name === undefined ? idOrLabel.split(':') : [idOrLabel, name]
					if (label !== 'options') throw new Error(`Unknown variable "${idOrLabel}"`)
					return stored[option] as ReturnType<ResolveExpressionOptions['getVariableValue']>
				},
				parseVariables: null,
				unknownVariableValue: '$NA',
				processTemplateEscapes: false,
				stringConcatenation: false,
			})
			return !!val && val !== 'false' && val !== '0'
		} catch {
			return true
		}
	}).map((f) => f.id)
}

function visibleFieldIds(shown: Record<string, unknown>): string[] {
	return visibleInCompanion({ ...defaultConnectionOptions(), ...shown })
}

describe('connection settings as shown', () => {
	it('shows First page for a WING connection stored before Sets existed', () => {
		const { sets: _a, homeLayer: _l, ...stored } = defaultConnectionOptions()
		expect(parseConnectionConfig({ ...stored, model: 'full' }).sets).toEqual([])
		expect(visibleInCompanion({ ...stored, model: 'full' })).toContain('startPage')
	})

	it("shows User mode's First and Last page for a Compact connection stored before Sets existed", () => {
		const { sets: _a, homeLayer: _l, ...stored } = defaultConnectionOptions()
		const shown = visibleInCompanion({ ...stored, model: 'compact' })
		expect(shown).toContain('compactUserFirstPage')
		expect(shown).toContain('compactUserLastPage')
	})

	it('uses the default First page while Sets has text but no set that can be read, as First page is then hidden', () => {
		for (const sets of ['abc', '11–15x', ',']) {
			const full = parseConnectionConfig({ ...defaultConnectionOptions(), model: 'full', sets, startPage: 20 })
			expect(full.sets, sets).toEqual([])
			expect(visibleInCompanion({ ...defaultConnectionOptions(), model: 'full', sets }), sets).not.toContain(
				'startPage',
			)
			expect(pageRangeOf(full, 0), sets).toEqual({ first: 1, last: 1 })
			const compact = parseConnectionConfig({
				...defaultConnectionOptions(),
				model: 'compact',
				sets,
				compactUserFirstPage: 30,
				compactUserLastPage: 35,
			})
			expect(compact.compactUserPages, sets).toEqual({ first: 11, last: 15 })
		}
		const typed = parseConnectionConfig({ ...defaultConnectionOptions(), model: 'full', sets: ' ', startPage: 20 })
		expect(pageRangeOf(typed, 0)).toEqual({ first: 20, last: 20 })
	})

	it('shows First page while Sets holds only spaces, and hides it once Sets has a set', () => {
		expect(visibleFieldIds({ model: 'full', sets: '  ' })).toContain('startPage')
		expect(visibleFieldIds({ model: 'compact', sets: ' ' })).toContain('compactUserFirstPage')
		expect(visibleFieldIds({ model: 'full', sets: '11–15' })).not.toContain('startPage')
	})

	it.each([null, 11])('shows First page only while it is used, for Sets stored as %s', (sets) => {
		const stored = { ...defaultConnectionOptions(), model: 'full', startPage: 20, sets }
		const config = parseConnectionConfig(stored as OptionsObject)
		expect(visibleInCompanion(stored).includes('startPage')).toBe(pageRangeOf(config, 0)?.first === 20)
		expect(config.sets).toEqual(sets === null ? [] : [{ first: 11, last: 11 }])
	})

	it('shows only the everyday fields, in order, until advanced settings are ticked', () => {
		expect(visibleFieldIds({ model: 'full', eventSource: 'native', showAdvanced: false })).toEqual([
			'model',
			'address',
			'layers',
			'sets',
			'startPage',
			'homeLayer',
			'showAdvanced',
		])
	})

	it("hides First page while Sets is set, and on a WING Compact User mode's First and Last page", () => {
		expect(visibleFieldIds({ model: 'full', sets: '11-15' })).toEqual([
			'model',
			'address',
			'layers',
			'sets',
			'homeLayer',
			'showAdvanced',
		])
		expect(visibleFieldIds({ model: 'compact', sets: '11-15' })).toEqual([
			'model',
			'address',
			'sets',
			'compactWrap',
			'compactHold',
			'compactWingPage',
			'compactGrid',
			'compactPageButtons',
			'showAdvanced',
		])
		expect(visibleFieldIds({ model: 'compact', showAdvanced: true })).not.toContain('homePage')
		expect(visibleFieldIds({ model: 'compact' })).not.toContain('homeLayer')
	})

	it('shows the five advanced fields after Show advanced settings, Native port only for native', () => {
		expect(visibleFieldIds({ model: 'rack', eventSource: 'native', showAdvanced: true })).toEqual([
			'model',
			'address',
			'layers',
			'sets',
			'startPage',
			'homeLayer',
			'showAdvanced',
			'eventSource',
			'midiChannel',
			'restoreOnClose',
			'oscPort',
			'nativePort',
		])
		expect(visibleFieldIds({ model: 'rack', eventSource: 'osc-subscription', showAdvanced: true })).not.toContain(
			'nativePort',
		)
	})

	it("shows User mode's page range and the button grid for a WING Compact, also if saved with User mode unticked", () => {
		const compact = { model: 'compact', eventSource: 'osc-subscription', showAdvanced: false }
		expect(visibleFieldIds({ ...compact, compactUser: false, compactDca: true, compactMain: true })).toEqual([
			'model',
			'address',
			'sets',
			'compactUserFirstPage',
			'compactUserLastPage',
			'compactWrap',
			'compactHold',
			'compactWingPage',
			'compactGrid',
			'compactPageButtons',
			'showAdvanced',
		])
		expect(visibleFieldIds({ ...compact, compactHold: 'jump' })).toContain('compactHoldPages')
		expect(visibleFieldIds({ ...compact, compactHold: 'ends' })).not.toContain('compactHoldPages')
		expect(visibleFieldIds({ model: 'full', compactHold: 'jump' })).not.toContain('compactHold')
		expect(visibleFieldIds({ ...compact, showAdvanced: true }).slice(-6)).toEqual([
			'showAdvanced',
			'eventSource',
			'midiChannel',
			'restoreOnClose',
			'compactOnlyUsed',
			'oscPort',
		])
	})

	it('keeps Show advanced settings off by default', () => {
		expect(CONNECTION_CONFIG_FIELDS.find((f) => f.id === 'showAdvanced')).toMatchObject({
			type: 'checkbox',
			label: 'Show advanced settings',
			default: false,
		})
	})

	it('uses the agreed labels', () => {
		const labels = Object.fromEntries(CONNECTION_CONFIG_FIELDS.map((f) => [f.id, f.label]))
		expect(labels).toMatchObject({
			model: 'Console',
			address: 'IP address',
			layers: 'Layers',
			sets: 'Sets',
			startPage: 'First page',
			compactGrid: 'Button grid',
			compactPageButtons: 'Page buttons',
			eventSource: 'Receive presses via',
			midiChannel: 'MIDI channel',
			restoreOnClose: 'Restore when closed',
			oscPort: 'OSC port',
			nativePort: 'Native port',
		})
	})

	it('puts every explanation in a ? hint, not a printed description', () => {
		expect(CONNECTION_CONFIG_FIELDS.filter((f) => f.description !== undefined).map((f) => f.id)).toEqual([])
		const hinted = [
			'model',
			'compactPageButtons',
			'layers',
			'startPage',
			'eventSource',
			'midiChannel',
			'restoreOnClose',
			'oscPort',
			'nativePort',
		]
		for (const id of hinted) {
			expect(CONNECTION_CONFIG_FIELDS.find((f) => f.id === id)?.tooltip, id).toBeTruthy()
		}
	})
})

describe('discoveredConnection', () => {
	it('offers a discovered console with its type already set', () => {
		const compact = discoveredConnection(parseInfoReply('WING,10.0.0.5,FOH,wing-compact,S1,3.1.1')!)
		expect(compact).toMatchObject({
			id: '10.0.0.5',
			displayName: 'FOH',
			description: 'Behringer WING Compact',
			config: { address: '10.0.0.5', model: 'compact' },
		})
		const rack = discoveredConnection(parseInfoReply('WING,10.0.0.6,Stage,wing-rack,S2,3.1.1')!)
		expect(rack.config).toMatchObject({ address: '10.0.0.6', model: 'rack', layers: '1' })
		expect(parseConnectionConfig(rack.config).views).toEqual(['1'])
		expect(parseConnectionConfig(compact.config).views).toEqual(['U'])
	})
})

/**
 * Companion's check of a remote connection's setting, as its Save runs it: on submit TanStack Form runs every
 * field's onChange validator, hidden fields included (form-core 1.33 ValidationLogic.ts `case 'submit'`), and
 * Companion's validator is `validateInputValue` (shared-lib/lib/ValidateInputValue.ts), which for a number and a
 * dropdown is @companion-module/host 1.2.1 validate/primitives.js `validateNumberValue`/`validateDropdownValue`.
 * A failing hidden field blocks Save without a visible message.
 */
function companionSaveError(field: (typeof CONNECTION_CONFIG_FIELDS)[number], value: unknown): string | undefined {
	switch (field.type) {
		case 'number': {
			if (value === undefined || value === '' || value === null) return 'A value must be provided'
			const n = Number(value)
			if (isNaN(n)) return 'Value must be a number'
			if (field.min !== undefined && n < field.min) return `below ${field.min}`
			if (field.max !== undefined && n > field.max) return `above ${field.max}`
			return undefined
		}
		case 'dropdown':
			return field.choices.some((c) => c.id == value) ? undefined : 'Value is not in the list of choices'
		default:
			return undefined
	}
}

describe('a discovered connection can be saved in Companion', () => {
	it.each(['wing-compact', 'ngc-full', 'wing-rack'])('%s: every setting has a valid value', (model) => {
		// Companion stores the discovered config as it is, without the fields' defaults (Surface/Outbound.ts l.219, 244)
		const { config } = discoveredConnection(parseInfoReply(`WING,10.0.0.5,FOH,${model},S1,3.1.1`)!)
		const errors = CONNECTION_CONFIG_FIELDS.map((f) => [f.id, companionSaveError(f, config[f.id])]).filter(([, e]) => e)
		expect(errors).toEqual([])
	})
})

describe('settingsBlockingSave: a stored connection that Companion cannot save', () => {
	/**
	 * A connection stored by an earlier version of the plugin, as Companion 5.1 kept it (db `surfaces_remote`): the
	 * fields added since (page ranges, page buttons) have no value, and Companion does not fill in their defaults.
	 */
	const stored = {
		address: '127.0.0.1',
		banks: '1-16',
		eventSource: 'osc-subscription',
		midiChannel: 16,
		restoreOnClose: true,
		oscPort: 2223,
		nativePort: 2222,
		compactGrid: '8x2',
		startPage: 10,
		model: 'compact',
		compactUser: true,
	}
	const blockedInCompanion = (raw: Record<string, unknown>) =>
		CONNECTION_CONFIG_FIELDS.filter((f) => companionSaveError(f, raw[f.id]) !== undefined).map((f) => f.id)

	it("names the settings whose missing value blocks Companion's Save", () => {
		// The symptom: Save does nothing, so a changed first or last page never reaches the plugin
		expect(blockedInCompanion(stored)).toContain('compactUserFirstPage')
		expect(settingsBlockingSave(stored)).toEqual(blockedInCompanion(stored))
	})

	it('names every setting Companion would refuse on Save, out-of-range and blank numbers too', () => {
		const outOfRange = { ...defaultConnectionOptions(), startPage: 0, midiChannel: 17, oscPort: ' ' }
		expect(blockedInCompanion(outOfRange)).toEqual(['startPage', 'midiChannel', 'oscPort'])
		expect(settingsBlockingSave(outOfRange)).toEqual(blockedInCompanion(outOfRange))
	})

	it('names none for a connection added or discovered now', () => {
		expect(settingsBlockingSave(defaultConnectionOptions())).toEqual([])
		const { config } = discoveredConnection(parseInfoReply('WING,10.0.0.5,FOH,wing-compact,S1,3.1.1')!)
		expect(settingsBlockingSave(config)).toEqual([])
	})
})

describe('setupProblems: what is wrong with the sets and home settings', () => {
	const full = (raw: Record<string, unknown>) => setupProblems(parseConnectionConfig({ model: 'full', ...raw }))
	const compact = (raw: Record<string, unknown>) => setupProblems(parseConnectionConfig({ model: 'compact', ...raw }))

	it('finds nothing wrong in a good setup', () => {
		expect(full({ layers: '1-3', sets: '21-23, 31-33', homeLayer: '16' })).toEqual([])
		expect(full({ homeLayer: '16' })).toEqual([])
		expect(compact({ sets: '21-23' })).toEqual([])
		expect(full({})).toEqual([])
	})

	it('says nothing about a stored Home page', () => {
		expect(full({ homePage: 'abc', homeLayer: '16' })).toEqual([])
		expect(full({ layers: '1-4', startPage: 1, homePage: '2' })).toEqual([])
		expect(compact({ compactUser: false, compactDca: true, homePage: '10' })).toEqual([])
		expect(compact({ homePage: '12' })).toEqual([])
	})

	it('a set that overlaps another set', () => {
		expect(full({ sets: '11-25, 21-25', homeLayer: '16' })).toEqual([
			'Set "21-25" overlaps set 11-25, so it is ignored.',
		])
	})

	it('more sets than the Compact set menu has buttons for', () => {
		const sets = (n: number) => Array.from({ length: n }, (_, i) => String(i + 21)).join(', ')
		expect(compact({ compactUser: true, sets: sets(14) })).toEqual([])
		expect(compact({ compactUser: true, sets: sets(16) })).toEqual([
			'The set menu has buttons for 14 sets, so sets 15–16 are left off it; a page change in Companion still reaches them.',
		])
		expect(compact({ compactUser: true, sets: sets(15), compactPageButtons: 'none' })).not.toContainEqual(
			expect.stringContaining('left off'),
		)
	})

	it('more sets than the WING set menu has buttons for', () => {
		const sets = (n: number) => Array.from({ length: n }, (_, i) => String(i + 21)).join(', ')
		expect(full({ homeLayer: '16', sets: sets(8) })).toEqual([])
		expect(full({ homeLayer: '16', sets: sets(9) })).toEqual([
			'The set menu has buttons for 8 sets, so set 9 is left off it; a page change in Companion still reaches it.',
		])
		expect(setupProblems(parseConnectionConfig({ model: 'rack', homeLayer: '16', sets: sets(10) }))).toEqual([
			'The set menu has buttons for 8 sets, so sets 9–10 are left off it; a page change in Companion still reaches them.',
		])
	})

	it('sets without a Home layer on a WING or Rack', () => {
		expect(full({ layers: '1-3', sets: 'Opener 21-23, Encore 31-33' })).toEqual([
			'The set menu needs a "Home layer", so there is none; a page change in Companion still reaches the sets.',
		])
	})

	it('a range that cannot be read', () => {
		expect(full({ sets: 'abc, 11-15, 25-21', homeLayer: '16' })).toEqual([
			'Set "abc" is not a page 1–99 or a range such as 11-15, with or without a name before it, so it is ignored.',
			'Set "25-21" is not a page 1–99 or a range such as 11-15, with or without a name before it, so it is ignored.',
		])
	})

	it('Sets with no set that can be read, which hides First page, so its default is used', () => {
		expect(full({ sets: 'abc', startPage: 20 })).toEqual([
			'Set "abc" is not a page 1–99 or a range such as 11-15, with or without a name before it, so it is ignored.',
			'"Sets" has no set that can be read, so the layers start on page 1, the default, as "First page" is hidden while Sets has text.',
		])
		expect(compact({ sets: 'abc', compactUserFirstPage: 30, compactUserLastPage: 35 })).toEqual([
			'Set "abc" is not a page 1–99 or a range such as 11-15, with or without a name before it, so it is ignored.',
			'"Sets" has no set that can be read, so User mode uses pages 11-15, the defaults, as its "First page" and "Last page" are hidden while Sets has text.',
		])
	})

	it('Sets with only commas, which hides First page too', () => {
		expect(full({ sets: ' , ', startPage: 20 })).toEqual([
			'Set "," is not a page 1–99 or a range such as 11-15, with or without a name before it, so it is ignored.',
			'"Sets" has no set that can be read, so the layers start on page 1, the default, as "First page" is hidden while Sets has text.',
		])
		expect(full({ sets: '11-15,', homeLayer: '16' })).toEqual([])
	})

	it('a First page past the last page, hidden by Sets with no set that can be read, is not reported', () => {
		expect(full({ sets: 'abc', startPage: 200 })).not.toContainEqual(expect.stringContaining('past page'))
	})

	it('a page setting past the last page that the connection does not show is not reported', () => {
		expect(full({ compactUserFirstPage: 150, compactUserLastPage: 150 })).toEqual([])
		expect(full({ startPage: 150, sets: '11-15', homeLayer: '16' })).toEqual([])
		expect(compact({ startPage: 150 })).toEqual([])
		expect(compact({ compactUserLastPage: 150, sets: '11-15' })).toEqual([])
	})

	it('a Home layer that is also in Layers', () => {
		expect(full({ layers: '1-4', homeLayer: '4' })).toEqual([
			'Layer 4 is the Home layer and is also in "Layers", so it is used as the Home layer only.',
		])
	})

	it('a Home layer with no other layer', () => {
		const problem = 'No layer is chosen besides the Home layer, so no layer shows Companion pages.'
		expect(full({ layers: '', homeLayer: '16' })).toEqual([problem])
		expect(full({ layers: '16', homeLayer: '16' })).toContain(problem)
		expect(full({ layers: '1000', homeLayer: '16' })).not.toContain(problem)
	})

	it('a Home layer that cannot be read', () => {
		expect(full({ homeLayer: '17' })).toEqual(['"17" in "Home layer" is not a layer 1–16, so there is no Home layer.'])
		expect(full({ homeLayer: 'abc' })).not.toEqual([])
		expect(full({ homeLayer: ' ' })).toEqual([])
	})

	it('sets on the Compact with no page buttons, so the set menu shows only at start', () => {
		expect(compact({ sets: 'Opener 21-23, Encore 31-33', compactPageButtons: 'none' })).toEqual([
			'Sets need page buttons on the Compact to reach the set menu, so it shows only at start.',
		])
		expect(compact({ compactPageButtons: 'none' })).toEqual([])
	})

	it('sets on a Compact saved with Use User mode off, which now apply to User mode', () => {
		const config = parseConnectionConfig({ model: 'compact', compactUser: false, compactDca: true, sets: '21-23' })
		expect(setupProblems(config)).toEqual([])
		expect(pageRangeOf(config, 0)).toMatchObject({ first: 21, last: 23, home: MENU_PAGE })
	})

	it('layer entries that are ignored', () => {
		expect(full({ layers: '1000, 2, 17' })).toEqual([
			'"1000" in "Layers" is not a layer 1–16 or a range such as 1-4, so it is skipped.',
			'"17" in "Layers" is not a layer 1–16 or a range such as 1-4, so it is skipped.',
		])
	})
})
