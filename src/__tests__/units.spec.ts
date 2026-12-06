import { describe, expect, it, vi } from 'vitest'
import { banksForModel, compactViewForMode, parseControlId, parseValPath, viewsForModel } from '../wing/banks.js'
import { createGrid } from '../grid.js'
import { compactBankColumn, compactPhysicalPosition, type CompactPhysicalPosition } from '../wing/compact.js'
import { PageFollower } from '../page-follower.js'
import { parseInfoReply } from '../wing/info.js'
import { toWingColor } from '../wing/palette.js'
import { ControlInputDecoder } from '../events/decoder.js'
import { CONNECTION_CONFIG_FIELDS, parseConnectionConfig } from '../config.js'
import { toWingName } from '../console.js'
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
	it('treats ngc-full as full and rejects other text', () => {
		expect(parseInfoReply('WING,1,a,ngc-full,s,3')?.model).toBe('full')
		expect(parseInfoReply('X32,1,a,b,c,d')).toBeNull()
	})
})

describe('banks', () => {
	it('gives the Compact 9 one-row banks and the full console 16 three-row layers', () => {
		const compact = banksForModel('compact')
		expect(compact.map((b) => b.id)).toEqual(['U1', 'U2', 'U3', 'U4', 'MM', 'D1', 'D2', 'D3', 'D4'])
		expect(compact[0].parts).toEqual(['bu'])
		const full = banksForModel('full')
		expect(full).toHaveLength(16)
		expect(full[0]).toMatchObject({ id: '1', path: '/$ctl/user/1', parts: ['enc', 'bu', 'bd'] })
	})

	it('groups Compact banks into views by mode', () => {
		const views = viewsForModel('compact')
		expect(views.map((v) => [v.id, v.banks.map((b) => b.id)])).toEqual([
			['U', ['U1', 'U2', 'U3', 'U4']],
			['D', ['D1', 'D2', 'D3', 'D4']],
			['MM', ['MM']],
		])
		expect(compactViewForMode('dca')).toBe('D')
		expect(compactViewForMode('BUS')).toBeNull()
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
		const grid = createGrid('full', '8x2')
		expect(grid.layout.controls['enc-1']).toEqual({ row: 0, column: 0 })
		expect(grid.layout.controls['bd-4']).toEqual({ row: 2, column: 3 })
		expect(Object.keys(grid.layout.controls)).toHaveLength(12)
		expect(grid.resolve('bu-2')).toEqual({ bankIndex: 0, column: 2, part: 'bu' })
	})

	it('lays out the Compact 16 buttons in each grid, and maps both ways', () => {
		// U2/1 is the 5th button of the left set; U3/1 the top of the right set (the assumed mapping)
		expect(compactPhysicalPosition(1, 1)).toEqual({ set: 0, row: 4 })
		expect(compactPhysicalPosition(2, 1)).toEqual({ set: 1, row: 0 })
		for (let p = 0; p < 16; p++) {
			const position: CompactPhysicalPosition = { set: p < 8 ? 0 : 1, row: p % 8 }
			const { bankIndex, column } = compactBankColumn(position)
			expect(compactPhysicalPosition(bankIndex, column)).toEqual(position)
		}
		const wide = createGrid('compact', '8x2')
		expect(wide.layout.controls['b5']).toEqual({ row: 0, column: 4 })
		expect(wide.layout.controls['b9']).toEqual({ row: 1, column: 0 })
		expect(createGrid('compact', '2x8').layout.controls['b9']).toEqual({ row: 0, column: 1 })
		expect(createGrid('compact', '4x4').layout.controls['b5']).toEqual({ row: 1, column: 0 })
		expect(wide.resolve('b9')).toEqual({ bankIndex: 2, column: 1, part: 'bu' })
		expect(wide.idFor({ bankIndex: 3, column: 4, part: 'bu' })).toBe('b16')
		expect(wide.idFor({ bankIndex: 0, column: 1, part: 'bd' })).toBeNull()
	})
})

describe('PageFollower', () => {
	function setup(startPage = 10, scanPageCount = 0) {
		let now = 0
		const steps: boolean[] = []
		let stuck = 0
		let scanned = 0
		const timers: Array<{ at: number; fn: () => void }> = []
		const follower = new PageFollower({
			startPage: () => startPage,
			scanPageCount: () => scanPageCount,
			changePage: (forward) => steps.push(forward),
			onStuck: () => stuck++,
			onScanned: () => scanned++,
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
		/** Move the fake clock on, running the timers that fall due on the way */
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
		return { follower, steps, stuck: () => stuck, scanned: () => scanned, advance }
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
})

describe('toWingColor', () => {
	it('maps primaries and turns black off', () => {
		expect(toWingColor('#ff0000')).toEqual({ index: 9, on: true })
		expect(toWingColor('#00ff00')).toEqual({ index: 5, on: true })
		expect(toWingColor('#800000')).toEqual({ index: 9, on: true })
		expect(toWingColor('#000000', 7)).toEqual({ index: 7, on: false })
		expect(toWingColor(undefined, 4)).toEqual({ index: 4, on: false })
	})
})

describe('toWingName', () => {
	it('makes one line of at most 16 characters', () => {
		expect(toWingName('Line one\nline two is long')).toBe('Line one line tw')
		expect(toWingName(undefined)).toBe('')
		expect(toWingName('EG\\nSOLO')).toBe('EG SOLO')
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
			eventSource: 'osc-subscription',
			oscPort: 2223,
			restoreOnClose: true,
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

	it('takes the ticked views of a Compact in the order User, DCA, Main/Matrix', () => {
		const raw = { model: 'compact', compactMain: true, compactUser: true, layer1: true }
		expect(parseConnectionConfig(raw).views).toEqual(['U', 'MM'])
		expect(parseConnectionConfig({ ...raw, compactDca: true }).views).toEqual(['U', 'D', 'MM'])
	})

	it('uses nothing on a Compact when nothing is ticked, and ignores a typed layer list there', () => {
		expect(parseConnectionConfig({ model: 'compact' }).views).toEqual([])
		expect(parseConnectionConfig({ model: 'compact', layers: '1-4' }).views).toEqual([])
		expect(parseConnectionConfig({ model: 'compact', layers: '1-4, abc' }).ignoredLayers).toEqual([])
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

	it('has no layer checkboxes, and keeps 3 view checkboxes for WING Compact only', () => {
		expect(CONNECTION_CONFIG_FIELDS.some((f) => /^layer\d+$/.test(f.id))).toBe(false)
		expect(checkboxes(`$(options:model) != 'compact'`)).toEqual([])
		expect(checkboxes(`$(options:model) == 'compact'`).map((f) => [f.id, f.label])).toEqual([
			['compactUser', 'User (U1–U4)'],
			['compactDca', 'DCA (D1–D4)'],
			['compactMain', 'Main/Matrix (MM)'],
		])
	})
})

/**
 * The ids of the connection fields Companion shows for these options, in order.
 * Evaluates each field's isVisibleExpression the way Companion does for these simple expressions.
 */
function visibleFieldIds(options: Record<string, unknown>): string[] {
	return CONNECTION_CONFIG_FIELDS.filter((f) => {
		if (f.isVisibleExpression === undefined) return true
		return f.isVisibleExpression.split(' && ').every((term) => {
			const m = /^\$\(options:(\w+)\)(?: (==|!=) '([^']*)')?$/.exec(term)
			if (!m) throw new Error(`Unexpected visibility expression: ${term}`)
			const [, id, op, value] = m
			if (op === undefined) return Boolean(options[id])
			return op === '==' ? options[id] === value : options[id] !== value
		})
	}).map((f) => f.id)
}

describe('connection settings as shown', () => {
	it('shows only the everyday fields, in order, until advanced settings are ticked', () => {
		expect(visibleFieldIds({ model: 'full', eventSource: 'native', showAdvanced: false })).toEqual([
			'model',
			'address',
			'layers',
			'startPage',
			'showAdvanced',
		])
	})

	it('shows the five advanced fields after Show advanced settings, Native port only for native', () => {
		expect(visibleFieldIds({ model: 'rack', eventSource: 'native', showAdvanced: true })).toEqual([
			'model',
			'address',
			'layers',
			'startPage',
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

	it('shows the Compact views and button grid for a WING Compact', () => {
		expect(visibleFieldIds({ model: 'compact', eventSource: 'osc-subscription', showAdvanced: false })).toEqual([
			'model',
			'address',
			'compactViewsInfo',
			'compactUser',
			'compactDca',
			'compactMain',
			'startPage',
			'compactGrid',
			'showAdvanced',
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
			startPage: 'First page',
			compactGrid: 'Button grid',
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
			config: { address: '10.0.0.5', model: 'compact', compactUser: true },
		})
		const rack = discoveredConnection(parseInfoReply('WING,10.0.0.6,Stage,wing-rack,S2,3.1.1')!)
		expect(rack.config).toEqual({ address: '10.0.0.6', model: 'rack', layers: '1' })
		// The prefilled layer and tick are read back as the first view
		expect(parseConnectionConfig(rack.config).views).toEqual(['1'])
		expect(parseConnectionConfig(compact.config).views).toEqual(['U'])
	})
})
