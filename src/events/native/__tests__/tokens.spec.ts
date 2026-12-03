import { describe, expect, it } from 'vitest'
import { NativeFrameDecoder, encodeFrame } from '../framing.js'
import {
	ROOT_ID,
	encodeChildDefinitionsRequest,
	parseNodeDefinition,
	parseTokens,
	tokenValue,
	type NodeDefinition,
	type Token,
} from '../tokens.js'

const hex = (s: string): Buffer => Buffer.from(s.replace(/\s+/g, ''), 'hex')

/** WRP p.25: the reply to `/ ,b dd` (definitions of the root's children), as printed. */
const WRP_ROOT_REPLY = hex(`
df00180000000097a0043900000524737461740553544154450000df001100000000edca7af9000003636667000000df00
1500000000f89818a600000724737973636667000000df001300000000294f7794000002696f03492f4f0000df00170000
000070b101390000026368074348414e4e454c0000df001c000000008fa3078d0000036175780b415558204348414e4e45
4c0000df001400000000f46c185e000003627573034255530000df00160000000004d3a3a80000046d61696e044d41494e
0000df001700000000f82a5af20000036d7478064d41545249580000df001400000000e313aeff00000364636103444341
0000df001c00000000d252398b0000046d6772700a4d5554452047524f55500000df001700000000473c91340000026678
07454646454354530000df002200000000b4296fc900000563617264730f455850414e53494f4e2043415244530000df00
180000000057297a28000004706c617906504c415945520000df001900000000fab1762c000003726563085245434f5244
45520000df001900000000cbb951430000042463746c07434f4e54524f4c0000de`)

/** WRP p.27: the reply to `/$ctl/daw/$on ,b dd`. */
const WRP_DAW_ON_REPLY = hex('df001fdf17c242beefaeab000003246f6e06444157204f4e00400000000000000001de')

const definitions = (tokens: Token[]): NodeDefinition[] =>
	tokens.flatMap((t) => (t.kind === 'definition' && t.definition ? [t.definition] : []))

/** Builds a definition record token (unescaped) for tests. */
function definitionToken(def: { parentId: number; id: number; index?: number; name: string; flags?: number }): Buffer {
	const name = Buffer.from(def.name)
	const record = Buffer.concat([
		Buffer.alloc(10),
		Buffer.from([name.length]),
		name,
		Buffer.from([0]),
		Buffer.from([(def.flags ?? 0) >> 8, (def.flags ?? 0) & 0xff]),
	])
	record.writeUInt32BE(def.parentId >>> 0, 0)
	record.writeUInt32BE(def.id >>> 0, 4)
	record.writeUInt16BE(def.index ?? 0, 8)
	const len = Buffer.alloc(2)
	len.writeUInt16BE(record.length)
	return Buffer.concat([Buffer.from([0xdf]), len, record])
}

describe('parseTokens: definition responses', () => {
	it('parses the WRP p.25 root reply', () => {
		const { tokens, consumed } = parseTokens(WRP_ROOT_REPLY)
		expect(consumed).toBe(WRP_ROOT_REPLY.length)
		expect(tokens.at(-1)).toEqual({ kind: 'end' })
		const defs = definitions(tokens)
		expect(defs.map((d) => d.name)).toEqual([
			'$stat',
			'cfg',
			'$syscfg',
			'io',
			'ch',
			'aux',
			'bus',
			'main',
			'mtx',
			'dca',
			'mgrp',
			'fx',
			'cards',
			'play',
			'rec',
			'$ctl',
		])
		expect(defs.every((d) => d.parentId === ROOT_ID && d.type === 'node')).toBe(true)
		// Same ids as libwing propmap.jsonl: /ch 1890648377, /$ctl -877047485
		expect(defs.find((d) => d.name === 'ch')?.id).toBe(0x70b10139)
		expect(defs.find((d) => d.name === '$ctl')).toMatchObject({ id: 0xcbb95143, longName: 'CONTROL' })
	})

	it('parses the WRP p.27 leaf definition', () => {
		const { tokens } = parseTokens(WRP_DAW_ON_REPLY)
		expect(tokens).toEqual([
			{
				kind: 'definition',
				definition: {
					parentId: 0xdf17c242,
					id: 0xbeefaeab,
					index: 0,
					name: '$on',
					longName: 'DAW ON',
					type: 'integer',
					unit: 0,
					readOnly: false,
				},
			},
			{ kind: 'end' },
		])
	})

	it('decodes unit, type and the read-only flag', () => {
		const def = parseNodeDefinition(hex('00000001 00000002 0003 01 61 00 0231'))
		expect(def).toEqual({
			parentId: 1,
			id: 2,
			index: 3,
			name: 'a',
			longName: '',
			type: 'fader-level',
			unit: 1,
			readOnly: true,
		})
	})

	it('reads a long length when len.w is 0', () => {
		const record = hex('00000001 00000002 0000 03 76616c 00 0040')
		const token = Buffer.concat([hex('df 0000'), hex(record.length.toString(16).padStart(8, '0')), record, hex('de')])
		const { tokens, consumed } = parseTokens(token)
		expect(consumed).toBe(token.length)
		expect(definitions(tokens)).toMatchObject([{ id: 2, name: 'val', type: 'integer' }])
	})

	it('returns an undefined definition for a truncated record', () => {
		expect(parseNodeDefinition(hex('0000000100000002'))).toBeUndefined()
		expect(parseTokens(hex('df0003 010203'))).toEqual({
			tokens: [{ kind: 'definition', definition: undefined }],
			consumed: 6,
		})
	})

	it('waits for the rest of a split definition', () => {
		const whole = Buffer.concat([definitionToken({ parentId: 5, id: 6, name: 'bu' }), hex('de')])
		for (let cut = 1; cut < whole.length - 1; cut++) {
			const first = parseTokens(whole.subarray(0, cut))
			expect(first.tokens).toEqual([])
			expect(first.consumed).toBe(0)
		}
		expect(definitions(parseTokens(whole).tokens)).toMatchObject([{ parentId: 5, id: 6, name: 'bu' }])
	})
})

describe('parseTokens: value events', () => {
	it('parses the WRP p.28 float events', () => {
		const { tokens } = parseTokens(hex('d738ae75c2d5c3100000d77e463474d5c3100000'))
		expect(tokens).toEqual([
			{ kind: 'node-hash', id: 0x38ae75c2 },
			{ kind: 'float', value: -144 },
			{ kind: 'node-hash', id: 0x7e463474 },
			{ kind: 'float', value: -144 },
		])
	})

	it('parses the WRP p.28 int events', () => {
		expect(parseTokens(hex('d7f50f69f801d726855cd301')).tokens).toEqual([
			{ kind: 'node-hash', id: 0xf50f69f8 },
			{ kind: 'int', value: 1 },
			{ kind: 'node-hash', id: 0x26855cd3 },
			{ kind: 'int', value: 1 },
		])
	})

	it('parses every int kind', () => {
		expect(parseTokens(hex('00 3f d3007f d3ffff d4fffffffe d480000000')).tokens).toEqual([
			{ kind: 'int', value: 0 },
			{ kind: 'int', value: 63 },
			{ kind: 'int', value: 127 },
			{ kind: 'int', value: -1 },
			{ kind: 'int', value: -2 },
			{ kind: 'int', value: -2147483648 },
		])
	})

	it('parses float and raw float', () => {
		expect(parseTokens(hex('d53f800000 d63f000000')).tokens).toEqual([
			{ kind: 'float', value: 1 },
			{ kind: 'raw-float', value: 0.5 },
		])
	})

	it('parses every string kind', () => {
		const long = 'x'.repeat(100)
		const bytes = Buffer.concat([
			hex('82'),
			Buffer.from('127'),
			hex('d0'),
			hex('d1'),
			Buffer.from([long.length - 1]),
			Buffer.from(long),
		])
		expect(parseTokens(bytes).tokens).toEqual([
			{ kind: 'string', value: '127' },
			{ kind: 'string', value: '' },
			{ kind: 'string', value: long },
		])
	})

	it('parses navigation and other tokens', () => {
		expect(parseTokens(hex('da db 40 7f d20100 c1 6275 d8 d9ff dc dd de e0')).tokens).toEqual([
			{ kind: 'root' },
			{ kind: 'up' },
			{ kind: 'node-index', index: 1 },
			{ kind: 'node-index', index: 64 },
			{ kind: 'node-index', index: 257 },
			{ kind: 'node-name', name: 'bu' },
			{ kind: 'click' },
			{ kind: 'step', value: -1 },
			{ kind: 'data-request' },
			{ kind: 'definition-request' },
			{ kind: 'end' },
			{ kind: 'unknown', byte: 0xe0 },
		])
	})

	it('stops before an incomplete token and reports what it used', () => {
		expect(parseTokens(hex('d7000000aa 01 d7 0000'))).toEqual({
			tokens: [
				{ kind: 'node-hash', id: 0xaa },
				{ kind: 'int', value: 1 },
			],
			consumed: 6,
		})
		expect(parseTokens(hex('85 6162')).consumed).toBe(0)
		expect(parseTokens(hex('d1')).consumed).toBe(0)
		expect(parseTokens(hex('d3 00')).consumed).toBe(0)
	})
})

describe('tokenValue', () => {
	it('gives numbers for value tokens only', () => {
		expect(tokenValue({ kind: 'int', value: 5 })).toBe(5)
		expect(tokenValue({ kind: 'float', value: 1.5 })).toBe(1.5)
		expect(tokenValue({ kind: 'raw-float', value: 0.25 })).toBe(0.25)
		expect(tokenValue({ kind: 'string', value: '127' })).toBe(127)
		expect(tokenValue({ kind: 'string', value: 'abc' })).toBeNaN()
		expect(tokenValue({ kind: 'string', value: '' })).toBeNaN()
		expect(tokenValue({ kind: 'node-hash', id: 1 })).toBeUndefined()
		expect(tokenValue({ kind: 'end' })).toBeUndefined()
	})
})

describe('encodeChildDefinitionsRequest', () => {
	it('asks for the root children with 0xda 0xdd', () => {
		expect(Buffer.from(encodeChildDefinitionsRequest(ROOT_ID)).toString('hex')).toBe('dadd')
	})

	it('asks for a node by hash, as the WRP p.25 example does', () => {
		expect(Buffer.from(encodeChildDefinitionsRequest(0xdf17c242)).toString('hex')).toBe('d7df17c242dd')
	})

	it('survives framing when the hash holds 0xdf bytes', () => {
		const id = 0xdfd1dfdf
		const wire = encodeFrame(1, encodeChildDefinitionsRequest(id))
		expect(wire.toString('hex')).toBe('dfd1d7dfded1dfdfdedd')
		const [decoded] = new NativeFrameDecoder().push(wire)
		expect(parseTokens(decoded.data).tokens).toEqual([{ kind: 'node-hash', id }, { kind: 'definition-request' }])
	})
})
