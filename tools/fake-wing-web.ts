/**
 * A fake WING with a web page that draws its custom control section, for trying the surface in Companion by hand.
 * Click the buttons and turn the encoders in the browser; the labels, colours and LEDs that the surface writes
 * show up live.
 *
 *   node tools/fake-wing-web.ts [--model wing-compact|ngc-full|wing-rack] [--port 2223] [--http 8080] [--host 127.0.0.1]
 *                               [--snapshot path/to/show.snap]
 *
 * `--snapshot` starts the custom controls as a WING / WING Edit snapshot file (.snap, JSON) has them: the
 * mode, name, colour and LED of every control in `ce_data.user`. Other fields of the controls are ignored.
 *
 * It prints one line (the URL) and then nothing but errors.
 *
 * HTTP API (JSON bodies), used by the page and handy with curl:
 *   GET  /              the page
 *   GET  /events        Server-Sent Events: one `snapshot`, then `patch` messages batched every 50 ms
 *   GET  /api/state     the snapshot as JSON
 *   POST /api/press     {"path": "/$ctl/user/U1/1/bu"}  sets …/val 127 and pushes it to the /*S holder
 *   POST /api/release   {"path": "/$ctl/user/U1/1/bu"}  sets …/val 0
 *   POST /api/turn      {"path": "/$ctl/user/1/1/enc", "delta": 1}  moves …/val, clamped 0..127
 *   POST /api/sel       {"layer": 3}  sets /$ctl/user/sel, like choosing a user layer on the console
 *   POST /api/cscmode   {"mode": "DCA"}  sets /$ctl/cfg/cscmode (USER, DCA or MAIN), the Compact's custom control view
 */
import fs from 'node:fs'
import http from 'node:http'
import { parseArgs } from 'node:util'
import { fakeInitialValues, FakeWing } from '../src/__tests__/fake-wing.ts'
import { banksForModel } from '../src/wing/banks.ts'
import { compactBankColumn, COMPACT_BUTTON_COUNT } from '../src/wing/compact.ts'
import { parseModel } from '../src/wing/info.ts'
import { PALETTE } from '../src/wing/palette.ts'

const { values: flags } = parseArgs({
	options: {
		model: { type: 'string', default: 'wing-compact' },
		host: { type: 'string', default: '127.0.0.1' },
		port: { type: 'string', default: '2223' },
		http: { type: 'string', default: '8080' },
		snapshot: { type: 'string' },
	},
})

const modelString = flags.model
const model = parseModel(modelString)
const banks = banksForModel(model).map((b) => ({ id: b.id, label: b.label, parts: b.parts }))
const page = fs.readFileSync(new URL('./fake-wing-web/index.html', import.meta.url))

const USER_PREFIX = '/$ctl/user/'
/** The Compact's custom control mode: which banks its 16 buttons show. */
const CSCMODE_PATH = '/$ctl/cfg/cscmode'
/** The banks of each Compact view, in `bankIndex` order. MAIN has one bank, so it fills only the top two rows. */
const COMPACT_VIEWS: Record<string, string[]> = {
	USER: ['U1', 'U2', 'U3', 'U4'],
	DCA: ['D1', 'D2', 'D3', 'D4'],
	MAIN: ['MM'],
}
const BUTTON_PATH = /^\/\$ctl\/user\/[^/]+\/[1-4]\/(bu|bd)$/
const ENCODER_PATH = /^\/\$ctl\/user\/[^/]+\/[1-4]\/enc$/
/** How long changes are collected before they go to the browsers, so a burst of Sets is one message. */
const FLUSH_DELAY = 50

interface SnapshotPart {
	mode?: string
	name?: string
}

/**
 * The custom control values in a WING snapshot (.snap, JSON): `ce_data.user.<bank>.<column>` with `led`, `col` and
 * `enc`/`bu`/`bd` each with `mode` and `name`. Banks are 1..16 (full console and Rack) and U1..U4, D1..D4, MM
 * (Compact); only those this model has are kept, and only paths the fake already knows, so its state keeps its shape.
 */
function snapshotValues(json: string): Record<string, string> {
	const user = (JSON.parse(json) as { ce_data?: { user?: Record<string, unknown> } }).ce_data?.user ?? {}
	const values: Record<string, string> = {}
	const known = (path: string) => path in initialValues
	for (const bank of banks.map((b) => b.id)) {
		const columns = user[bank] as Record<string, Record<string, unknown>> | undefined
		if (!columns) continue
		for (const [column, control] of Object.entries(columns)) {
			const base = `${USER_PREFIX}${bank}/${column}`
			if (typeof control.led === 'boolean') values[`${base}/led`] = control.led ? '1' : '0'
			if (typeof control.col === 'number') values[`${base}/col`] = String(control.col)
			for (const part of ['enc', 'bu', 'bd']) {
				const p = control[part] as SnapshotPart | undefined
				if (!p) continue
				if (p.mode !== undefined) values[`${base}/${part}/mode`] = p.mode
				if (p.name !== undefined) values[`${base}/${part}/name`] = p.name
			}
		}
	}
	return Object.fromEntries(Object.entries(values).filter(([path]) => known(path)))
}

interface CompactButton {
	/** 1..16, left to right, then top to bottom, as the console's display numbers its entries */
	number: number
	set: number
	row: number
	/** The bank this button drives in the view, or null for a blank button. */
	bank: string | null
	column: number
}

/**
 * For each Compact view, the 16 physical buttons in number order (1..16, left to right, then top to bottom) and the
 * bank column each one drives. Uses the mapping in src/wing/compact.ts, so the page follows it.
 */
function compactLayout(): Record<string, CompactButton[]> {
	const layout: Record<string, CompactButton[]> = {}
	for (const [view, viewBanks] of Object.entries(COMPACT_VIEWS)) {
		layout[view] = Array.from({ length: COMPACT_BUTTON_COUNT }, (_, i) => {
			const position = { set: (i % 2) as 0 | 1, row: Math.floor(i / 2) }
			const { bankIndex, column } = compactBankColumn(position)
			return { number: i + 1, ...position, bank: viewBanks[bankIndex] ?? null, column }
		})
	}
	return layout
}

const initialValues = fakeInitialValues(modelString)
if (model === 'compact') initialValues[CSCMODE_PATH] = 'USER'
if (flags.snapshot) Object.assign(initialValues, snapshotValues(fs.readFileSync(flags.snapshot, 'utf8')))
const wing = new FakeWing(modelString, initialValues)
let lastSubscribe = 0
/**
 * Buttons held down in the browser. Not read from `…/val`: a claimed button's `val` is its configured press value
 * (127), so it says nothing about whether the button is down.
 */
const held = new Set<string>()

const clients = new Set<http.ServerResponse>()
let pending: Record<string, string> = {}
let flushTimer: NodeJS.Timeout | undefined

function holderState() {
	const holder = wing.holder
	return holder ? { address: holder.address, port: holder.port, lastSubscribe } : null
}

function userValues(): Record<string, string> {
	const values: Record<string, string> = {}
	for (const [k, v] of wing.values) if (k.startsWith(USER_PREFIX) || k === CSCMODE_PATH) values[k] = v
	return values
}

function snapshot() {
	return {
		type: 'snapshot',
		modelString,
		model,
		oscPort: wing.port,
		banks,
		compactLayout: model === 'compact' ? compactLayout() : null,
		palette: PALETTE.map((p) => ({ index: p.index, name: p.name, rgb: p.rgb })),
		values: userValues(),
		holder: holderState(),
		held: [...held],
	}
}

function send(res: http.ServerResponse, data: unknown): void {
	res.write(`data: ${JSON.stringify(data)}\n\n`)
}

function scheduleFlush(): void {
	if (flushTimer) return
	flushTimer = setTimeout(() => {
		flushTimer = undefined
		const message = { type: 'patch', values: pending, holder: holderState(), held: [...held] }
		pending = {}
		for (const res of clients) send(res, message)
	}, FLUSH_DELAY)
}

wing.onChange = (path, value) => {
	if (!path.startsWith(USER_PREFIX) && path !== CSCMODE_PATH) return
	pending[path] = value
	scheduleFlush()
}
wing.onSubscribe = () => {
	lastSubscribe = Date.now()
	scheduleFlush()
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
	let body = ''
	for await (const chunk of req) {
		body += chunk
		if (body.length > 10000) throw new Error('Body too large')
	}
	const parsed: unknown = body ? JSON.parse(body) : {}
	if (typeof parsed !== 'object' || parsed === null) throw new Error('Expected a JSON object')
	return parsed as Record<string, unknown>
}

function reply(res: http.ServerResponse, status: number, data: unknown): void {
	res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
	res.end(JSON.stringify(data))
}

async function handleApi(action: string, body: Record<string, unknown>): Promise<unknown> {
	const path = typeof body.path === 'string' ? body.path : ''
	switch (action) {
		case 'press':
		case 'release':
			if (!BUTTON_PATH.test(path)) throw new Error(`Not a button path: ${path}`)
			if (action === 'press') held.add(path)
			else held.delete(path)
			if (action === 'press') wing.press(path)
			else wing.release(path)
			scheduleFlush()
			break
		case 'turn': {
			if (!ENCODER_PATH.test(path)) throw new Error(`Not an encoder path: ${path}`)
			const delta = Math.round(Number(body.delta))
			if (!Number.isFinite(delta) || delta === 0) throw new Error('delta must be a non-zero number')
			const valPath = `${path}/val`
			const current = Number(wing.values.get(valPath) ?? 64)
			const next = Math.max(0, Math.min(127, (Number.isFinite(current) ? current : 64) + delta))
			wing.consoleSet(valPath, next)
			break
		}
		case 'sel': {
			const layer = Number(body.layer)
			if (model === 'compact') throw new Error('A Compact has no user layers')
			if (!Number.isInteger(layer) || layer < 1 || layer > 16) throw new Error('layer must be 1..16')
			wing.consoleSet('/$ctl/user/sel', layer)
			break
		}
		case 'cscmode': {
			const mode = String(body.mode)
			if (model !== 'compact') throw new Error('Only a Compact has a custom control mode')
			if (!Object.hasOwn(COMPACT_VIEWS, mode))
				throw new Error(`mode must be one of ${Object.keys(COMPACT_VIEWS).join(', ')}`)
			wing.consoleSet(CSCMODE_PATH, mode)
			break
		}
		default:
			return undefined
	}
	return { ok: true, holder: wing.holder !== null }
}

const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? '/', 'http://localhost')
	if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
		res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
		res.end(page)
		return
	}
	if (req.method === 'GET' && url.pathname === '/events') {
		res.writeHead(200, {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-store',
			Connection: 'keep-alive',
		})
		res.write('retry: 1000\n\n')
		send(res, snapshot())
		clients.add(res)
		req.on('close', () => clients.delete(res))
		return
	}
	if (req.method === 'GET' && url.pathname === '/api/state') {
		reply(res, 200, snapshot())
		return
	}
	const api = /^\/api\/([a-z]+)$/.exec(url.pathname)
	if (req.method === 'POST' && api) {
		readJson(req)
			.then(async (body) => handleApi(api[1], body))
			.then((result) => (result === undefined ? reply(res, 404, { error: 'Not found' }) : reply(res, 200, result)))
			.catch((e: unknown) => reply(res, 400, { error: e instanceof Error ? e.message : String(e) }))
		return
	}
	reply(res, 404, { error: 'Not found' })
})

// Keep the SSE connections alive through proxies and sleeping tabs, without printing anything
setInterval(() => {
	for (const res of clients) res.write(': ping\n\n')
}, 15000).unref()

try {
	await wing.start(Number(flags.port), flags.host)
} catch (e) {
	console.error(`Cannot listen for OSC on ${flags.host}:${flags.port}: ${e instanceof Error ? e.message : e}`)
	process.exit(1)
}

server.on('error', (e) => {
	console.error(`Cannot serve HTTP on ${flags.host}:${flags.http}: ${e.message}`)
	process.exit(1)
})
server.listen(Number(flags.http), flags.host, () => {
	const address = server.address()
	const httpPort = typeof address === 'object' && address ? address.port : flags.http
	console.log(`Fake ${modelString} (OSC ${flags.host}:${wing.port}): http://${flags.host}:${httpPort}/`)
})
