import { columnPath, type Bank, type ControlPart } from './wing/banks.js'
import { isColumnWide, parsePartSetting, type ColumnSetting } from './wing/column.js'
import type { TakeBack } from './takeback.js'

export const WARNING_NAME = 'COMPANION'
export const SETUP_WARNING_NAME = 'SETUP?'
export const PAGE_LOCK_WARNING_NAME = 'PAGE LOCK?'
/** Red (`col` 9, see PALETTE). */
export const WARNING_COLOR = 9
/** ms */
export const WARNING_DURATION = 6000
/**
 * ms. The WING has no blink setting, so this is one `led` Set per warning column per tick, shared by all
 * columns, so a recall cannot flood the console.
 */
export const BLINK_INTERVAL = 250

interface Warning {
	bank: Bank
	column: number
	name: string
	parts: Set<ControlPart>
	timer: NodeJS.Timeout
}

/** `TakeBackWarnings` only keeps time; these do the writing. */
export interface WarningOutput {
	led(bank: Bank, column: number, on: boolean): void
	/** Write Companion's label, colour and LED again */
	ended(bank: Bank, column: number): void
}

/**
 * The warnings shown on columns that Companion took back, or on the first column shown when the setup is wrong or the
 * surface cannot change page: for {@link WARNING_DURATION} the controls show {@link WARNING_NAME} (or
 * {@link SETUP_WARNING_NAME}, {@link PAGE_LOCK_WARNING_NAME}), the column is red and its LED blinks. This keeps the timers and the blink; the console
 * writes the label and colour.
 */
export class TakeBackWarnings {
	readonly #output: WarningOutput
	readonly #warnings = new Map<string, Warning>()
	#blinkTimer: NodeJS.Timeout | undefined
	#ledOn = true

	constructor(output: WarningOutput) {
		this.#output = output
	}

	/** Start a column's warning, or restart its time and add controls to it. The blink goes on unbroken. */
	start(bank: Bank, column: number, parts: readonly ControlPart[], name = WARNING_NAME): void {
		const key = keyOf(bank, column)
		const running = this.#warnings.get(key)
		if (running) clearTimeout(running.timer)
		const timer = setTimeout(() => {
			this.#remove(key)
			this.#output.ended(bank, column)
		}, WARNING_DURATION)
		this.#warnings.set(key, { bank, column, name, parts: new Set([...(running?.parts ?? []), ...parts]), timer })
		if (running) return

		if (!this.#blinkTimer) {
			this.#ledOn = true
			this.#blinkTimer = setInterval(() => this.#blink(), BLINK_INTERVAL)
		}
		this.#output.led(bank, column, this.#ledOn)
	}

	/** What the blink last wrote to every warning column */
	get ledOn(): boolean {
		return this.#ledOn
	}

	parts(bank: Bank, column: number): ReadonlySet<ControlPart> | undefined {
		return this.#warnings.get(keyOf(bank, column))?.parts
	}

	name(bank: Bank, column: number): string | undefined {
		return this.#warnings.get(keyOf(bank, column))?.name
	}

	/**
	 * A control of a column is given back: it no longer shows the warning. Ends the column's warning, without
	 * writing anything (the caller does), once none of its controls shows it. Returns whether it ended.
	 */
	release(bank: Bank, column: number, part: ControlPart): boolean {
		const key = keyOf(bank, column)
		const warning = this.#warnings.get(key)
		if (!warning?.parts.delete(part)) return false
		return warning.parts.size === 0 && this.#remove(key)
	}

	/** End every warning now, and have Companion's label, colour and LED written. Returns whether any was shown. */
	endAll(): boolean {
		const warnings = [...this.#warnings.values()]
		this.stopAll()
		for (const warning of warnings) this.#output.ended(warning.bank, warning.column)
		return warnings.length > 0
	}

	/** End every warning without writing anything: the connection was lost. */
	stopAll(): void {
		for (const key of [...this.#warnings.keys()]) this.#remove(key)
	}

	#remove(key: string): boolean {
		const warning = this.#warnings.get(key)
		if (!warning) return false
		clearTimeout(warning.timer)
		this.#warnings.delete(key)
		if (this.#warnings.size === 0) {
			clearInterval(this.#blinkTimer)
			this.#blinkTimer = undefined
		}
		return true
	}

	#blink(): void {
		this.#ledOn = !this.#ledOn
		for (const warning of this.#warnings.values()) this.#output.led(warning.bank, warning.column, this.#ledOn)
	}
}

/**
 * The controls a take-back is about: those whose own mode or name changed; a changed colour or LED is the whole
 * column's.
 */
export function changedParts(parts: readonly ControlPart[], settings: readonly ColumnSetting[]): ControlPart[] {
	if (settings.some(isColumnWide)) return [...parts]
	return parts.filter((part) => settings.some((s) => !isColumnWide(s) && parsePartSetting(s).part === part))
}

function keyOf(bank: Bank, column: number): string {
	return columnPath(bank, column)
}

/** ms. Take-backs this close together are one burst, such as a snapshot recall. */
export const BURST_WINDOW = 1000
const BURST_SUMMARY_FROM = 4

export type LoggedTakeBack = Pick<TakeBack, 'bank' | 'column' | 'parts' | 'settings'>

/**
 * The log lines for take-backs: one per control, but one summary line for a burst. Take-backs are collected until
 * none came for {@link BURST_WINDOW}; a control taken back again meanwhile counts once.
 */
export class TakeBackLog {
	readonly #write: (line: string) => void
	#pending: Array<{ bank: Bank; column: number; part: ControlPart }> = []
	#timer: NodeJS.Timeout | undefined

	constructor(write: (line: string) => void) {
		this.#write = write
	}

	add(takeBack: LoggedTakeBack): void {
		for (const part of changedParts(takeBack.parts, takeBack.settings)) {
			const control = { bank: takeBack.bank, column: takeBack.column, part }
			const same = (c: typeof control) => c.bank === control.bank && c.column === control.column && c.part === part
			if (!this.#pending.some(same)) this.#pending.push(control)
		}
		clearTimeout(this.#timer)
		this.#timer = setTimeout(() => this.#flush(), BURST_WINDOW)
	}

	/** Log what is collected now. */
	stop(): void {
		clearTimeout(this.#timer)
		this.#timer = undefined
		this.#flush()
	}

	#flush(): void {
		const controls = this.#pending
		this.#pending = []
		if (controls.length === 0) return
		if (controls.length >= BURST_SUMMARY_FROM) {
			const banks = [...new Set(controls.map((c) => c.bank.label))].join(', ')
			this.#write(
				`${controls.length} controls on ${banks} were changed on the WING (a snapshot recall?); Companion took them back`,
			)
			return
		}
		for (const { bank, column, part } of controls) {
			this.#write(
				`${bank.label}, column ${column}, ${partName(bank, part)} was changed on the WING; Companion took it back`,
			)
		}
	}
}

function partName(bank: Bank, part: ControlPart): string {
	if (part === 'enc') return 'encoder'
	if (bank.parts.length === 1) return 'button'
	return part === 'bu' ? 'upper button' : 'lower button'
}
