import { USER_ROOT } from '../../src/wing/banks.ts'
import { PALETTE } from '../../src/wing/palette.ts'

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The custom control values in a WING snapshot (.snap, JSON): `ce_data.user.<bank>.<column>` with `led` (boolean),
 * `col` (1..18) and `enc`/`bu`/`bd` each with `mode` and `name` (strings). Only the given banks are read, and only
 * paths that `known` accepts are kept, so the fake's state keeps its shape. A field of the wrong type is skipped
 * and reported through `warn`, one line each.
 *
 * @throws if `json` is not a JSON object
 */
export function snapshotValues(
	json: string,
	bankIds: readonly string[],
	known: (path: string) => boolean,
	warn: (message: string) => void,
): Record<string, string> {
	const root: unknown = JSON.parse(json)
	if (!isObject(root)) throw new Error('Not a JSON object')
	const ceData = root.ce_data
	const user = isObject(ceData) && isObject(ceData.user) ? ceData.user : {}
	const values: Record<string, string> = {}
	const skip = (path: string, value: unknown, expected: string) =>
		warn(`Snapshot: skipped ${path} = ${JSON.stringify(value)}, expected ${expected}`)

	for (const bank of bankIds) {
		const columns = user[bank]
		if (columns === undefined || columns === null) continue
		if (!isObject(columns)) {
			skip(`${USER_ROOT}/${bank}`, columns, 'an object')
			continue
		}
		for (const [column, control] of Object.entries(columns)) {
			const base = `${USER_ROOT}/${bank}/${column}`
			if (!known(`${base}/led`)) continue
			if (!isObject(control)) {
				skip(base, control, 'an object')
				continue
			}
			if (control.led !== undefined) {
				if (typeof control.led === 'boolean') values[`${base}/led`] = control.led ? '1' : '0'
				else skip(`${base}/led`, control.led, 'true or false')
			}
			const col = control.col
			if (col !== undefined) {
				if (typeof col === 'number' && PALETTE.some((p) => p.index === col)) values[`${base}/col`] = String(col)
				else skip(`${base}/col`, col, `a number 1..${PALETTE.length}`)
			}
			for (const part of ['enc', 'bu', 'bd']) {
				const p = control[part]
				if (p === undefined || !known(`${base}/${part}/mode`)) continue
				if (!isObject(p)) {
					skip(`${base}/${part}`, p, 'an object')
					continue
				}
				for (const field of ['mode', 'name']) {
					const path = `${base}/${part}/${field}`
					const value = p[field]
					if (value === undefined) continue
					if (typeof value === 'string') values[path] = value
					else skip(path, value, 'a string')
				}
			}
		}
	}
	return Object.fromEntries(Object.entries(values).filter(([path]) => known(path)))
}
