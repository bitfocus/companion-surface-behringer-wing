import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TakeBackLog } from '../warning.js'
import { banksForModel } from '../wing/banks.js'

describe('TakeBackLog', () => {
	const [layer1, layer2, layer3] = banksForModel('full')
	const [u1] = banksForModel('compact')
	let lines: string[]
	let log: TakeBackLog

	beforeEach(() => {
		vi.useFakeTimers()
		lines = []
		log = new TakeBackLog((line) => lines.push(line))
	})

	afterEach(() => {
		log.stop()
		vi.useRealTimers()
	})

	it('logs one line per control taken back', () => {
		log.add({ bank: layer3, column: 1, parts: ['bu'], settings: ['bu/name'] })
		vi.advanceTimersByTime(2000)
		expect(lines).toEqual(['Layer 3, column 1, upper button was changed on the WING; Companion took it back'])
	})

	it("names every control of the column when the column's colour or LED changed", () => {
		log.add({ bank: layer1, column: 2, parts: ['enc', 'bd'], settings: ['col'] })
		vi.advanceTimersByTime(2000)
		expect(lines).toEqual([
			'Layer 1, column 2, encoder was changed on the WING; Companion took it back',
			'Layer 1, column 2, lower button was changed on the WING; Companion took it back',
		])
	})

	it('calls the only button of a Compact column "button"', () => {
		log.add({ bank: u1, column: 4, parts: ['bu'], settings: ['bu/mode'] })
		vi.advanceTimersByTime(2000)
		expect(lines).toEqual(['User 1, column 4, button was changed on the WING; Companion took it back'])
	})

	it('logs a burst, such as a snapshot recall, as one summary line', () => {
		for (const bank of [layer1, layer2]) {
			for (let column = 1; column <= 4; column++) {
				log.add({ bank, column, parts: ['bu', 'bd'], settings: ['bu/mode', 'bd/mode'] })
				vi.advanceTimersByTime(20)
			}
		}
		vi.advanceTimersByTime(2000)
		expect(lines).toEqual([
			'16 controls on Layer 1, Layer 2 were changed on the WING (a snapshot recall?); Companion took them back',
		])
	})

	it('logs take-backs far apart separately', () => {
		log.add({ bank: layer1, column: 1, parts: ['bu'], settings: ['bu/name'] })
		vi.advanceTimersByTime(5000)
		log.add({ bank: layer1, column: 2, parts: ['bu'], settings: ['bu/name'] })
		vi.advanceTimersByTime(5000)
		expect(lines).toHaveLength(2)
	})

	it('counts a column changed twice in a second as its controls, not as a recall', () => {
		log.add({ bank: layer1, column: 1, parts: ['bu', 'bd'], settings: ['col'] })
		vi.advanceTimersByTime(300)
		log.add({ bank: layer1, column: 1, parts: ['bu', 'bd'], settings: ['col'] })
		vi.advanceTimersByTime(2000)
		expect(lines).toEqual([
			'Layer 1, column 1, upper button was changed on the WING; Companion took it back',
			'Layer 1, column 1, lower button was changed on the WING; Companion took it back',
		])
	})
})
