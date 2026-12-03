import type { SurfaceSchemaLayoutDefinition } from '@companion-surface/base'
import { COLUMN_COUNT, controlId, parseControlId, type ControlPart } from './wing/banks.js'
import type { WingModel } from './wing/info.js'
import {
	compactBankColumn,
	compactControlId,
	compactGridCell,
	compactPhysicalPosition,
	parseCompactControlId,
	type CompactGrid,
} from './wing/compact.js'

/** A control of the active view: the `bankIndex`-th bank of the view, a column, a part. */
export interface ViewControl {
	bankIndex: number
	column: number
	part: ControlPart
}

/** The surface's Companion grid, and how its control ids map to the controls of whatever view is active. */
export interface SurfaceGrid {
	readonly layout: SurfaceSchemaLayoutDefinition
	resolve(controlId: string): ViewControl | null
	idFor(control: ViewControl): string | null
}

const STYLE_PRESETS: SurfaceSchemaLayoutDefinition['stylePresets'] = {
	default: { text: true, colors: 'hex' },
}

export function createGrid(model: WingModel, compactGrid: CompactGrid): SurfaceGrid {
	return model === 'compact' ? createCompactGrid(compactGrid) : createLayerGrid()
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
	}
}

/** Compact: the 16 buttons, arranged as the user chose. */
function createCompactGrid(grid: CompactGrid): SurfaceGrid {
	const controls: SurfaceSchemaLayoutDefinition['controls'] = {}
	for (let bankIndex = 0; bankIndex < 4; bankIndex++) {
		for (let column = 1; column <= COLUMN_COUNT; column++) {
			const position = compactPhysicalPosition(bankIndex, column)
			controls[compactControlId(position)] = compactGridCell(position, grid)
		}
	}
	return {
		layout: { stylePresets: STYLE_PRESETS, controls },
		resolve: (id) => {
			const position = parseCompactControlId(id)
			if (!position) return null
			return { ...compactBankColumn(position), part: 'bu' }
		},
		idFor: (control) =>
			control.part === 'bu' && control.bankIndex < 4
				? compactControlId(compactPhysicalPosition(control.bankIndex, control.column))
				: null,
	}
}
