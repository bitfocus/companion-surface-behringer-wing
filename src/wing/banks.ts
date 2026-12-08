import type { WingModel } from './info.js'

/**
 * A part of one custom control column.
 * - `enc`: the encoder (Full and Rack only)
 * - `bu`: the upper button (every model)
 * - `bd`: the lower button (Full and Rack only)
 */
export type ControlPart = 'enc' | 'bu' | 'bd'

/** The same on every model (WRP p.76). */
export const COLUMN_COUNT = 4

/** WRP p.76–77 */
export const MAX_NAME_LENGTH = 16

export const USER_ROOT = '/$ctl/user'

/**
 * A group of four columns that the console shows together: a user layer on Full and Rack, or one of the
 * Compact's 4-button banks. Each bank is one Companion surface.
 */
export interface Bank {
	/** As used in the path: `1`..`16` or `U1`..`U4` */
	id: string
	label: string
	path: string
	/** In display order, top to bottom */
	parts: readonly ControlPart[]
}

const FULL_PARTS: readonly ControlPart[] = ['enc', 'bu', 'bd']
const COMPACT_PARTS: readonly ControlPart[] = ['bu']

/**
 * The parameter tree is the same on every model, so a path existing does not mean the hardware exists
 * (WRP p.76 fn 67–69). The Compact's DCA and MAIN banks (`D1`..`D4`, `MM`) are left out: those modes keep the
 * console's own functions.
 */
export function banksForModel(model: WingModel): Bank[] {
	if (model === 'compact') {
		return Array.from({ length: 4 }, (_, i) => {
			const id = `U${i + 1}`
			return { id, label: `User ${i + 1}`, path: `${USER_ROOT}/${id}`, parts: COMPACT_PARTS }
		})
	}
	return Array.from({ length: 16 }, (_, i) => {
		const id = String(i + 1)
		return { id, label: `Layer ${id}`, path: `${USER_ROOT}/${id}`, parts: FULL_PARTS }
	})
}

/**
 * What the console shows at one time, and so what one Companion page holds:
 * - Full and Rack: one user layer (`1`..`16`), chosen with the layer keys (`/$ctl/user/sel`).
 * - Compact: `U`, the banks U1..U4 on the 16 buttons, shown while the custom control mode (`/$ctl/cfg/cscmode`)
 *   is USER.
 */
export interface View {
	/** `1`..`16` or `U` */
	id: string
	label: string
	banks: Bank[]
}

export const COMPACT_USER = 'U'

export function viewsForModel(model: WingModel): View[] {
	const banks = banksForModel(model)
	if (model === 'compact') return [{ id: COMPACT_USER, label: 'User', banks }]
	return banks.map((bank) => ({ id: bank.id, label: bank.label, banks: [bank] }))
}

/** Null for every mode but USER (DCA, MAIN, BUS): the plugin shows nothing then. */
export function compactViewForMode(cscmode: string): string | null {
	return cscmode.trim().toUpperCase() === 'USER' ? COMPACT_USER : null
}

export function columnPath(bank: Bank, column: number): string {
	return `${bank.path}/${column}`
}

export function partPath(bank: Bank, column: number, part: ControlPart): string {
	return `${bank.path}/${column}/${part}`
}

export function controlId(part: ControlPart, column: number): string {
	return `${part}-${column}`
}

export function parseControlId(id: string): { part: ControlPart; column: number } | null {
	const match = /^(enc|bu|bd)-([1-4])$/.exec(id)
	if (!match) return null
	return { part: match[1] as ControlPart, column: Number(match[2]) }
}

export interface ControlRef {
	bankId: string
	column: number
	part: ControlPart
}

const VAL_PATH = /^\/\$ctl\/user\/([^/]+)\/([1-4])\/(enc|bu|bd)\/val$/

/** `.../val` is the event a press or turn produces. */
export function parseValPath(path: string): ControlRef | null {
	const match = VAL_PATH.exec(path)
	if (!match) return null
	return { bankId: match[1], column: Number(match[2]), part: match[3] as ControlPart }
}
