import type { ViewControl } from '../grid.js'
import { COLUMN_COUNT, MAX_NAME_LENGTH, type ControlPart } from '../wing/banks.js'
import { toWingName, type PartDisplay } from '../wing/display.js'
import { compactReadingOrder, type CompactPageButtons } from '../wing/compact.js'

export interface MenuButton extends ViewControl {
	/** undefined: a free slot */
	set: number | undefined
	display: PartDisplay
}

/** LED on, as the page buttons */
const MENU_COLOR = '#ffffff'
/** LED off. On the WING both colours show as the same light grey */
const FREE_COLOR = '#000000'

/**
 * `inverted`: the current set's label is inverted and every LED is off, as a WING column has one LED for both its
 * buttons, which would light the set above or below it too.
 */
export type CurrentSetMark = 'led' | 'inverted'

const sameColumn = (a: ViewControl, b: ViewControl | undefined) => a.bankIndex === b?.bankIndex && a.column === b.column
const sameControl = (a: ViewControl, b: ViewControl) => sameColumn(a, b) && a.part === b.part

/**
 * The set menu, drawn by the plugin: one button per set, in the order of `slots`. Sets past the last slot are left
 * off. Slots without a set, and the `blank` ones, are blank, so nothing of the WING's own shows through.
 */
export class SetMenu {
	readonly #slots: readonly ViewControl[]
	readonly #blank: readonly ViewControl[]
	readonly #mark: CurrentSetMark

	constructor(slots: readonly ViewControl[], blank: readonly ViewControl[] = [], mark: CurrentSetMark = 'led') {
		this.#slots = slots
		this.#blank = blank
		this.#mark = mark
	}

	get capacity(): number {
		return this.#slots.length
	}

	buttons(setNames: readonly string[], current: number): MenuButton[] {
		const lit = (slot: ViewControl) =>
			this.#mark === 'led' && current < setNames.length && sameColumn(slot, this.#slots[current])
		// The WING's `|` name prefix inverts the label
		const label = (set: number) =>
			this.#mark === 'inverted' && set === current
				? `|${toWingName(setNames[set], MAX_NAME_LENGTH - 1)}`
				: setNames[set]
		const free = (slot: ViewControl): MenuButton => ({
			...slot,
			set: undefined,
			display: { text: '', color: FREE_COLOR, led: false },
		})
		return [
			...this.#slots.map((slot, set) =>
				set < setNames.length
					? { ...slot, set, display: { text: label(set), color: MENU_COLOR, led: lit(slot) } }
					: free(slot),
			),
			...this.#blank.map(free),
		]
	}

	/** undefined: not a set's button */
	setAt(control: ViewControl, setCount: number): number | undefined {
		const index = this.#slots.findIndex((slot) => sameControl(slot, control))
		return index < 0 || index >= setCount ? undefined : index
	}
}

export function compactSetMenu(pageButtons: CompactPageButtons): SetMenu {
	return new SetMenu(compactReadingOrder(pageButtons).map((button) => ({ ...button, part: 'bu' })))
}

/** The Home layer of a WING or Rack: the upper buttons, then the lower ones. The encoders are blank. */
export function layerSetMenu(): SetMenu {
	const row = (part: ControlPart) =>
		Array.from({ length: COLUMN_COUNT }, (_, i): ViewControl => ({ bankIndex: 0, column: i + 1, part }))
	return new SetMenu([...row('bu'), ...row('bd')], row('enc'), 'inverted')
}
