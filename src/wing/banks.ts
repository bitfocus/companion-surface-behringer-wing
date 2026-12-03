import type { WingModel } from './info.js'

/**
 * A part of one custom control column.
 * - `enc`: the encoder (Full and Rack only)
 * - `bu`: the upper button (every model)
 * - `bd`: the lower button (Full and Rack only)
 */
export type ControlPart = 'enc' | 'bu' | 'bd'

/** Columns per bank, on every model (WRP p.76). */
export const COLUMN_COUNT = 4

/** Maximum length of a `name` (WRP p.76–77). */
export const MAX_NAME_LENGTH = 16

/** The root of the custom control tree. */
export const USER_ROOT = '/$ctl/user'

/**
 * A group of four columns that the console shows together: a user layer on Full and Rack, or one of the
 * Compact's 4-button banks. Each bank is one Companion surface.
 */
export interface Bank {
	/** As used in the path: `1`..`16` or `U1`..`U4`, `MM`, `D1`..`D4` */
	id: string
	label: string
	/** For example `/$ctl/user/U1` */
	path: string
	/** The parts each column has, in display order (top to bottom) */
	parts: readonly ControlPart[]
}

const FULL_PARTS: readonly ControlPart[] = ['enc', 'bu', 'bd']
const COMPACT_PARTS: readonly ControlPart[] = ['bu']

const COMPACT_BANK_LABELS: Record<string, string> = {
	U1: 'User 1',
	U2: 'User 2',
	U3: 'User 3',
	U4: 'User 4',
	MM: 'Main/Matrix',
	D1: 'DCA 1',
	D2: 'DCA 2',
	D3: 'DCA 3',
	D4: 'DCA 4',
}

/**
 * The banks that have physical controls on a model.
 * The parameter tree is the same on every model, so a path existing does not mean the hardware exists
 * (WRP p.76 fn 67–69).
 */
export function banksForModel(model: WingModel): Bank[] {
	if (model === 'compact') {
		return Object.entries(COMPACT_BANK_LABELS).map(([id, label]) => ({
			id,
			label,
			path: `${USER_ROOT}/${id}`,
			parts: COMPACT_PARTS,
		}))
	}
	return Array.from({ length: 16 }, (_, i) => {
		const id = String(i + 1)
		return { id, label: `Layer ${id}`, path: `${USER_ROOT}/${id}`, parts: FULL_PARTS }
	})
}

/**
 * What the console shows at one time, and so what one Companion page holds:
 * - Full and Rack: one user layer (`1`..`16`), chosen with the layer keys (`/$ctl/user/sel`).
 * - Compact: a set of banks on the 16 buttons, chosen with the custom control mode (`/$ctl/cfg/cscmode`):
 *   `U` = U1..U4 (USER), `D` = D1..D4 (DCA), `MM` = MM (MAIN). This mapping is unverified (research Q9).
 */
export interface View {
	/** `1`..`16`, `U`, `D` or `MM` */
	id: string
	label: string
	banks: Bank[]
}

const COMPACT_VIEWS: ReadonlyArray<{ id: string; label: string; banks: string[]; cscmode: string }> = [
	{ id: 'U', label: 'User', banks: ['U1', 'U2', 'U3', 'U4'], cscmode: 'USER' },
	{ id: 'D', label: 'DCA', banks: ['D1', 'D2', 'D3', 'D4'], cscmode: 'DCA' },
	{ id: 'MM', label: 'Main/Matrix', banks: ['MM'], cscmode: 'MAIN' },
]

export function viewsForModel(model: WingModel): View[] {
	const banks = banksForModel(model)
	if (model === 'compact') {
		return COMPACT_VIEWS.map((v) => ({
			id: v.id,
			label: v.label,
			banks: v.banks.map((id) => banks.find((b) => b.id === id)!),
		}))
	}
	return banks.map((bank) => ({ id: bank.id, label: bank.label, banks: [bank] }))
}

/** The Compact view a `cscmode` value shows, or null (for example `BUS`, which is not a custom control mode). */
export function compactViewForMode(cscmode: string): string | null {
	return COMPACT_VIEWS.find((v) => v.cscmode === cscmode.trim().toUpperCase())?.id ?? null
}

/**
 * Parse the user's list of views, for example `1-4, 9` (Full and Rack) or `U, D` (Compact). Case does not
 * matter. `U1`..`U4` mean `U`, `D1`..`D4` mean `D`, and `USER`, `DCA`, `MAIN` are accepted too.
 * Returns the ids in input order without duplicates, and the tokens that were not understood.
 * The order matters: the n-th view goes on Companion page (start page + n - 1).
 */
export function parseViewList(text: string): { ids: string[]; invalid: string[] } {
	const ids: string[] = []
	const invalid: string[] = []
	const add = (id: string) => {
		if (!ids.includes(id)) ids.push(id)
	}

	for (const raw of text.split(/[,;\s]+/)) {
		const token = raw.trim().toUpperCase()
		if (!token) continue

		const range = /^(\d+)-(\d+)$/.exec(token)
		if (range) {
			const from = Number(range[1])
			const to = Number(range[2])
			if (from >= 1 && to <= 16 && from <= to) {
				for (let n = from; n <= to; n++) add(String(n))
				continue
			}
		} else if (/^\d+$/.test(token) && Number(token) >= 1 && Number(token) <= 16) {
			add(String(Number(token)))
			continue
		} else if (/^(U[1-4]?|USER)$/.test(token)) {
			add('U')
			continue
		} else if (/^(D[1-4]?|DCA)$/.test(token)) {
			add('D')
			continue
		} else if (/^(MM|MAIN)$/.test(token)) {
			add('MM')
			continue
		}
		invalid.push(raw.trim())
	}
	return { ids, invalid }
}

export function columnPath(bank: Bank, column: number): string {
	return `${bank.path}/${column}`
}

export function partPath(bank: Bank, column: number, part: ControlPart): string {
	return `${bank.path}/${column}/${part}`
}

/** The Companion control id of a part in a column, for example `bu-1`. */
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

/** Match `/$ctl/user/<bank>/<column>/<part>/val`, the event a press or turn produces. */
export function parseValPath(path: string): ControlRef | null {
	const match = VAL_PATH.exec(path)
	if (!match) return null
	return { bankId: match[1], column: Number(match[2]), part: match[3] as ControlPart }
}
