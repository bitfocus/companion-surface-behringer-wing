import dgram from 'node:dgram'
import EventEmitter from 'node:events'
import osc from 'osc'
import type { ControlEventSource, ControlEventSourceEvents } from '../events/source.js'
import { OscSubscriptionSource } from '../events/osc-subscription.js'
import { WingConsole } from '../console.js'
import type { ConnectionConfig } from '../config.js'
import { WingLink } from '../wing/link.js'
import { OscAdapter } from '../wing/osc-adapter.js'

const MIDI_CC_BUTTON_MODES = new Set(['MIDICCP', 'MIDICCT'])

/**
 * A minimal stand-in for a WING's OSC side, for tests only. It is NOT the emulator from the Wing module repo;
 * see docs/emulator-request-cc-buttons.md for that.
 */
export class FakeWing {
	readonly values = new Map<string, string>()
	readonly received: Array<{ address: string; args: osc.MetaArgument[] }> = []
	#socket: dgram.Socket | null = null
	/** A console may report every change, ours included. */
	echoRemoteSets = false
	#holder: { address: string; port: number } | null = null
	port = 0
	onChange: ((path: string, value: string, source: 'remote' | 'console') => void) | null = null
	onSubscribe: ((holder: { address: string; port: number }) => void) | null = null
	/** Runs before the Get reply is sent, so a test can make a change overtake it. */
	beforeGetReply: ((path: string) => void) | null = null

	readonly model: string
	serial: string

	constructor(model = 'wing-compact', initial: Record<string, string> = {}, serial = 'S0001') {
		this.model = model
		this.serial = serial
		for (const [k, v] of Object.entries(initial)) this.values.set(k, v)
	}

	async start(port = 0, host = '127.0.0.1'): Promise<void> {
		const socket = dgram.createSocket('udp4')
		this.#socket = socket
		socket.on('message', (data, rinfo) => {
			let msg: osc.OscMessage
			try {
				msg = osc.readPacket(data, { metadata: true }) as osc.OscMessage
			} catch {
				return
			}
			const args = (Array.isArray(msg.args) ? msg.args : msg.args ? [msg.args] : []) as osc.MetaArgument[]
			this.received.push({ address: msg.address, args })
			this.#handle(msg.address, args, rinfo)
		})
		await new Promise<void>((resolve, reject) => {
			socket.once('error', reject)
			socket.bind(port, host, () => {
				socket.off('error', reject)
				resolve()
			})
		})
		this.port = socket.address().port
	}

	stop(): void {
		this.#socket?.close()
		this.#socket = null
	}

	get holder(): { address: string; port: number } | null {
		return this.#holder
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

	consoleSet(path: string, value: number | string): void {
		this.values.set(path, String(value))
		this.onChange?.(path, String(value), 'console')
		this.#followDefaultName(path, 'console')
		this.#push(path, typeof value === 'number' ? { type: 'i', value } : { type: 's', value })
	}

	/** Sends to the `/*S` holder without storing a value, for messages a test shapes by hand. */
	sendEvent(path: string, ...args: osc.MetaArgument[]): void {
		if (this.#holder) this.#send({ address: path, args }, this.#holder)
	}

	#push(path: string, arg: osc.MetaArgument): void {
		if (!this.#holder) return
		this.#send({ address: path, args: [arg] }, this.#holder)
		// The console also sends a `$` twin for some changes (probe item 3); the surface must ignore it
		const twin = path.replace(/\/([^/]+)$/, '/$$$1')
		this.#send({ address: twin, args: [arg] }, this.#holder)
	}

	/** A press sets `val` 127 and reports it only if that is a change (real Compact, FW 3.1.1, native events). */
	press(controlPath: string): void {
		this.#setOnChange(`${controlPath}/val`, 127)
	}

	release(controlPath: string): void {
		this.#setOnChange(`${controlPath}/val`, 0)
	}

	#setOnChange(path: string, value: number): void {
		if (this.values.get(path) === String(value)) return
		this.consoleSet(path, value)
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

	#handle(address: string, args: osc.MetaArgument[], from: dgram.RemoteInfo): void {
		const sender = { address: from.address, port: from.port }
		if (address === '/?') {
			this.#send(
				{ address: '/*', args: [{ type: 's', value: `WING,127.0.0.1,FAKE,${this.model},${this.serial},3.1.1` }] },
				sender,
			)
			return
		}
		if (address === '/*S') {
			this.#holder = sender
			this.onSubscribe?.(sender)
			return
		}
		if (args.length === 0) {
			const value = this.values.get(address)
			if (value === undefined) return
			this.beforeGetReply?.(address)
			this.#send({ address, args: getReplyArgs(value) }, sender)
			return
		}
		this.values.set(address, String(args[0].value))
		this.onChange?.(address, String(args[0].value), 'remote')
		this.#followDefaultName(address, 'remote')
		if (this.echoRemoteSets) this.#push(address, args[0])
	}

	#followDefaultName(path: string, source: 'remote' | 'console'): void {
		const part = /^(.*)\/(?:ch|cc)$/.exec(path)?.[1]
		if (!part) return
		const label = defaultName(this.values, part)
		this.values.set(`${part}/$fname`, label)
		this.onChange?.(`${part}/$fname`, label, source)
	}

	#send(msg: osc.OscMessage, to: { address: string; port: number }): void {
		const data = osc.writePacket(msg, { metadata: true })
		this.#socket?.send(data, to.port, to.address)
	}
}

/**
 * The native TCP stream as a real Compact (FW 3.1.1) sent it: every change, our own Sets included, and the
 * takeover's `val` again while the console rebuilds the control (10, 31 and 44 ms after the Set). Text is NaN.
 */
export class FakeNativeSource extends EventEmitter<ControlEventSourceEvents> implements ControlEventSource {
	readonly kind = 'native' as const
	readonly #wing: FakeWing
	readonly #timers = new Set<NodeJS.Timeout>()

	constructor(wing: FakeWing) {
		super()
		this.#wing = wing
	}

	start(): void {
		this.#wing.onChange = (path, value, from) => {
			const delays = from === 'console' ? [0] : path.endsWith('/val') ? [10, 31, 44] : [10]
			const reported = value.trim() === '' ? NaN : Number(value)
			for (const ms of delays) {
				const timer = setTimeout(() => {
					this.#timers.delete(timer)
					this.emit('value', path, reported)
				}, ms)
				this.#timers.add(timer)
			}
		}
	}

	stop(): void {
		this.#wing.onChange = null
		for (const timer of this.#timers) clearTimeout(timer)
		this.#timers.clear()
	}

	setWatchedPaths(): void {}
}

/** As the real Compact (FW 3.1.1) labels a MIDI control with an empty name: `CC 16:2` for channel 16, CC 2. */
export function defaultName(values: ReadonlyMap<string, string>, partPath: string): string {
	const [ch, cc] = [values.get(`${partPath}/ch`), values.get(`${partPath}/cc`)]
	return ch === undefined || cc === undefined ? 'CC' : `CC ${ch}:${cc}`
}

/** In the console's shape: `,sfi` for an int, `,sff` for a float, `,s` for text, with the ascii text first. */
function getReplyArgs(value: string): osc.MetaArgument[] {
	const ascii: osc.MetaArgument = { type: 's', value }
	const n = Number(value)
	if (value.trim() === '' || !Number.isFinite(n)) return [ascii]
	const normalized: osc.MetaArgument = { type: 'f', value: Math.min(Math.max(n / 127, 0), 1) }
	return Number.isInteger(n) && !value.includes('.')
		? [ascii, normalized, { type: 'i', value: n }]
		: [ascii, normalized, { type: 'f', value: n }]
}

export function compactBankValues(bank: string): Record<string, string> {
	const values: Record<string, string> = {}
	for (let c = 1; c <= 4; c++) {
		values[`/$ctl/user/${bank}/${c}/led`] = '0'
		values[`/$ctl/user/${bank}/${c}/col`] = '3'
		values[`/$ctl/user/${bank}/${c}/bu/mode`] = 'MUTE'
		values[`/$ctl/user/${bank}/${c}/bu/name`] = `Orig ${c}`
	}
	return values
}

export function fakeInitialValues(model: string): Record<string, string> {
	const isCompact = model.includes('compact')
	const banks = isCompact
		? ['U1', 'U2', 'U3', 'U4', 'MM', 'D1', 'D2', 'D3', 'D4']
		: Array.from({ length: 16 }, (_, i) => String(i + 1))
	const initial: Record<string, string> = {}
	if (!isCompact) initial['/$ctl/user/sel'] = '1'
	for (const bank of banks) {
		Object.assign(initial, compactBankValues(bank))
		if (!isCompact) {
			for (let c = 1; c <= 4; c++) {
				initial[`/$ctl/user/${bank}/${c}/bd/mode`] = 'OFF'
				initial[`/$ctl/user/${bank}/${c}/bd/name`] = ''
				initial[`/$ctl/user/${bank}/${c}/enc/mode`] = 'OFF'
				initial[`/$ctl/user/${bank}/${c}/enc/name`] = ''
			}
		}
	}
	return initial
}

/** A console on a link over OSC: its events from the OSC Subscription, or from `native` as the native stream. */
export function wingConsole(config: ConnectionConfig, native: FakeWing | null = null): WingConsole {
	const adapter = new OscAdapter({ host: config.address, port: config.oscPort }, (client) =>
		native ? new FakeNativeSource(native) : new OscSubscriptionSource(client),
	)
	return new WingConsole(config, new WingLink(adapter))
}
