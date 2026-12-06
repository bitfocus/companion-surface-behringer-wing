import type { ControlPart } from './banks.js'

/** A setting of one control of a column (WRP p.128–131). */
export type PartSettingKey = 'mode' | 'name'
/** A setting the column has once, for all its controls: its colour and LED (WRP p.76). */
export type ColumnWideSetting = 'col' | 'led'
/** `<part>/mode` or `<part>/name`, as in the path under the column. */
export type PartSetting = `${ControlPart}/${PartSettingKey}`
/** A setting of a column that Companion defends: `<part>/mode`, `<part>/name`, `col` or `led`. */
export type ColumnSetting = PartSetting | ColumnWideSetting

export function partSetting(part: ControlPart, key: PartSettingKey): PartSetting {
	return `${part}/${key}`
}

/** Whether a setting is the column's (`col`, `led`) rather than one control's. */
export function isColumnWide(setting: ColumnSetting): setting is ColumnWideSetting {
	return setting === 'col' || setting === 'led'
}

const PART_SETTINGS = new Map<PartSetting, { part: ControlPart; key: PartSettingKey }>(
	(['enc', 'bu', 'bd'] as const).flatMap((part) =>
		(['mode', 'name'] as const).map((key) => [partSetting(part, key), { part, key }] as const),
	),
)

/** The control and the key of a part setting. */
export function parsePartSetting(setting: PartSetting): { part: ControlPart; key: PartSettingKey } {
	return PART_SETTINGS.get(setting)!
}

/** Every setting of a column that holds a control taken over: the control's own, and the column's. */
export function settingsOfPart(part: ControlPart): ColumnSetting[] {
	return [partSetting(part, 'mode'), partSetting(part, 'name'), 'col', 'led']
}

/**
 * Whether the WING's value is the one Companion wrote. `col` and `led` are compared as numbers; a form we do not
 * know counts as the same, so an unexpected reply never makes us write in a loop.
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

/** Which control's colour lights a column: the first of these that is taken over. */
export const COLOR_ORDER: readonly ControlPart[] = ['bu', 'bd', 'enc']

/** The control whose colour lights a column, of those taken over, or undefined if none is. */
export function colorSource(taken: readonly ControlPart[]): ControlPart | undefined {
	return COLOR_ORDER.find((part) => taken.includes(part))
}
