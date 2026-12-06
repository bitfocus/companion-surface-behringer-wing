import type { ControlPart } from './wing/banks.js'
import type { PartDisplay } from './wing/display.js'
import { compactReadingOrder, type CompactPageButtons } from './wing/compact.js'

export interface MenuSlot {
	bankIndex: number
	column: number
	part: ControlPart
}

export interface MenuButton extends MenuSlot {
	set: number
	display: PartDisplay
}

/** The WING's light grey, as the page buttons */
const MENU_COLOR = '#ffffff'

/**
 * The set menu, drawn by the plugin: one button per set, in the order of `slots`. Sets past the last slot are left
 * off.
 */
export class SetMenu {
	readonly #slots: readonly MenuSlot[]

	constructor(slots: readonly MenuSlot[]) {
		this.#slots = slots
	}

	get capacity(): number {
		return this.#slots.length
	}

	buttons(setNames: readonly string[], current: number): MenuButton[] {
		return this.#slots.slice(0, setNames.length).map((slot, set) => ({
			...slot,
			set,
			display: { text: setNames[set], color: MENU_COLOR, led: set === current },
		}))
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
