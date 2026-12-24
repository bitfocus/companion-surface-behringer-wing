import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WingConsole } from '../console.js'
import { DEFAULT_CONNECTION_CONFIG, type ConnectionConfig } from '../config.js'
import type { View } from '../wing/banks.js'
import { fakeInitialValues } from './fake-wing.js'
import { SimulatedWing } from './simulated-wing.js'
import { during, elapse, simulatedConsole, useSimulatedTime, type EventSemantics } from './simulated-adapter.js'

const drawn = { names: true, colors: true }
const go = { text: 'Go', color: '#ff0000' }
const empty = { text: '', color: '#000000' }
const BU = '/$ctl/user/1/1/bu'
const COLUMN = '/$ctl/user/1/1'

let wing: SimulatedWing
let console_: WingConsole
let views: View[]
let inputs: string[]

function engineersWing(): SimulatedWing {
	return new SimulatedWing('ngc-full', {
		...fakeInitialValues('ngc-full'),
		[`${BU}/mode`]: 'MUTE',
		[`${BU}/name`]: 'Engineer',
		[`${COLUMN}/col`]: '5',
		[`${COLUMN}/led`]: '0',
		'/$ctl/user/sel': '1',
	})
}

async function connect(config: Partial<ConnectionConfig> = {}, semantics?: EventSemantics): Promise<void> {
	wing = engineersWing()
	console_ = simulatedConsole(wing, { ...DEFAULT_CONNECTION_CONFIG, views: ['1'], ...config }, { semantics }).console_
	console_.on('ready', (_info, v) => (views = v))
	inputs = []
	console_.attach({ onInput: (input) => inputs.push(input.type) })
	console_.start()
	await elapse(100)
}

function draw(display: typeof go, options = drawn): void {
	console_.controls.draw({ bank: views[0].banks[0], column: 1, part: 'bu' }, display, options)
}

beforeEach(() => useSimulatedTime())
afterEach(async () => {
	await during(console_.stop())
	vi.useRealTimers()
})

describe('found by the soak harness', () => {
	it('a button first used while its column is taken back does not keep the COMPANION label', async () => {
		await connect()
		console_.controls.draw(
			{ bank: views[0].banks[0], column: 1, part: 'enc' },
			{ text: 'Gain', color: undefined },
			drawn,
		)
		await elapse(1000)
		wing.consoleSet(`${COLUMN}/col`, 3)
		await elapse(0)
		draw(go)
		await elapse(100)
		expect(wing.values.get(`${COLUMN}/enc/name`)).toBe('COMPANION')
		await elapse(30000)
		expect(wing.values.get(`${BU}/name`)).toBe('Go')
	})

	it('a control first used during a short network drop is claimed after it', async () => {
		await connect()
		wing.silent = true
		draw(go)
		// Shorter than the 10 s after which the console counts as lost
		await elapse(8000)
		wing.silent = false
		await elapse(60000)
		expect([wing.values.get(`${BU}/mode`), wing.values.get(`${BU}/name`)]).toEqual(['MIDICCP', 'Go'])
	})

	it('of two snapshot recalls in quick succession, the later mode is the original', async () => {
		await connect()
		draw(go)
		await elapse(1000)
		wing.consoleSet(`${BU}/mode`, 'SOF')
		await elapse(900)
		// A snapshot has the column's LED too, here against what the blink shows now
		wing.consoleSet(`${COLUMN}/led`, wing.values.get(`${COLUMN}/led`) === '1' ? 0 : 1)
		wing.consoleSet(`${BU}/mode`, 'TAP')
		await elapse(60)
		wing.consoleSet(`${BU}/mode`, 'MUTE')
		await elapse(30000)
		await during(console_.stop())
		expect(wing.values.get(`${BU}/mode`)).toBe('MUTE')
	})

	it('a label typed on the WING just before Companion empties the button is kept', async () => {
		await connect()
		draw(go)
		await elapse(1000)
		wing.consoleSet(`${BU}/name`, 'Newest')
		await elapse(1)
		draw(empty)
		await elapse(20000)
		expect(wing.values.get(`${BU}/name`)).toBe('Newest')
	})

	it('a colour set on the WING right after a warning is kept, also when it is the red of the warning', async () => {
		await connect()
		draw({ text: 'Go', color: '#00ff00' })
		await elapse(1000)
		wing.consoleSet(`${BU}/mode`, 'SOF')
		await elapse(6500)
		expect(wing.values.get(`${COLUMN}/col`)).not.toBe('9')
		wing.consoleSet(`${COLUMN}/col`, 9)
		await elapse(30000)
		await during(console_.stop())
		expect(wing.values.get(`${COLUMN}/col`)).toBe('9')
	})

	it('a set menu left while PAGE LOCK? starts on it keeps no warning', async () => {
		await connect({ homeLayer: '1', views: [] })
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' as const }
		console_.controls.drawnByPlugin([{ ...button, kind: 'menu', display: { text: 'SET 1', color: undefined } }])
		await elapse(1000)
		console_.controls.showPageLockWarning(0)
		console_.controls.drawnByPlugin([])
		await elapse(20000)
		await during(console_.stop())
		expect([wing.values.get(`${BU}/name`), wing.values.get(`${COLUMN}/col`)]).toEqual(['Engineer', '5'])
	})

	it('a label typed just after the button was put in a MIDI mode is kept as the original', async () => {
		await connect()
		draw(go)
		await elapse(1000)
		wing.consoleSet(`${BU}/mode`, 'MIDICCT')
		await elapse(30)
		wing.consoleSet(`${BU}/name`, 'Newest')
		await elapse(30000)
		await during(console_.stop())
		expect(wing.values.get(`${BU}/name`)).toBe('Newest')
	})

	it('a control held only for a warning gets its own label back, not a blank one', async () => {
		await connect()
		draw(go)
		await elapse(1000)
		// Companion has not drawn the lower button
		wing.consoleSet(`${COLUMN}/bd/name`, 'Lower')
		console_.controls.showPageLockWarning(0)
		await elapse(1000)
		draw(empty)
		await elapse(20000)
		expect(wing.values.get(`${COLUMN}/bd/name`)).toBe('Lower')
		expect([wing.values.get(`${BU}/name`), wing.values.get(`${COLUMN}/col`)]).toEqual(['Engineer', '5'])
	})

	it("another button of the column used after a page change in a long drop keeps the column's colour", async () => {
		await connect()
		draw(go)
		// Still claimed after the drop, so checked before the give-back is sent again
		console_.controls.draw({ bank: views[0].banks[0], column: 2, part: 'bu' }, go, drawn)
		await elapse(1000)
		wing.silent = true
		await elapse(3000)
		draw(empty)
		await elapse(6500)
		console_.controls.draw({ bank: views[0].banks[0], column: 1, part: 'bd' }, { text: 'Low', color: '#00ff00' }, drawn)
		await elapse(6500)
		wing.silent = false
		await elapse(20000)
		expect(wing.values.get(`${COLUMN}/bd/name`)).toBe('Low')
		await during(console_.stop())
		expect(wing.values.get(`${COLUMN}/col`)).toBe('5')
	})

	it('a snapshot recalled while a button in a MIDI mode is claimed becomes the original', async () => {
		await connect()
		wing.consoleSet(`${BU}/mode`, 'MIDICCT')
		draw(go)
		await elapse(500)
		wing.consoleSet(`${BU}/mode`, 'SOF')
		wing.consoleSet(`${BU}/name`, 'Recalled')
		wing.consoleSet(`${COLUMN}/col`, 7)
		await elapse(20000)
		expect(wing.values.get(`${BU}/mode`)).toBe('MIDICCP')
		await during(console_.stop())
		expect(['bu/mode', 'bu/name', 'col'].map((setting) => wing.values.get(`${COLUMN}/${setting}`))).toEqual([
			'SOF',
			'Recalled',
			'7',
		])
	})

	it('a mode set while a change to a MIDI mode is taken back becomes the original', async () => {
		await connect()
		draw(go)
		await elapse(1000)
		wing.consoleSet(`${BU}/mode`, 'MIDICCT')
		await elapse(500)
		wing.consoleSet(`${BU}/mode`, 'SOF')
		await elapse(20000)
		await during(console_.stop())
		expect(wing.values.get(`${BU}/mode`)).toBe('SOF')
	})

	it('a recalled red on a layer not shown yet is kept as the original although a warning has shown it', async () => {
		await connect()
		// As the start scan claims a layer that is not shown
		draw(go, { names: false, colors: false })
		await elapse(1000)
		wing.consoleSet(`${BU}/mode`, 'SOF')
		await elapse(10000)
		wing.consoleSet(`${COLUMN}/col`, 9)
		wing.consoleSet(`${BU}/mode`, 'TAP')
		await elapse(10000)
		draw(go)
		await elapse(1000)
		draw(empty)
		await elapse(1000)
		expect(wing.values.get(`${COLUMN}/col`)).toBe('9')
	})

	it('with the OSC Subscription, a release lost in a drop under a second still reaches Companion', async () => {
		await connect({ eventSource: 'osc-subscription' }, 'subscription')
		draw(go)
		await elapse(1000)
		wing.press(BU)
		await elapse(100)
		expect(inputs).toEqual(['down'])
		wing.silent = true
		wing.release(BU)
		await elapse(200)
		wing.silent = false
		await elapse(30000)
		expect(inputs).toEqual(['down', 'up'])
	})

	it('a short tap just after Companion turns the button dark is released in Companion', async () => {
		await connect()
		draw(go)
		await elapse(1000)
		draw({ text: 'Go', color: '#000000' })
		await elapse(20)
		wing.press(BU)
		await elapse(60)
		wing.release(BU)
		await elapse(20000)
		expect(inputs).toEqual(['down', 'up'])
	})

	it('a button held longer than the check is not released', async () => {
		await connect()
		draw(go)
		await elapse(1000)
		wing.press(BU)
		await elapse(35000)
		expect(inputs).toEqual(['down'])
		wing.release(BU)
		await elapse(100)
		expect(inputs).toEqual(['down', 'up'])
	})
})
