import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOST_AFTER_MS, WingLink, type WingValue } from '../wing/link.js'
import { SimulatedWing } from './simulated-wing.js'
import { during, elapse, SimulatedAdapter, useSimulatedTime } from './simulated-adapter.js'

const PART = '/$ctl/user/U1/1/bu'
const NAME = `${PART}/name`
const MODE = `${PART}/mode`
const LED = '/$ctl/user/U1/1/led'
const VAL = `${PART}/val`

describe('WingLink', () => {
	let wing: SimulatedWing
	let adapter: SimulatedAdapter
	let link: WingLink
	let changes: Array<[string, WingValue]>

	async function read(path: string) {
		return during(link.read(path))
	}

	async function drop(meanwhile?: () => void): Promise<void> {
		wing.silent = true
		await elapse(LOST_AFTER_MS + 1000)
		meanwhile?.()
		wing.silent = false
		await elapse(1000)
	}

	beforeAll(() => {
		globalThis.SURFACE_LOGGER = () => undefined
	})

	beforeEach(async () => {
		useSimulatedTime()
		wing = new SimulatedWing('wing-compact', { [NAME]: 'Orig', [MODE]: 'MUTE', [LED]: '0', [VAL]: '0' })
		adapter = new SimulatedAdapter(wing)
		link = new WingLink(adapter)
		changes = []
		link.on('change', (path, value) => changes.push([path, value]))
		link.start()
		await elapse(10)
	})

	afterEach(() => {
		link.stop()
		vi.useRealTimers()
	})

	describe('reading', () => {
		it('tells our own write from the engineer’s', async () => {
			link.write(NAME, 'Go')
			expect(await read(NAME)).toEqual({ value: 'Go', whose: 'ours' })
			wing.consoleSet(NAME, 'Eng')
			expect(await read(NAME)).toEqual({ value: 'Eng', whose: 'not-ours' })
		})

		it('answers unreachable while the console is lost, and never rejects', async () => {
			wing.silent = true
			await elapse(LOST_AFTER_MS + 1000)
			expect(await read(NAME)).toEqual({ value: undefined, whose: 'unreachable' })
		})

		it('finds a write lost when the console still shows our earlier value, and sends it again only when asked', async () => {
			link.write(NAME, 'Go')
			wing.losesSet = () => true
			link.write(NAME, 'Stop')
			wing.losesSet = null
			expect(await read(NAME)).toEqual({ value: 'Go', whose: 'lost' })
			await elapse(10)
			expect(wing.values.get(NAME)).toBe('Go')
			link.resendLatest(NAME)
			expect(wing.values.get(NAME)).toBe('Stop')
		})

		it('does not send a lost mode again: a take-back writes it with ch, cc and val', async () => {
			link.write(MODE, 'MIDICCP')
			wing.losesSet = () => true
			link.write(MODE, 'MUTE')
			wing.losesSet = null
			expect(await read(MODE)).toEqual({ value: 'MIDICCP', whose: 'not-ours' })
			expect(wing.values.get(MODE)).toBe('MIDICCP')
		})

		it('counts an earlier LED value of ours as a lost write only after a drop', async () => {
			link.write(LED, 1)
			link.write(LED, 0)
			wing.values.set(LED, '1')
			expect(await read(LED)).toEqual({ value: '1', whose: 'not-ours' })

			await drop()
			expect(await read(LED)).toEqual({ value: '1', whose: 'lost' })
		})

		it('reads again a value that may be a write of ours still on its way', async () => {
			link.write(NAME, 'Go')
			link.write(NAME, 'Stop')
			wing.values.set(NAME, 'Go')
			const reading = link.read(NAME)
			await elapse(5)
			wing.values.set(NAME, 'Stop')
			expect(await during(reading)).toEqual({ value: 'Stop', whose: 'ours' })
		})

		it('leaves alone a value that changed while it was read again', async () => {
			link.write(NAME, 'Go')
			link.write(NAME, 'Stop')
			wing.values.set(NAME, 'Go')
			const reading = link.read(NAME)
			await elapse(5)
			wing.values.set(NAME, 'Eng')
			expect(await during(reading)).toEqual({ value: 'Eng', whose: 'in-flight' })
		})
	})

	describe('reconnecting', () => {
		it('holds the writes left over from a drop until the reconnect check is done, then sends every one', async () => {
			link.write(NAME, 'Go')
			await drop(() => {
				link.write(NAME, 'Stop')
				link.write(MODE, 'MIDICCP')
				wing.values.set(MODE, 'SOF')
			})
			expect(link.isReachable).toBe(true)
			expect(wing.values.get(NAME)).toBe('Go')
			expect(wing.values.get(MODE)).toBe('SOF')
			link.resendUnconfirmed()
			expect(wing.values.get(NAME)).toBe('Stop')
			expect(wing.values.get(MODE)).toBe('MIDICCP')
		})

		it('does not send a write left over from a drop once the same path was written again', async () => {
			await drop(() => link.write(NAME, 'Go'))
			link.write(NAME, 'Stop')
			link.resendUnconfirmed()
			expect(wing.values.get(NAME)).toBe('Stop')
		})

		it('drops the writes left over from a drop when told to', async () => {
			link.write(NAME, 'Go')
			await drop(() => link.write(NAME, 'Stop'))
			link.dropUnconfirmed()
			link.resendUnconfirmed()
			expect(wing.values.get(NAME)).toBe('Go')
		})

		it('sends nothing left over from a drop to a different console', async () => {
			link.write(NAME, 'Go')
			wing.silent = true
			await elapse(LOST_AFTER_MS + 1000)
			link.write(NAME, 'Stop')
			const other = new SimulatedWing('wing-compact', { [NAME]: 'Other' }, 'OTHER')
			adapter.wing = other
			await elapse(1000)
			expect(link.isReachable).toBe(true)
			link.resendUnconfirmed()
			expect(other.setsTo(NAME)).toEqual([])
		})

		it('is unreachable on a drop, and may have missed changes', async () => {
			const events: string[] = []
			link.on('unreachable', () => events.push('unreachable'))
			link.on('may-have-missed', () => events.push('may-have-missed'))
			wing.silent = true
			await elapse(LOST_AFTER_MS + 1000)
			expect(events).toEqual(['may-have-missed', 'unreachable'])
			expect(link.isReachable).toBe(false)
		})
	})

	describe('changes', () => {
		it('reports changes made on the console, never our own writes', async () => {
			wing.values.set(MODE, 'MIDICCP')
			link.watch([VAL])
			link.write(VAL, 126)
			wing.consoleSet(VAL, '127')
			await elapse(100)
			expect(changes).toEqual([[VAL, 127]])
		})

		it('fills in a native text change with its value', async () => {
			link.watch([NAME])
			wing.consoleSet(NAME, 'Eng')
			await elapse(10)
			expect(changes).toEqual([[NAME, 'Eng']])
		})

		it('takes a native label that reads as a number for text', async () => {
			link.watch([NAME])
			for (const label of ['+1', '1.0', '007']) {
				link.write(NAME, label)
				await elapse(500)
			}
			wing.consoleSet(NAME, '05')
			await elapse(10)
			expect(changes).toEqual([[NAME, '05']])
		})

		it('reports an engineer’s label that matches a label of ours from a moment ago', async () => {
			link.watch([NAME])
			link.write(NAME, 'Go')
			await elapse(500)
			link.write(NAME, 'Stop')
			await elapse(500)
			wing.consoleSet(NAME, 'Go')
			await elapse(10)
			expect(changes).toEqual([[NAME, 'Go']])
		})

		it('resolves native ids again after a mode change it wrote or reported', async () => {
			link.watch([VAL, MODE])
			link.write(MODE, 'MIDICCP')
			await elapse(100)
			wing.press(PART)
			wing.release(PART)
			await elapse(10)
			wing.consoleSet(MODE, 'MIDICCT')
			await elapse(10)
			wing.press(PART)
			await elapse(10)
			expect(changes).toEqual([
				[VAL, 127],
				[VAL, 0],
				[MODE, 'MIDICCT'],
				[VAL, 127],
			])
		})

		it('stops listening when it watches nothing', () => {
			link.watch([VAL])
			link.watch([])
			expect(adapter.isListening).toBe(false)
		})
	})
})
