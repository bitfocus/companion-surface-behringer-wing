import { describe, expect, it } from 'vitest'
import { isControlPath } from '../../tools/fake-wing-web/controls.ts'
import { snapshotValues } from '../../tools/fake-wing-web/snapshot.ts'
import { banksForModel } from '../wing/banks.js'
import { fakeInitialValues } from './fake-wing.js'

const initial = fakeInitialValues('wing-compact')
const BANKS = ['U1', 'U2', 'U3', 'U4', 'MM', 'D1', 'D2', 'D3', 'D4']

function parse(user: unknown): { values: Record<string, string>; warnings: string[] } {
	const warnings: string[] = []
	const values = snapshotValues(
		JSON.stringify({ ce_data: { user } }),
		BANKS,
		(path) => path in initial,
		(message) => warnings.push(message),
	)
	return { values, warnings }
}

describe('snapshotValues', () => {
	it('reads led, col, mode and name', () => {
		const { values, warnings } = parse({
			U1: { '1': { led: true, col: 18, bu: { mode: 'MUTE', name: 'Ünïcödé ✓' } } },
		})
		expect(values).toEqual({
			'/$ctl/user/U1/1/led': '1',
			'/$ctl/user/U1/1/col': '18',
			'/$ctl/user/U1/1/bu/mode': 'MUTE',
			'/$ctl/user/U1/1/bu/name': 'Ünïcödé ✓',
		})
		expect(warnings).toEqual([])
	})

	it('skips a null control with a warning', () => {
		const { values, warnings } = parse({ U1: { '1': null } })
		expect(values).toEqual({})
		expect(warnings).toHaveLength(1)
	})

	it('skips each field of the wrong type with one warning', () => {
		const { values, warnings } = parse({
			U1: {
				'1': { led: 1, col: 0, bu: { mode: 'MUTE', name: 'A|B' } },
				'2': { led: true, col: 19, bu: { name: '|Inv' } },
				'3': { led: false, col: '5', bu: { mode: 22, name: null } },
				'4': { col: 7, bu: 'x' },
			},
		})
		expect(values).toEqual({
			'/$ctl/user/U1/1/bu/mode': 'MUTE',
			'/$ctl/user/U1/1/bu/name': 'A|B',
			'/$ctl/user/U1/2/led': '1',
			'/$ctl/user/U1/2/bu/name': '|Inv',
			'/$ctl/user/U1/3/led': '0',
			'/$ctl/user/U1/4/col': '7',
		})
		expect(warnings.map((w) => w.split(' ')[2])).toEqual([
			'/$ctl/user/U1/1/led',
			'/$ctl/user/U1/1/col',
			'/$ctl/user/U1/2/col',
			'/$ctl/user/U1/3/col',
			'/$ctl/user/U1/3/bu/mode',
			'/$ctl/user/U1/3/bu/name',
			'/$ctl/user/U1/4/bu',
		])
	})

	it('ignores banks, columns and parts the model does not have', () => {
		const { values, warnings } = parse({
			'1': { '1': { led: true } },
			U1: { '5': { led: true }, '1': { enc: { mode: 7 } } },
		})
		expect(values).toEqual({})
		expect(warnings).toEqual([])
	})

	it('throws for JSON that is not an object', () => {
		expect(() =>
			snapshotValues(
				'null',
				BANKS,
				() => true,
				() => undefined,
			),
		).toThrow()
	})
})

describe('isControlPath', () => {
	const compact = banksForModel('compact')
	const full = banksForModel('full')

	it('accepts the parts a model has', () => {
		expect(isControlPath('/$ctl/user/U1/1/bu', compact, ['bu', 'bd'])).toBe(true)
		expect(isControlPath('/$ctl/user/16/4/bd', full, ['bu', 'bd'])).toBe(true)
		expect(isControlPath('/$ctl/user/1/1/enc', full, ['enc'])).toBe(true)
	})

	it('rejects banks, columns and parts the model does not have', () => {
		expect(isControlPath('/$ctl/user/ZZ/1/bu', compact, ['bu', 'bd'])).toBe(false)
		expect(isControlPath('/$ctl/user/1/1/bd', compact, ['bu', 'bd'])).toBe(false)
		expect(isControlPath('/$ctl/user/U1/1/bd', compact, ['bu', 'bd'])).toBe(false)
		expect(isControlPath('/$ctl/user/U1/1/enc', compact, ['enc'])).toBe(false)
		expect(isControlPath('/$ctl/user/U1/5/bu', compact, ['bu', 'bd'])).toBe(false)
		expect(isControlPath('/$ctl/user/1/1/enc', full, ['bu', 'bd'])).toBe(false)
	})
})
