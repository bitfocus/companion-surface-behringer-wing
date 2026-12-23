/**
 * A fake WING with a web page that draws its custom control section, for trying the surface in Companion by hand.
 * Click the buttons and turn the encoders in the browser; the labels, colours and LEDs that the surface writes
 * show up live.
 *
 *   node tools/fake-wing-web.ts [--model wing-compact|ngc-full|wing-rack] [--port 2223] [--http 8080] [--host 127.0.0.1]
 *                               [--snapshot path/to/show.snap] [--serial S0001]
 *
 * Companion names a WING surface after its serial, so two fakes running side by side need different ones: the
 * default is S + the bound OSC port (S2223, S2224; also with `--port 0` or an empty `--serial`).
 *
 * `--snapshot` starts the custom controls as a WING / WING Edit snapshot file (.snap, JSON) has them: the
 * mode, name, colour and LED of every control in `ce_data.user`. Other fields of the controls are ignored; a field
 * of the wrong type is skipped with a warning.
 *
 * It prints one line (the URL) and then nothing but errors.
 *
 * HTTP API (JSON bodies), used by the page and handy with curl:
 *   GET  /              the page
 *   GET  /events        Server-Sent Events: one `snapshot`, then `patch` messages batched every 50 ms
 *   GET  /api/state     the snapshot as JSON
 *   POST /api/press     {"path": "/$ctl/user/U1/1/bu"}  sets …/val 127 and pushes it to the /*S holder if it changed
 *   POST /api/release   {"path": "/$ctl/user/U1/1/bu"}  sets …/val 0, likewise
 *   POST /api/turn      {"path": "/$ctl/user/1/1/enc", "delta": 1}  moves …/val, clamped 0..127
 *   POST /api/sel       {"layer": 3}  sets /$ctl/user/sel, like choosing a user layer on the console
 *   POST /api/cscmode   {"mode": "DCA"}  sets /$ctl/cfg/cscmode (USER, DCA or MAIN), the Compact's custom control view;
 *                       the plugin uses USER only, the others show that it leaves the buttons alone there
 */
import fs from 'node:fs'
import http from 'node:http'
import { parseArgs } from 'node:util'
import { defaultName, fakeInitialValues, FakeWing } from '../src/__tests__/fake-wing.ts'
import { banksForModel, type ControlPart } from '../src/wing/banks.ts'
import { compactBankColumn, COMPACT_BUTTON_COUNT } from '../src/wing/compact.ts'
import { parseModel } from '../src/wing/info.ts'
import { PALETTE } from '../src/wing/palette.ts'
import { isControlPath } from './fake-wing-web/controls.ts'
import { snapshotValues } from './fake-wing-web/snapshot.ts'
import { orExit, parseModelOption, parsePortOption } from './options.ts'

const { values: flags } = orExit(() =>
	parseArgs({
		options: {
			model: { type: 'string', default: 'wing-compact' },
			host: { type: 'string', default: '127.0.0.1' },
			port: { type: 'string', default: '2223' },
			http: { type: 'string', default: '8080' },
			snapshot: { type: 'string' },
			serial: { type: 'string' },
		},
	}),
)

const modelString = orExit(() => parseModelOption(flags.model))
const oscPort = orExit(() => parsePortOption('--port', flags.port))
const webPort = orExit(() => parsePortOption('--http', flags.http))
const model = parseModel(modelString)
const page = fs.readFileSync(new URL('./fake-wing-web/index.html', import.meta.url))

const USER_PREFIX = '/$ctl/user/'
/** The Compact's custom control mode: which banks its 16 buttons show. */
const CSCMODE_PATH = '/$ctl/cfg/cscmode'
/**
 * In `bankIndex` order, null for buttons with no bank. In MAIN the top four buttons show the console's own mains
 * and MM sits on buttons 5–8 (WING Compact, FW 3.1.1).
 */
const COMPACT_VIEWS: Record<string, Array<string | null>> = {
	USER: ['U1', 'U2', 'U3', 'U4'],
	DCA: ['D1', 'D2', 'D3', 'D4'],
	MAIN: [null, 'MM'],
}
/** The console has the DCA and MAIN banks too, though the plugin never uses them. */
const banks =
	model === 'compact'
		? Object.values(COMPACT_VIEWS)
				.flat()
				.flatMap((id) => (id === null ? [] : [{ id, label: id, parts: ['bu'] as ControlPart[] }]))
		: banksForModel(model).map((b) => ({ id: b.id, label: b.label, parts: b.parts }))
/** Batches a burst of Sets into one message to the browsers. */
const FLUSH_DELAY_MS = 50

interface CompactButton {
	/** 1..16, left to right, then top to bottom, as the console's display numbers its entries */
	number: number
	set: number
	row: number
	/** Null for a blank button. */
	bank: string | null
	column: number
}

/** Uses the mapping in src/wing/compact.ts, so the page follows it. */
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
// The page shows `$fname` for an empty name, as the WING shows its own label there; a space shows blank
for (const path of Object.keys(initialValues))
	if (path.endsWith('/name'))
		initialValues[path.replace(/name$/, '$fname')] = defaultName(
			new Map(Object.entries(initialValues)),
			path.slice(0, -'/name'.length),
		)
if (flags.snapshot) {
	try {
		const values = snapshotValues(
			fs.readFileSync(flags.snapshot, 'utf8'),
			banks.map((b) => b.id),
			(path) => path in initialValues,
			(message) => console.warn(message),
		)
		Object.assign(initialValues, values)
	} catch (e) {
		console.error(`Cannot read snapshot ${flags.snapshot}: ${e instanceof Error ? e.message : e}`)
		process.exit(1)
	}
}
const wing = new FakeWing(modelString, initialValues, flags.serial)
let lastSubscribe = 0
/**
 * Buttons held down in the browser. Not read from `…/val`: the plugin writes a claimed button's `val` to light
 * its LED, so it says nothing about whether the button is down.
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
	}, FLUSH_DELAY_MS)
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
			if (!isControlPath(path, banks, ['bu', 'bd'])) throw new Error(`Not a button path: ${path}`)
			if (action === 'press') held.add(path)
			else held.delete(path)
			if (action === 'press') wing.press(path)
			else wing.release(path)
			scheduleFlush()
			break
		case 'turn': {
			if (!isControlPath(path, banks, ['enc'])) throw new Error(`Not an encoder path: ${path}`)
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
	await wing.start(oscPort, flags.host)
	if (!flags.serial) wing.serial = `S${wing.port}`
} catch (e) {
	console.error(`Cannot listen for OSC on ${flags.host}:${flags.port}: ${e instanceof Error ? e.message : e}`)
	process.exit(1)
}

server.on('error', (e) => {
	console.error(`Cannot serve HTTP on ${flags.host}:${flags.http}: ${e.message}`)
	process.exit(1)
})
server.listen(webPort, flags.host, () => {
	const address = server.address()
	const httpPort = typeof address === 'object' && address ? address.port : flags.http
	console.log(`Fake ${modelString} (OSC ${flags.host}:${wing.port}): http://${flags.host}:${httpPort}/`)
})
