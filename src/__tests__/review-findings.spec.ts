import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WingConsole } from '../console.js'
import { DEFAULT_CONNECTION_CONFIG, type ConnectionConfig } from '../config.js'
import type { View } from '../wing/banks.js'
import { fakeInitialValues } from './fake-wing.js'
import { SimulatedWing } from './simulated-wing.js'
import { during, elapse, simulatedConsole, useSimulatedTime, type SimulatedAdapter } from './simulated-adapter.js'

const drawn = { names: true, colors: true }
const go = { text: 'Go', color: '#ff0000' }
const empty = { text: '', color: '#000000' }
const BU = '/$ctl/user/1/1/bu'
const COLUMN = '/$ctl/user/1/1'

let wing: SimulatedWing
let console_: WingConsole
let views: View[]
let adapter: SimulatedAdapter
let takenBack: number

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

async function connect(config: Partial<ConnectionConfig> = {}): Promise<void> {
	wing = engineersWing()
	const connection = simulatedConsole(wing, { ...DEFAULT_CONNECTION_CONFIG, views: ['1'], ...config })
	console_ = connection.console_
	adapter = connection.adapter
	console_.on('ready', (_info, v) => (views = v))
	takenBack = 0
	console_.on('takenBack', () => takenBack++)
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

describe('found by the review of the fixes', () => {
	it('a late echo of our own label is no edit when the next label was lost in a short drop', async () => {
		await connect()
		draw({ text: '10:00:01', color: '#ff0000' })
		await elapse(5000)
		wing.echoRemoteSets = false
		draw({ text: '10:00:02', color: '#ff0000' })
		await elapse(1000)
		wing.losesSet = (path) => path === `${BU}/name`
		draw({ text: '10:00:03', color: '#ff0000' })
		await elapse(100)
		wing.losesSet = null
		// The native stream resends what the drop held up
		adapter.emit('value', `${BU}/name`, NaN)
		await elapse(500)
		wing.echoRemoteSets = true
		expect([takenBack, wing.values.get(`${BU}/name`)]).toEqual([0, '10:00:03'])
		await during(console_.stop())
		expect(wing.values.get(`${BU}/name`)).toBe('Engineer')
	})

	it('a late echo of our own colour is no edit when the next colour was lost in a short drop', async () => {
		await connect()
		draw(go)
		await elapse(5000)
		wing.echoRemoteSets = false
		draw({ text: 'Go', color: '#00ff00' })
		await elapse(1000)
		const green = Number(wing.values.get(`${COLUMN}/col`))
		wing.losesSet = (path) => path === `${COLUMN}/col`
		draw(go)
		await elapse(100)
		wing.losesSet = null
		adapter.emit('value', `${COLUMN}/col`, green)
		await elapse(500)
		wing.echoRemoteSets = true
		expect(takenBack).toBe(0)
		await during(console_.stop())
		expect(wing.values.get(`${COLUMN}/col`)).toBe('5')
	})

	it('a button emptied during a check is given back when the connection stops, even without a restore', async () => {
		await connect({ restoreOnClose: false })
		draw(go)
		await elapse(5000)
		wing.consoleSet(`${BU}/mode`, 'MIDICCT')
		await elapse(1)
		draw(empty)
		await elapse(50)
		await during(console_.stop())
		expect(wing.values.get(`${BU}/mode`)).not.toBe('MIDICCP')
	})

	it('a snapshot recalled just before the set menu is left is kept', async () => {
		await connect({ homeLayer: '1', views: [] })
		const button = { bank: views[0].banks[0], column: 1, part: 'bu' as const }
		console_.controls.drawnByPlugin([{ ...button, kind: 'menu', display: { text: 'SET 1', color: undefined } }])
		await elapse(5000)
		wing.recall({ [`${BU}/mode`]: 'SOF', [`${BU}/name`]: 'Recalled', [`${COLUMN}/col`]: 7 })
		await elapse(1)
		console_.controls.drawnByPlugin([])
		await elapse(20000)
		expect(['bu/mode', 'bu/name', 'col'].map((setting) => wing.values.get(`${COLUMN}/${setting}`))).toEqual([
			'SOF',
			'Recalled',
			'7',
		])
	})

	it('a colour set during a slow take-back is kept with "Write button colours" off', async () => {
		await connect()
		draw(go, { names: true, colors: false })
		await elapse(2000)
		wing.consoleSet(`${BU}/mode`, 'MIDICCT')
		await elapse(500)
		wing.consoleSet(`${COLUMN}/col`, 3)
		await elapse(20000)
		expect(wing.values.get(`${COLUMN}/col`)).toBe('3')
	})

	it('a warning whose end was lost is cleared on a layer not shown yet', async () => {
		await connect()
		draw(go, { names: false, colors: false })
		await elapse(1000)
		wing.consoleSet(`${BU}/mode`, 'SOF')
		await elapse(3000)
		expect(wing.values.get(`${BU}/name`)).toBe('COMPANION')
		wing.losesSet = (path) => path === `${BU}/name` || path === `${COLUMN}/col`
		await elapse(3500)
		wing.losesSet = null
		await elapse(12000)
		expect([wing.values.get(`${BU}/name`), wing.values.get(`${COLUMN}/col`)]).toEqual(['Engineer', '5'])
	})
})
