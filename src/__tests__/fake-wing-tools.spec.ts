import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCommand, USAGE } from '../../tools/fake-wing-commands.ts'
import { parseModelOption, parsePortOption } from '../../tools/options.ts'
import { DEFAULT_CONNECTION_CONFIG } from '../config.js'
import { WingConsole } from '../console.js'
import { WingLink } from '../wing/link.js'
import { subscriptionAdapter } from '../wing/osc-adapter.js'
import { fakeInitialValues, FakeWing } from './fake-wing.js'

const fake = (model: string) => new FakeWing(model, fakeInitialValues(model))

describe('the fake Compact', () => {
	it('starts in USER mode, so the surface sees its buttons', async () => {
		const wing = fake('wing-compact')
		await wing.start()
		const config = { ...DEFAULT_CONNECTION_CONFIG, model: 'compact' as const, views: ['U'], address: '127.0.0.1' }
		const console_ = new WingConsole(config, new WingLink(subscriptionAdapter({ ...config, oscPort: wing.port })))
		try {
			const ready = new Promise((resolve) => console_.once('ready', resolve))
			console_.start()
			await ready
			expect(console_.activeView).toBe(0)
		} finally {
			await console_.stop()
			wing.stop()
		}
	})
})

describe('runCommand', () => {
	beforeEach(() => vi.useFakeTimers())
	afterEach(() => vi.useRealTimers())

	it('presses, releases and taps a button, the upper one unless told otherwise', () => {
		const wing = fake('ngc-full')
		for (const part of ['bu', 'bd']) wing.consoleSet(`/$ctl/user/1/2/${part}/mode`, 'MIDICCP')
		runCommand(wing, 'press 1/2')
		expect(wing.values.get('/$ctl/user/1/2/bu/val')).toBe('127')
		runCommand(wing, 'release 1/2')
		expect(wing.values.get('/$ctl/user/1/2/bu/val')).toBe('0')
		runCommand(wing, 'tap 1/2/bd')
		expect(wing.values.get('/$ctl/user/1/2/bd/val')).toBe('127')
		vi.advanceTimersByTime(200)
		expect(wing.values.get('/$ctl/user/1/2/bd/val')).toBe('0')
	})

	it('turns an encoder, within 0 to 127', () => {
		const wing = fake('ngc-full')
		wing.consoleSet('/$ctl/user/1/1/enc/mode', 'MIDICC')
		wing.consoleSet('/$ctl/user/1/1/enc/val', 64)
		runCommand(wing, 'turn 1/1 +3')
		expect(wing.values.get('/$ctl/user/1/1/enc/val')).toBe('67')
		runCommand(wing, 'turn 1/1/enc -100')
		expect(wing.values.get('/$ctl/user/1/1/enc/val')).toBe('0')
	})

	it('selects a layer on a WING, and a custom control mode on a Compact', () => {
		const full = fake('ngc-full')
		const compact = fake('wing-compact')
		runCommand(full, 'layer 16')
		runCommand(compact, 'mode dca')
		expect(full.values.get('/$ctl/user/sel')).toBe('16')
		expect(compact.values.get('/$ctl/cfg/cscmode')).toBe('DCA')
		expect(runCommand(full, 'mode DCA')).toBe(USAGE)
		expect(runCommand(compact, 'layer 2')).toBe(USAGE)
	})

	it.each([
		'press',
		'release',
		'tap',
		'turn',
		'press ZZ/9',
		'press 1/1/enc',
		'turn 1/1 x',
		'layer 17',
		'get',
		'nonsense',
	])('answers "%s" with the usage and changes nothing', (line) => {
		const wing = fake('ngc-full')
		const before = new Map(wing.values)
		expect(runCommand(wing, line)).toBe(USAGE)
		expect(wing.values).toEqual(before)
	})
})

describe('the options of the fakes', () => {
	it('reads a port, 0 for any free one', () => {
		expect(parsePortOption('--port', '2223')).toBe(2223)
		expect(parsePortOption('--port', '0')).toBe(0)
	})

	it.each(['abc', '99999', '-1', '', '80.5'])('refuses the port "%s", naming the option', (text) => {
		expect(() => parsePortOption('--http', text)).toThrow('--http')
	})

	it('refuses a model it does not know', () => {
		expect(parseModelOption('wing-rack')).toBe('wing-rack')
		expect(() => parseModelOption('nonsense')).toThrow('wing-compact, ngc-full, wing-rack')
	})
})
