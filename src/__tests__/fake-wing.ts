import dgram from 'node:dgram'
import osc from 'osc'

/**
 * A minimal stand-in for a WING's OSC side, for tests only. It is NOT the emulator from the Wing module repo;
 * see docs/emulator-request-cc-buttons.md for that.
 *
 * - `/?` answers `WING,<ip>,<name>,<model>,<serial>,<fw>`
 * - a Get (no args) of a known path answers `,s <ascii>`; unknown paths get no reply
 * - a Set stores the ascii form of its argument (no validation)
 * - `/*S` makes the sender the single Subscription holder; `press`/`release`/`consoleSet` push to it
 * - `echoRemoteSets` also pushes our own Sets to it, as a console that reports every change would
 * - `onChange` and `onSubscribe` let a tool (tools/fake-wing-web.ts) follow the state without polling
 */
export class FakeWing {
	readonly values = new Map<string, string>()
	readonly received: Array<{ address: string; args: osc.MetaArgument[] }> = []
	#socket: dgram.Socket | null = null
	/** Also push remote Sets to the Subscription holder, as a console may report every change, ours included. */
	echoRemoteSets = false
	#holder: { address: string; port: number } | null = null
	port = 0
	/** Called after a value is stored, by a remote Set (`source` 'remote') or `consoleSet` ('console'). */
	onChange: ((path: string, value: string, source: 'remote' | 'console') => void) | null = null
	/** Called on every `/*S`, including renewals. */
	onSubscribe: ((holder: { address: string; port: number }) => void) | null = null

	readonly model: string

	constructor(model = 'wing-compact', initial: Record<string, string> = {}) {
		this.model = model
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

	/** Sets received for a path, in order, as ascii. */
	setsTo(path: string): string[] {
		return this.received.filter((m) => m.address === path && m.args.length > 0).map((m) => String(m.args[0].value))
	}

	/** A change made at the console: stored, and pushed to the Subscription holder as `,i` (or `,s`). */
	consoleSet(path: string, value: number | string): void {
		this.values.set(path, String(value))
		this.onChange?.(path, String(value), 'console')
		this.#push(path, typeof value === 'number' ? { type: 'i', value } : { type: 's', value })
	}

	#push(path: string, arg: osc.MetaArgument): void {
		if (!this.#holder) return
		this.#send({ address: path, args: [arg] }, this.#holder)
		// The console also sends a `$` twin for some changes (probe item 3); the surface must ignore it
		const twin = path.replace(/\/([^/]+)$/, '/$$$1')
		this.#send({ address: twin, args: [arg] }, this.#holder)
	}

	press(controlPath: string): void {
		this.consoleSet(`${controlPath}/val`, 127)
	}

	release(controlPath: string): void {
		this.consoleSet(`${controlPath}/val`, 0)
	}

	#handle(address: string, args: osc.MetaArgument[], from: dgram.RemoteInfo): void {
		const sender = { address: from.address, port: from.port }
		if (address === '/?') {
			this.#send(
				{ address: '/*', args: [{ type: 's', value: `WING,127.0.0.1,FAKE,${this.model},S0001,3.1.1` }] },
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
			if (value !== undefined) this.#send({ address, args: [{ type: 's', value }] }, sender)
			return
		}
		this.values.set(address, String(args[0].value))
		this.onChange?.(address, String(args[0].value), 'remote')
		if (this.echoRemoteSets) this.#push(address, args[0])
	}

	#send(msg: osc.OscMessage, to: { address: string; port: number }): void {
		const data = osc.writePacket(msg, { metadata: true })
		this.#socket?.send(data, to.port, to.address)
	}
}

/** Values a Compact bank has before the surface claims it. */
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

/**
 * The state the interactive fakes (tools/) start with: `compactBankValues` for every bank, plus empty `bd` and
 * `enc` and the selected layer on the full console and the Rack.
 */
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
