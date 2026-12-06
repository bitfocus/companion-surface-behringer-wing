import type { SurfaceSchemaLayoutDefinition } from '@companion-surface/base'
import { COLUMN_COUNT, controlId, parseControlId, type ControlPart } from './wing/banks.js'
import type { WingModel } from './wing/info.js'
import {
	compactBankColumn,
	compactControlId,
	compactGridCell,
	compactPageButtonRow,
	compactPhysicalPosition,
	parseCompactControlId,
	type CompactGrid,
	type CompactPageButtons,
} from './wing/compact.js'

/** A control of the active view: the `bankIndex`-th bank of the view, a column, a part. */
export interface ViewControl {
	bankIndex: number
	column: number
	part: ControlPart
}

/** A console button the plugin uses to flip pages itself; it is not on the Companion grid. */
export interface PageButton {
	bankIndex: number
	column: number
	/** true: next page, false: previous page */
	forward: boolean
}

/** The surface's Companion grid, and how its control ids map to the controls of whatever view is active. */
export interface SurfaceGrid {
	readonly layout: SurfaceSchemaLayoutDefinition
	resolve(controlId: string): ViewControl | null
	idFor(control: ViewControl): string | null
	/** The page buttons, previous first. Empty unless the Compact uses them */
	readonly pageButtons: readonly PageButton[]
}

/** The Compact's grid choices. Ignored for the WING and WING Rack */
export interface CompactGridOptions {
	grid: CompactGrid
	pageButtons: CompactPageButtons
}

const STYLE_PRESETS: SurfaceSchemaLayoutDefinition['stylePresets'] = {
	default: { text: true, colors: 'hex' },
}

/**
 * The Companion grid of a console model: the layer grid (an encoder row over two button rows) for WING and Rack,
 * or the Compact's 16 buttons arranged as chosen in the connection settings, without the page buttons.
 */
export function createGrid(model: WingModel, compact: CompactGridOptions): SurfaceGrid {
	return model === 'compact' ? createCompactGrid(compact) : createLayerGrid()
}

/**
 * Full and Rack: one layer of 4 columns. Row 0 is the encoders, row 1 the upper buttons, row 2 the lower buttons.
 */
function createLayerGrid(): SurfaceGrid {
	const parts: ControlPart[] = ['enc', 'bu', 'bd']
	const controls: SurfaceSchemaLayoutDefinition['controls'] = {}
	parts.forEach((part, row) => {
		for (let column = 1; column <= COLUMN_COUNT; column++) {
			controls[controlId(part, column)] = { row, column: column - 1 }
		}
	})
	return {
		layout: { stylePresets: STYLE_PRESETS, controls },
		resolve: (id) => {
			const parsed = parseControlId(id)
			return parsed ? { bankIndex: 0, column: parsed.column, part: parsed.part } : null
		},
		idFor: (control) => (control.bankIndex === 0 ? controlId(control.part, control.column) : null),
		pageButtons: [],
	}
}

/** Compact: the 16 buttons, arranged as the user chose, less the page buttons. */
function createCompactGrid({ grid, pageButtons }: CompactGridOptions): SurfaceGrid {
	const controls: SurfaceSchemaLayoutDefinition['controls'] = {}
	for (let bankIndex = 0; bankIndex < 4; bankIndex++) {
		for (let column = 1; column <= COLUMN_COUNT; column++) {
			const position = compactPhysicalPosition(bankIndex, column)
			const cell = compactGridCell(position, grid, pageButtons)
			if (cell) controls[compactControlId(position)] = cell
		}
	}
	const pageRow = compactPageButtonRow(pageButtons)
	const pageButtonList: PageButton[] =
		pageRow === null
			? []
			: ([0, 1] as const).map((set) => ({ ...compactBankColumn({ set, row: pageRow }), forward: set === 1 }))
	const onGrid = (id: string) => id in controls
	return {
		layout: { stylePresets: STYLE_PRESETS, controls },
		resolve: (id) => {
			const position = parseCompactControlId(id)
			if (!position || !onGrid(id)) return null
			return { ...compactBankColumn(position), part: 'bu' }
		},
		idFor: (control) => {
			if (control.part !== 'bu' || control.bankIndex >= 4) return null
			const id = compactControlId(compactPhysicalPosition(control.bankIndex, control.column))
			return onGrid(id) ? id : null
		},
		pageButtons: pageButtonList,
	}
}
