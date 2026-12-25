import { describe, expect, it } from 'vitest'
import type { OptionsObject } from '@companion-surface/base'
import { parseConnectionConfig } from '../config.js'
import { Navigator, type NavigatorPort } from '../navigator/navigator.js'
import { createGrid, type PageButton, type ViewControl } from '../grid.js'

const HOLD_MS = 600

/**
 * A navigator on a fake clock, with a Companion that is on one page and steps one page per `changePage`, as the
 * host does once page changes are allowed.
 */
function harness(raw: OptionsObject, options: { page?: number; views?: number; shown?: number | null } = {}) {
	let now = 0
	const timers: Array<{ at: number; fn: () => void }> = []
	const config = parseConnectionConfig(raw)
	const grid = createGrid(config.model, { grid: config.compactGrid, pageButtons: config.compactPageButtons })
	const navigator = new Navigator(config, {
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
	const companion = { page: options.page ?? 5 }
	const selected: number[] = []
	let stuck = 0
	let moved = 0
	const port: NavigatorPort = {
		changePage: (forward) => (companion.page += forward ? 1 : -1),
		isLocked: () => false,
		// As the console, which reports the selected layer at once
		selectView: (view) => {
			selected.push(view)
			navigator.onViewChanged(view)
		},
		onStuck: () => stuck++,
		onScanned: () => {},
		onMoved: () => moved++,
		onFollowed: () => {},
	}
	const views = options.views ?? 1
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
	/** Companion draws the page it is on, and again after every page change, until the steps settle */
	const draw = () => {
		let drawn: number | undefined
		for (let i = 0; i < 20 && drawn !== companion.page; i++) {
			drawn = companion.page
			navigator.onDraw(drawn)
			advance(300)
		}
		advance(2000)
	}
	const open = () => {
		navigator.attach(port, views, grid.pageButtons)
		navigator.onViewChanged(options.shown === undefined ? 0 : options.shown)
		draw()
	}
	const goTo = (page: number) => {
		companion.page = page
		draw()
	}
	const press = (control: ViewControl, view = 0) => {
		const own = navigator.press(view, control, true)
		navigator.press(view, control, false)
		draw()
		return own
	}
	const hold = (control: ViewControl, view = 0, during?: () => void) => {
		navigator.press(view, control, true)
		during?.()
		advance(HOLD_MS)
		navigator.press(view, control, false)
		draw()
	}
	const labels = (view = 0) =>
		navigator
			.drawnByPlugin(view)
			.filter((c) => c.kind === 'page')
			.map((c) => c.display.text)
	const menu = (view = 0) =>
		navigator
			.drawnByPlugin(view)
			.filter((c) => c.kind === 'menu')
			.map((c) => c.display.text)
	return {
		navigator,
		companion,
		selected,
		stuck: () => stuck,
		moved: () => moved,
		open,
		draw,
		goTo,
		press,
		hold,
		advance,
		labels,
		menu,
		port,
	}
}

const COMPACT = { model: 'compact', compactPageButtons: 'bottom', compactWrap: false, compactWingPage: true }
const BACK: ViewControl = { bankIndex: 3, column: 3, part: 'bu' }
const FORWARD: ViewControl = { bankIndex: 3, column: 4, part: 'bu' }
const SECOND_SLOT: ViewControl = { bankIndex: 0, column: 2, part: 'bu' }

describe('Navigator: Compact set menu', () => {
	it('without the WING page, starts on the menu and enters a set at its first page on a press', () => {
		const h = harness({ ...COMPACT, compactWingPage: false, sets: 'Opener 21-23, 31-33' })
		h.open()
		expect(h.navigator.isOnMenu(0)).toBe(true)
		expect(h.menu().slice(0, 3)).toEqual(['Opener', 'SET 2', ''])
		expect(h.press(SECOND_SLOT)).toBe(true)
		expect(h.navigator.isOnMenu(0)).toBe(false)
		expect(h.companion.page).toBe(31)
	})
})

describe('Navigator: Compact WING page and home', () => {
	const raw = { ...COMPACT, sets: 'Opener 21-23, 31-33' }

	it('starts on the WING page, whose controls are given back; holding back there goes to the menu', () => {
		const h = harness(raw)
		h.open()
		expect(h.navigator.isGivenBack(0)).toBe(true)
		expect(h.labels()).toEqual(['HOLD HOME', 'Opener >'])
		expect(h.companion.page).toBe(21)
		h.hold(BACK)
		expect(h.navigator.isOnMenu(0)).toBe(true)
		expect(h.moved()).toBe(1)
		expect(h.menu().slice(0, 3)).toEqual(['Opener', 'SET 2', ''])
		expect(h.navigator.drawnByPlugin(0).find((c) => c.kind === 'menu')?.display.led).toBe(true)
	})

	it('forward from home names the set and goes back to the page left; back on home goes nowhere', () => {
		const h = harness(raw)
		h.open()
		h.press(FORWARD)
		h.press(FORWARD)
		expect(h.companion.page).toBe(22)
		h.press(BACK)
		h.press(BACK)
		h.hold(BACK)
		expect(h.navigator.isOnMenu(0)).toBe(true)
		expect(h.labels()).toEqual(['', 'Opener >'])
		expect(h.navigator.drawnByPlugin(0).find((c) => c.kind === 'page')?.display.color).toBe('#000000')
		h.press(FORWARD)
		expect(h.navigator.isGivenBack(0)).toBe(true)
		expect(h.labels()).toEqual(['HOLD HOME', 'Opener >'])
	})

	it("a press on a free menu button is the navigator's and does nothing", () => {
		const h = harness({ ...raw, compactWingPage: false })
		h.open()
		expect(h.press({ bankIndex: 0, column: 3, part: 'bu' })).toBe(true)
		expect(h.navigator.isOnMenu(0)).toBe(true)
	})

	it('a Companion jump to a set page enters that set; any other page is pulled back to the menu', () => {
		const h = harness({ ...raw, compactWingPage: false })
		h.open()
		h.goTo(50)
		expect(h.navigator.isOnMenu(0)).toBe(true)
		expect(h.companion.page).toBe(21)
		h.goTo(32)
		expect(h.navigator.isOnMenu(0)).toBe(false)
		expect(h.labels()).toEqual(['< PAGE 1', 'PAGE 3 >'])
	})
})

describe('Navigator: Compact set chosen on the menu, with the WING page', () => {
	const raw = { ...COMPACT, sets: 'Opener 21-23, 31-33' }
	const FIRST_SLOT: ViewControl = { bankIndex: 0, column: 1, part: 'bu' }

	function onMenu() {
		const h = harness(raw)
		h.open()
		h.hold(BACK)
		expect(h.navigator.isOnMenu(0)).toBe(true)
		return h
	}

	it.each([
		{ which: 'another set', slot: SECOND_SLOT, name: 'SET 2 >', first: 31 },
		{ which: 'the current set', slot: FIRST_SLOT, name: 'Opener >', first: 21 },
	])('opens the WING page of $which when the button is released, not while it is held', ({ slot, name, first }) => {
		const h = onMenu()
		expect(h.navigator.press(0, slot, true)).toBe(true)
		h.advance(5000)
		expect(h.navigator.isOnMenu(0)).toBe(true)
		expect(h.labels()).toEqual(['', 'Opener >'])
		expect(h.navigator.press(0, slot, false)).toBe(true)
		h.draw()
		expect(h.navigator.isOnMenu(0)).toBe(false)
		expect(h.navigator.isGivenBack(0)).toBe(true)
		expect(h.labels()).toEqual(['HOLD HOME', name])
		h.press(FORWARD)
		expect(h.navigator.isGivenBack(0)).toBe(false)
		expect(h.companion.page).toBe(first)
	})

	type Harness = ReturnType<typeof onMenu>
	const reattach = (h: Harness) => {
		h.navigator.detach()
		h.navigator.attach(h.port, 1, [
			{ ...BACK, forward: false },
			{ ...FORWARD, forward: true },
		] as PageButton[])
		h.navigator.onViewChanged(0)
		h.draw()
	}
	it.each<{ how: string; meanwhile: (h: Harness) => void }>([
		{
			how: 'the mode changed and came back',
			meanwhile: (h) => {
				h.navigator.onViewChanged(null)
				h.navigator.onViewChanged(0)
			},
		},
		{ how: 'the surface was opened again', meanwhile: reattach },
		{
			how: 'the menu was left and opened again',
			meanwhile: (h) => {
				h.press(FORWARD)
				h.hold(BACK)
			},
		},
		{
			how: 'the sets changed',
			meanwhile: (h) => h.navigator.setConfig(parseConnectionConfig({ ...raw, sets: 'Opener 21-23, 41-43' })),
		},
		{ how: 'the press was cancelled', meanwhile: (h) => h.navigator.cancelPress(SECOND_SLOT) },
	])('chooses nothing when $how before the release', ({ meanwhile }) => {
		const h = onMenu()
		h.navigator.press(0, SECOND_SLOT, true)
		meanwhile(h)
		h.navigator.press(0, SECOND_SLOT, false)
		h.draw()
		expect(h.navigator.isOnMenu(0)).toBe(true)
		expect(h.labels()).toEqual(['', 'Opener >'])
		expect(h.companion.page).toBe(21)
		h.press(SECOND_SLOT)
		expect(h.labels()[0]).toBe('HOLD HOME')
	})

	it('stays where a Companion jump went while the button was held', () => {
		const h = onMenu()
		h.navigator.press(0, SECOND_SLOT, true)
		h.goTo(22)
		h.navigator.press(0, SECOND_SLOT, false)
		h.draw()
		expect(h.companion.page).toBe(22)
		expect(h.labels()).toEqual(['< PAGE 1', 'PAGE 3 >'])
	})

	it('of two buttons held, chooses the one pressed last', () => {
		const h = onMenu()
		h.navigator.press(0, SECOND_SLOT, true)
		h.navigator.press(0, FIRST_SLOT, true)
		h.navigator.press(0, SECOND_SLOT, false)
		expect(h.navigator.isOnMenu(0)).toBe(true)
		h.navigator.press(0, FIRST_SLOT, false)
		expect(h.labels()).toEqual(['HOLD HOME', 'Opener >'])
	})

	it.each<{ which: string; other: ViewControl }>([
		{ which: 'another set', other: FIRST_SLOT },
		{ which: 'no set', other: { bankIndex: 1, column: 1, part: 'bu' } },
	])('waits until a held button of $which is released too', ({ other }) => {
		const h = onMenu()
		h.navigator.press(0, other, true)
		h.navigator.press(0, SECOND_SLOT, true)
		expect(h.navigator.press(0, SECOND_SLOT, false)).toBe(true)
		h.advance(5000)
		expect(h.navigator.isOnMenu(0)).toBe(true)
		expect(h.navigator.press(0, other, false)).toBe(true)
		expect(h.navigator.isOnMenu(0)).toBe(false)
		expect(h.labels()).toEqual(['HOLD HOME', 'SET 2 >'])
	})

	it('drops a released choice when the press it waits for is cancelled', () => {
		const h = onMenu()
		h.navigator.press(0, FIRST_SLOT, true)
		h.press(SECOND_SLOT)
		h.navigator.cancelPress(FIRST_SLOT)
		expect(h.navigator.isOnMenu(0)).toBe(true)
		h.press({ bankIndex: 1, column: 1, part: 'bu' })
		expect(h.navigator.isOnMenu(0)).toBe(true)
		h.press(SECOND_SLOT)
		expect(h.labels()).toEqual(['HOLD HOME', 'SET 2 >'])
	})
})

describe('Navigator: WING Home layer', () => {
	const raw = { model: 'full', layers: '1-3', sets: '21-23, Headliner 31-33', homeLayer: '8' }

	it('shows the set menu on the Home layer with the current set inverted, and a set press selects the first layer', () => {
		const h = harness(raw, { views: 4, shown: 3 })
		h.open()
		expect(h.navigator.isOnMenu(3)).toBe(true)
		expect(h.menu(3).slice(0, 3)).toEqual(['|SET 1', 'Headliner', ''])
		expect(h.press({ bankIndex: 0, column: 2, part: 'bu' }, 3)).toBe(true)
		expect(h.selected).toEqual([0])
		expect(h.companion.page).toBe(31)
		expect(h.menu(3).slice(0, 2)).toEqual(['SET 1', '|Headliner'])
	})

	it('gives the Home layer back and scans no page for it', () => {
		const h = harness(raw, { views: 4, shown: 1 })
		h.open()
		expect(h.companion.page).toBe(22)
		expect(h.navigator.firstPageOf(3)).toBe(undefined)
		expect(h.navigator.isGivenBack(3)).toBe(true)
	})
})

describe('Navigator: settings', () => {
	it('goes back to the first set when the sets change, and keeps the set when they do not', () => {
		const raw = { model: 'full', layers: '1-3', sets: '21-23, 31-33' }
		const h = harness(raw, { views: 3 })
		h.open()
		h.goTo(32)
		expect(h.selected).toEqual([1])
		h.navigator.setConfig(parseConnectionConfig({ ...raw, restoreOnClose: false }))
		h.draw()
		expect(h.companion.page).toBe(32)
		h.navigator.setConfig(parseConnectionConfig({ ...raw, sets: '21-23, 41-43' }))
		h.draw()
		expect(h.companion.page).toBe(22)
	})
})

describe('Navigator: bug-hunt findings (paging #2-#5, warnings #6)', () => {
	const wing = { model: 'full', layers: '1-3', sets: '21-25, 31-33', homeLayer: '8' }
	const compact = { ...COMPACT, sets: '21-23, 31-33' }

	it('paging #2: a new surface after a network drop stays in the set it was in, on the WING', () => {
		const h = harness(wing, { views: 4, shown: 0 })
		h.open()
		h.goTo(32)
		expect(h.selected).toEqual([1])
		h.navigator.detach()
		h.selected.length = 0
		h.open()
		h.navigator.onViewChanged(1)
		h.draw()
		expect(h.companion.page).toBe(32)
		expect(h.selected).toEqual([])
		expect(h.stuck()).toBe(0)
	})

	it('paging #2: a new surface after a network drop stays on the set page it was on, on the Compact', () => {
		const h = harness(compact)
		h.open()
		h.goTo(32)
		expect(h.labels()).toEqual(['< PAGE 1', 'PAGE 3 >'])
		h.navigator.detach()
		h.open()
		expect(h.companion.page).toBe(32)
		expect(h.labels()).toEqual(['< PAGE 1', 'PAGE 3 >'])
	})

	it('paging #3: a Companion jump to a set page past the chosen layers does not select the Home layer', () => {
		const h = harness(wing, { views: 4, shown: 0 })
		h.open()
		h.goTo(24)
		expect(h.selected).not.toContain(3)
		expect(h.companion.page).toBe(21)
	})

	it('paging #4: a hold counts from the page the press started on, not the page its step passed', () => {
		const h = harness({ ...compact, compactHold: 'ends' })
		h.open()
		h.press(FORWARD)
		h.press(FORWARD)
		h.press(FORWARD)
		expect(h.companion.page).toBe(23)
		h.hold(BACK)
		expect(h.navigator.isGivenBack(0)).toBe(true)
		h.hold(BACK)
		expect(h.navigator.isOnMenu(0)).toBe(true)
		h.press(FORWARD)
		expect(h.navigator.isGivenBack(0)).toBe(true)
		expect(h.labels()).toEqual(['HOLD HOME', 'SET 1 >'])
	})

	it('paging #5: a forward hold never goes home, even when the sets changed during the hold', () => {
		const h = harness({ ...compact, sets: '21-25', compactHold: 'jump', compactHoldPages: 5 })
		h.open()
		h.press(FORWARD)
		h.press(FORWARD)
		expect(h.companion.page).toBe(22)
		h.hold(FORWARD, 0, () => h.navigator.setConfig(parseConnectionConfig({ ...compact, sets: '41-45' })))
		expect(h.navigator.isOnMenu(0)).toBe(false)
	})

	it('warnings #6: with Wrap around, forward from home goes back to the WING page the hold started on', () => {
		const h = harness({ ...compact, compactWrap: true })
		h.open()
		h.hold(BACK)
		expect(h.navigator.isOnMenu(0)).toBe(true)
		h.press(FORWARD)
		expect(h.labels()).toEqual(['HOLD HOME', 'SET 1 >'])
	})

	it('warnings #6: with Wrap around and no WING page, forward from home goes back to the first page', () => {
		const h = harness({ ...compact, compactWrap: true, compactWingPage: false })
		h.open()
		h.press(FORWARD)
		expect(h.companion.page).toBe(21)
		h.hold(BACK)
		expect(h.navigator.isOnMenu(0)).toBe(true)
		h.press(FORWARD)
		expect(h.companion.page).toBe(21)
		expect(h.labels()).toEqual(['HOLD HOME', 'PAGE 2 >'])
	})
})
