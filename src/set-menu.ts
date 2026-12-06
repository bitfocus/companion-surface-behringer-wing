import { COLUMN_COUNT, type ControlPart } from './wing/banks.js'
import type { PartDisplay } from './wing/display.js'
import { compactReadingOrder, type CompactPageButtons } from './wing/compact.js'

export interface MenuSlot {
	bankIndex: number
	column: number
	part: ControlPart
}

export interface MenuButton extends MenuSlot {
	/** undefined: a free slot */
	set: number | undefined
	display: PartDisplay
}

/** The WING's light grey, as the page buttons */
const MENU_COLOR = '#ffffff'
/** Black is written as the WING's neutral light grey, LED off */
const FREE_COLOR = '#000000'

/**
 * The set menu, drawn by the plugin: one button per set, in the order of `slots`. Sets past the last slot are left
 * off. Slots without a set, and the `blank` ones, are blank, so nothing of the WING's own shows through.
 */
export class SetMenu {
	readonly #slots: readonly MenuSlot[]
	readonly #blank: readonly MenuSlot[]

	constructor(slots: readonly MenuSlot[], blank: readonly MenuSlot[] = []) {
		this.#slots = slots
		this.#blank = blank
	}

	get capacity(): number {
		return this.#slots.length
	}

	buttons(setNames: readonly string[], current: number): MenuButton[] {
		const sameColumn = (a: MenuSlot, b: MenuSlot | undefined) => a.bankIndex === b?.bankIndex && a.column === b.column
		// A WING column has one LED for both its buttons
		const lit = (slot: MenuSlot) => current < setNames.length && sameColumn(slot, this.#slots[current])
		const free = (slot: MenuSlot): MenuButton => ({
			...slot,
			set: undefined,
			display: { text: '', color: FREE_COLOR, led: false },
		})
		return [
			...this.#slots.map((slot, set) =>
				set < setNames.length
					? { ...slot, set, display: { text: setNames[set], color: MENU_COLOR, led: lit(slot) } }
					: free(slot),
			),
			...this.#blank.map(free),
		]
	}

	/** undefined: not a set's button */
	setAt(control: MenuSlot, setCount: number): number | undefined {
		const index = this.#slots.findIndex(
			(slot) => slot.bankIndex === control.bankIndex && slot.column === control.column && slot.part === control.part,
		)
		return index < 0 || index >= setCount ? undefined : index
	}
}

export function compactSetMenu(pageButtons: CompactPageButtons): SetMenu {
	return new SetMenu(compactReadingOrder(pageButtons).map((button) => ({ ...button, part: 'bu' })))
}

/** The Home layer of a WING or Rack: the upper buttons, then the lower ones. The encoders are blank. */
export function layerSetMenu(): SetMenu {
	const row = (part: ControlPart) =>
		Array.from({ length: COLUMN_COUNT }, (_, i): MenuSlot => ({ bankIndex: 0, column: i + 1, part }))
	return new SetMenu([...row('bu'), ...row('bd')], row('enc'))
}
