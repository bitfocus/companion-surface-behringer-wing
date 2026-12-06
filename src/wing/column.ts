import type { ControlPart } from './banks.js'

/** WRP p.128–131 */
export type PartSettingKey = 'mode' | 'name'
/** WRP p.76 */
export type ColumnWideSetting = 'col' | 'led'
export type PartSetting = `${ControlPart}/${PartSettingKey}`
/** The settings Companion defends against changes made on the console. */
export type ColumnSetting = PartSetting | ColumnWideSetting

export function partSetting(part: ControlPart, key: PartSettingKey): PartSetting {
	return `${part}/${key}`
}

export function isColumnWide(setting: ColumnSetting): setting is ColumnWideSetting {
	return setting === 'col' || setting === 'led'
}

const PART_SETTINGS = new Map<PartSetting, { part: ControlPart; key: PartSettingKey }>(
	(['enc', 'bu', 'bd'] as const).flatMap((part) =>
		(['mode', 'name'] as const).map((key) => [partSetting(part, key), { part, key }] as const),
	),
)

export function parsePartSetting(setting: PartSetting): { part: ControlPart; key: PartSettingKey } {
	return PART_SETTINGS.get(setting)!
}

/** The column-wide settings are included: the column shares them with its other controls. */
export function settingsOfPart(part: ControlPart): ColumnSetting[] {
	return [partSetting(part, 'mode'), partSetting(part, 'name'), 'col', 'led']
}

/**
 * `col` and `led` are compared as numbers. A form we do not know counts as the same, so an unexpected reply never
 * makes us write in a loop.
 */
export function sameValue(setting: ColumnSetting, actual: string, expected: string): boolean {
	if (!isColumnWide(setting)) return actual === expected
	if (setting === 'led' && /^(on|true)$/i.test(actual)) return expected === '1'
	if (setting === 'led' && /^(off|false)$/i.test(actual)) return expected === '0'
	const number = Number(actual)
	if (!Number.isFinite(number)) return true
	if (setting === 'led') return (number !== 0 ? '1' : '0') === expected
	return String(number) === expected
}

/** A column has one colour: the first of these that is taken over lights it. */
export const COLOR_ORDER: readonly ControlPart[] = ['bu', 'bd', 'enc']

export function colorSource(taken: readonly ControlPart[]): ControlPart | undefined {
	return COLOR_ORDER.find((part) => taken.includes(part))
}
