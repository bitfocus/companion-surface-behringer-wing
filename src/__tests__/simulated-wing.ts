import { parseInfoReply, type WingInfo } from '../wing/info.js'
import { defaultName } from './fake-wing.js'

export type ChangeSource = 'remote' | 'console'

export interface Received {
	address: string
	/** Empty for a Get */
	args: Array<{ value: string | number }>
}

export interface Report {
	path: string
	value: string
	source: ChangeSource
}

const MIDI_CC_BUTTON_MODES = new Set(['MIDICCP', 'MIDICCT'])
const MIDI_MODE = /^MIDI/

/**
 * A WING's state and console behaviour, in memory, for tests. It knows nothing of OSC or TCP: an adapter carries
 * reads, writes and reports between it and the link.
 */
export class SimulatedWing {
	readonly values = new Map<string, string>()
	readonly received: Received[] = []
	readonly model: string
	serial: string
	/** The native stream reports every change, our own Sets included */
	echoRemoteSets = true
	/** Changes are applied but not reported, as in a stream that missed them */
	dropsEvents = false
	/** Nothing reaches the console and nothing comes back, as in a network drop */
	silent = false
	/** A Set it returns true for is lost on the way */
	losesSet: ((path: string, value: string) => boolean) | null = null
	onChange: ((path: string, value: string, source: ChangeSource) => void) | null = null
	/** Runs before a Get is answered, so a test can make a change overtake it */
	beforeGetReply: ((path: string) => void) | null = null
	readonly #listeners = new Set<(report: Report) => void>()
	/** Per `val` path: increments whenever its control's mode changes, which recreates the `val` */
	readonly #valGeneration = new Map<string, number>()

	constructor(model = 'wing-compact', initial: Record<string, string> = {}, serial = 'S0001') {
		this.model = model
		this.serial = serial
		for (const [k, v] of Object.entries(initial)) this.values.set(k, v)
	}

	identify(address: string): WingInfo {
		return parseInfoReply(`WING,${address},FAKE,${this.model},${this.serial},3.1.1`, address)!
	}

	onReport(listener: (report: Report) => void): () => void {
		this.#listeners.add(listener)
		return () => this.#listeners.delete(listener)
	}

	get(path: string): string | undefined {
		this.received.push({ address: path, args: [] })
		const value = this.values.get(path)
		if (value !== undefined) this.beforeGetReply?.(path)
		return this.values.get(path)
	}

	set(path: string, value: string | number): void {
		const ascii = String(value)
		if (this.losesSet?.(path, ascii)) return
		this.received.push({ address: path, args: [{ value }] })
		this.#apply(path, ascii, 'remote')
	}

	consoleSet(path: string, value: number | string): void {
		this.#apply(path, String(value), 'console')
	}

	/** A scene or snapshot recall: many settings at once, each reported. */
	recall(values: Record<string, string | number>): void {
		for (const [path, value] of Object.entries(values)) this.consoleSet(path, value)
	}

	/** A press sets `val` 127 and reports it only if that is a change (real Compact, FW 3.1.1, native events). */
	press(controlPath: string): void {
		this.#setOnChange(`${controlPath}/val`, 127)
	}

	release(controlPath: string): void {
		this.#setOnChange(`${controlPath}/val`, 0)
	}

	isMidiMode(controlPath: string): boolean {
		return MIDI_MODE.test(this.values.get(`${controlPath}/mode`) ?? '')
	}

	valGeneration(valPath: string): number {
		return this.#valGeneration.get(valPath) ?? 0
	}

	setsTo(path: string): string[] {
		return this.received.filter((m) => m.address === path && m.args.length > 0).map((m) => String(m.args[0].value))
	}

	/**
	 * The label a part (`/$ctl/user/U1/1/bu`) shows: the WING shows an empty name as its own default label, and a
	 * name of spaces as blank.
	 */
	shownName(partPath: string): string {
		const name = this.values.get(`${partPath}/name`) ?? ''
		return name === '' ? (this.values.get(`${partPath}/$fname`) ?? defaultName(this.values, partPath)) : name.trim()
	}

	/**
	 * A button in a MIDI CC mode shows its `val` and ignores the column's `led` (real Compact, FW 3.1.1). Any
	 * other `val` above 0 lights it here too: only 0 and 127 were seen on the console.
	 */
	ledLit(controlPath: string): boolean {
		if (MIDI_CC_BUTTON_MODES.has(this.values.get(`${controlPath}/mode`) ?? '')) {
			return Number(this.values.get(`${controlPath}/val`) ?? 0) > 0
		}
		return this.values.get(`${controlPath.replace(/\/[^/]+$/, '')}/led`) === '1'
	}

	#setOnChange(path: string, value: number): void {
		if (this.values.get(path) === String(value)) return
		this.consoleSet(path, value)
	}

	#apply(path: string, value: string, source: ChangeSource): void {
		const modeChanged = path.endsWith('/mode') && this.values.get(path) !== value
		this.values.set(path, value)
		if (modeChanged) {
			const valPath = path.replace(/\/mode$/, '/val')
			this.#valGeneration.set(valPath, this.valGeneration(valPath) + 1)
		}
		this.onChange?.(path, value, source)
		this.#report(path, value, source)
		const part = /^(.*)\/(?:ch|cc)$/.exec(path)?.[1]
		if (part) {
			const label = defaultName(this.values, part)
			this.values.set(`${part}/$fname`, label)
			this.onChange?.(`${part}/$fname`, label, source)
		}
	}

	#report(path: string, value: string, source: ChangeSource): void {
		if (this.dropsEvents || this.silent) return
		if (source === 'remote' && !this.echoRemoteSets) return
		for (const listener of this.#listeners) listener({ path, value, source })
	}
}
