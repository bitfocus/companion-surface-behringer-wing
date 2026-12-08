import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { WingLink, type WingValue } from '../wing/link.js'
import type { SetTimer } from '../navigator/pages.js'
import { MemoryAdapter } from './memory-adapter.js'

const NAME = '/$ctl/user/U1/1/bu/name'
const MODE = '/$ctl/user/U1/1/bu/mode'
const LED = '/$ctl/user/U1/1/led'
const VAL = '/$ctl/user/U1/1/bu/val'

class ManualClock {
	time = 0
	readonly #timers = new Set<{ at: number; fn: () => void }>()
	readonly now = (): number => this.time
	readonly setTimer: SetTimer = (fn, ms) => {
		const timer = { at: this.time + ms, fn }
		this.#timers.add(timer)
		return () => this.#timers.delete(timer)
	}

	async advance(ms: number): Promise<void> {
		const end = this.time + ms
		for (;;) {
			await flush()
			const next = [...this.#timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0]
			if (!next) break
			this.#timers.delete(next)
			this.time = next.at
			next.fn()
		}
		this.time = end
		await flush()
	}
}

async function flush(): Promise<void> {
	await new Promise((resolve) => setImmediate(resolve))
}

describe('WingLink', () => {
	let clock: ManualClock
	let wing: MemoryAdapter
	let link: WingLink
	let changes: Array<[string, WingValue]>

	/** A value we wrote within the last seconds is read again after a moment. */
	async function readAfterRereads(path: string) {
		const reading = link.read(path)
		await clock.advance(100)
		return reading
	}

	beforeAll(() => {
		globalThis.SURFACE_LOGGER = () => undefined
	})

	beforeEach(() => {
		clock = new ManualClock()
		wing = new MemoryAdapter({ [NAME]: 'Orig', [MODE]: 'MUTE', [LED]: '0', [VAL]: '0' })
		link = new WingLink(wing, { now: clock.now, setTimer: clock.setTimer })
		changes = []
		link.on('change', (path, value) => changes.push([path, value]))
		link.start()
		wing.connect()
	})

	describe('reading', () => {
		it('tells our own write from the engineer’s', async () => {
			link.write(NAME, 'Go')
			expect(await link.read(NAME)).toEqual({ value: 'Go', whose: 'ours' })
			wing.consoleSet(NAME, 'Eng')
			expect(await link.read(NAME)).toEqual({ value: 'Eng', whose: 'not-ours' })
		})

		it('answers unreachable while the console is lost, and never rejects', async () => {
			wing.drop()
			expect(await link.read(NAME)).toEqual({ value: undefined, whose: 'unreachable' })
		})

		it('sends a lost write again when the console still shows our earlier value', async () => {
			link.write(NAME, 'Go')
			wing.losing = true
			link.write(NAME, 'Stop')
			wing.losing = false
			expect(await readAfterRereads(NAME)).toEqual({ value: 'Go', whose: 'lost' })
			expect(wing.values.get(NAME)).toBe('Stop')
		})

		it('does not send a lost mode again: a take-back writes it with ch, cc and val', async () => {
			link.write(MODE, 'MIDICCP')
			wing.losing = true
			link.write(MODE, 'MUTE')
			wing.losing = false
			expect(await readAfterRereads(MODE)).toEqual({ value: 'MIDICCP', whose: 'not-ours' })
			expect(wing.values.get(MODE)).toBe('MIDICCP')
		})

		it('counts an earlier LED value of ours as a lost write only after a drop', async () => {
			link.write(LED, 1)
			link.write(LED, 0)
			wing.values.set(LED, '1')
			expect(await readAfterRereads(LED)).toEqual({ value: '1', whose: 'not-ours' })

			wing.drop()
			wing.connect()
			await clock.advance(0)
			expect(await readAfterRereads(LED)).toEqual({ value: '1', whose: 'lost' })
			expect(wing.values.get(LED)).toBe('0')
		})

		it('reads again a value that may be a write of ours still on its way', async () => {
			link.write(NAME, 'Go')
			link.write(NAME, 'Stop')
			wing.values.set(NAME, 'Go')
			const reading = link.read(NAME)
			await flush()
			wing.values.set(NAME, 'Stop')
			await clock.advance(100)
			expect(await reading).toEqual({ value: 'Stop', whose: 'ours' })
		})

		it('leaves alone a value that changed while it was read again', async () => {
			link.write(NAME, 'Go')
			link.write(NAME, 'Stop')
			wing.values.set(NAME, 'Go')
			const reading = link.read(NAME)
			await flush()
			wing.values.set(NAME, 'Eng')
			await clock.advance(100)
			expect(await reading).toEqual({ value: 'Eng', whose: 'in-flight' })
		})
	})

	describe('reconnecting', () => {
		it('settles the writes left over from a drop before it is reachable again', async () => {
			link.write(NAME, 'Go')
			link.write(LED, 1)
			wing.drop()
			link.write(NAME, 'Stop')
			link.write(LED, 0)
			wing.values.set(LED, '1')
			wing.values.set(MODE, 'SOF')
			link.write(MODE, 'MIDICCP')
			wing.values.set(NAME, 'Go')

			const reachable: string[] = []
			link.on('reachable', () => reachable.push(wing.values.get(NAME)!))
			wing.connect()
			await clock.advance(0)
			// The console still showed our earlier name and LED: sent again. The mode was the engineer's: dropped
			expect(reachable).toEqual(['Stop'])
			expect(wing.values.get(LED)).toBe('0')
			expect(wing.values.get(MODE)).toBe('SOF')
		})

		it('sends nothing left over from a drop to a different console', async () => {
			link.write(NAME, 'Go')
			wing.drop()
			link.write(NAME, 'Stop')
			wing.connect({
				address: 'memory',
				name: 'Other',
				modelString: 'wing-compact',
				model: 'compact',
				serial: 'OTHER',
				firmware: '3.1.1',
			})
			await clock.advance(0)
			expect(wing.values.get(NAME)).toBe('Go')
		})

		it('is unreachable on a drop, and may have missed changes', () => {
			const events: string[] = []
			link.on('unreachable', () => events.push('unreachable'))
			link.on('may-have-missed', () => events.push('may-have-missed'))
			wing.drop()
			expect(events).toEqual(['may-have-missed', 'unreachable'])
			expect(link.isReachable).toBe(false)
		})
	})

	describe('changes', () => {
		it('reports changes made on the console, never our own writes', async () => {
			wing.echo = true
			link.write(VAL, 126)
			wing.consoleSet(VAL, '127')
			await flush()
			expect(changes).toEqual([[VAL, 127]])
		})

		it('fills in a native text change with its value', async () => {
			wing.consoleSet(NAME, 'Eng')
			await flush()
			expect(changes).toEqual([[NAME, 'Eng']])
		})

		it('resolves native ids again after a mode change it wrote or reported', async () => {
			link.watch([VAL])
			link.write(MODE, 'MIDICCP')
			await clock.advance(0)
			expect(wing.listened).toEqual([[VAL], [VAL]])
			wing.consoleSet(MODE, 'MUTE')
			await clock.advance(0)
			expect(wing.listened).toEqual([[VAL], [VAL], [VAL]])
		})

		it('stops listening when it watches nothing', () => {
			link.watch([VAL])
			link.watch([])
			expect(wing.listened).toEqual([[VAL], []])
		})
	})
})
