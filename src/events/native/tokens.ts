/**
 * Tokens of the WING native "Audio Engine" channel (WRP p.84, Table 2) and the node definition record
 * (WRP p.84–85, Table 3). Pure code: no sockets, no timers. All multi-byte numbers are big endian (WRP p.84).
 *
 * The input to {@link parseTokens} is the *unescaped* byte stream of one channel, as {@link NativeFrameDecoder}
 * returns it.
 */

export const TOKEN = {
	/** 0x00…0x3f: int 0…63 (0x00 false/off, 0x01 true/on). */
	INT_MAX: 0x3f,
	/** 0x40…0x7f: node index 1…64. */
	NODE_INDEX_FIRST: 0x40,
	/** 0x80…0xbf: string of 1…64 bytes. */
	STRING_FIRST: 0x80,
	/** 0xc0…0xcf: node name of 1…16 bytes. */
	NODE_NAME_FIRST: 0xc0,
	EMPTY_STRING: 0xd0,
	/** byte n, then a string of n+1 bytes. */
	BYTE_STRING: 0xd1,
	/** word n: node index n+1. */
	WORD_NODE_INDEX: 0xd2,
	INT16: 0xd3,
	INT32: 0xd4,
	FLOAT32: 0xd5,
	/** float32 in 0.0…1.0. */
	RAW_FLOAT32: 0xd6,
	/** long: node hash. Selects the node the following value belongs to. */
	NODE_HASH: 0xd7,
	CLICK: 0xd8,
	/** byte: step (inc/dec). */
	STEP: 0xd9,
	ROOT: 0xda,
	UP: 0xdb,
	DATA_REQUEST: 0xdc,
	/** Requests the definitions of all children of the current node (WRP p.84). */
	DEFINITION_REQUEST: 0xdd,
	/** End of a data or definition response. */
	END: 0xde,
	/** word length (or 0 then long length), then a node definition record. */
	DEFINITION: 0xdf,
} as const

/** Node types, flags bits 4…7 (WRP p.84–85, Table 3). */
export const NODE_TYPES = [
	'node',
	'linear-float',
	'log-float',
	'fader-level',
	'integer',
	'string-enum',
	'float-enum',
	'string',
] as const
export type NodeType = (typeof NODE_TYPES)[number] | 'unknown'

/** Type-specific data (ranges, enum items) is not decoded. */
export interface NodeDefinition {
	/** Hash of the parent node. 0 for children of the root (WRP p.25 example). Unsigned. */
	parentId: number
	/** Hash (native node id) of this node. Unsigned. */
	id: number
	/** Index within the parent. Children that have no name are addressed by it, e.g. `/$ctl/user/1`. */
	index: number
	name: string
	longName: string
	type: NodeType
	/** Flags bits 0…3 (0 none, 1 dB, 2 %, 3 ms, 4 Hz, 5 m, 6 s, 7 octaves). */
	unit: number
	readOnly: boolean
}

export type Token =
	| { kind: 'int'; value: number }
	| { kind: 'float'; value: number }
	/** 0xd6: a float32 normalised to 0.0…1.0. */
	| { kind: 'raw-float'; value: number }
	| { kind: 'string'; value: string }
	| { kind: 'node-hash'; id: number }
	| { kind: 'node-index'; index: number }
	| { kind: 'node-name'; name: string }
	| { kind: 'root' }
	| { kind: 'up' }
	| { kind: 'click' }
	| { kind: 'step'; value: number }
	| { kind: 'data-request' }
	| { kind: 'definition-request' }
	| { kind: 'end' }
	/** `definition` is undefined when the record is too short to hold the fixed header. */
	| { kind: 'definition'; definition: NodeDefinition | undefined }
	/** 0xe0…0xff: "not used" in WRP p.84. Skipped one byte at a time. */
	| { kind: 'unknown'; byte: number }

export interface ParseResult {
	tokens: Token[]
	/** Bytes used. The rest is an incomplete token: keep it and prepend it to the next chunk. */
	consumed: number
}

const decoder = new TextDecoder('utf-8')
function text(buf: Uint8Array, start: number, length: number): string {
	return decoder.decode(buf.subarray(start, start + length))
}
function view(buf: Uint8Array): DataView {
	return new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
}

/** Stops before the first token that is not complete yet. */
export function parseTokens(buf: Uint8Array): ParseResult {
	const tokens: Token[] = []
	const dv = view(buf)
	let pos = 0

	for (;;) {
		if (pos >= buf.length) break
		const start = pos
		const t = buf[pos]
		const bytesAfterToken = buf.length - pos - 1
		let token: Token | undefined
		let size = 1

		if (t <= TOKEN.INT_MAX) {
			token = { kind: 'int', value: t }
		} else if (t < TOKEN.STRING_FIRST) {
			token = { kind: 'node-index', index: t - TOKEN.NODE_INDEX_FIRST + 1 }
		} else if (t < TOKEN.NODE_NAME_FIRST) {
			const n = t - TOKEN.STRING_FIRST + 1
			if (bytesAfterToken < n) break
			token = { kind: 'string', value: text(buf, pos + 1, n) }
			size += n
		} else if (t < TOKEN.EMPTY_STRING) {
			const n = t - TOKEN.NODE_NAME_FIRST + 1
			if (bytesAfterToken < n) break
			token = { kind: 'node-name', name: text(buf, pos + 1, n) }
			size += n
		} else {
			switch (t) {
				case TOKEN.EMPTY_STRING:
					token = { kind: 'string', value: '' }
					break
				case TOKEN.BYTE_STRING: {
					if (bytesAfterToken < 1) break
					const n = buf[pos + 1] + 1
					if (bytesAfterToken < 1 + n) break
					token = { kind: 'string', value: text(buf, pos + 2, n) }
					size += 1 + n
					break
				}
				case TOKEN.WORD_NODE_INDEX:
					if (bytesAfterToken < 2) break
					token = { kind: 'node-index', index: dv.getUint16(pos + 1) + 1 }
					size += 2
					break
				case TOKEN.INT16:
					if (bytesAfterToken < 2) break
					token = { kind: 'int', value: dv.getInt16(pos + 1) }
					size += 2
					break
				case TOKEN.INT32:
					if (bytesAfterToken < 4) break
					token = { kind: 'int', value: dv.getInt32(pos + 1) }
					size += 4
					break
				case TOKEN.FLOAT32:
					if (bytesAfterToken < 4) break
					token = { kind: 'float', value: dv.getFloat32(pos + 1) }
					size += 4
					break
				case TOKEN.RAW_FLOAT32:
					if (bytesAfterToken < 4) break
					token = { kind: 'raw-float', value: dv.getFloat32(pos + 1) }
					size += 4
					break
				case TOKEN.NODE_HASH:
					if (bytesAfterToken < 4) break
					token = { kind: 'node-hash', id: dv.getUint32(pos + 1) }
					size += 4
					break
				case TOKEN.CLICK:
					token = { kind: 'click' }
					break
				case TOKEN.STEP:
					if (bytesAfterToken < 1) break
					token = { kind: 'step', value: dv.getInt8(pos + 1) }
					size += 1
					break
				case TOKEN.ROOT:
					token = { kind: 'root' }
					break
				case TOKEN.UP:
					token = { kind: 'up' }
					break
				case TOKEN.DATA_REQUEST:
					token = { kind: 'data-request' }
					break
				case TOKEN.DEFINITION_REQUEST:
					token = { kind: 'definition-request' }
					break
				case TOKEN.END:
					token = { kind: 'end' }
					break
				case TOKEN.DEFINITION: {
					// WRP p.84: 0xdf, len.w, [len.l], record. "If len.w==0 then len.l is used"
					if (bytesAfterToken < 2) break
					let length = dv.getUint16(pos + 1)
					let header = 3
					if (length === 0) {
						if (bytesAfterToken < 6) break
						length = dv.getUint32(pos + 3)
						header = 7
					}
					if (buf.length - pos < header + length) break
					token = {
						kind: 'definition',
						definition: parseNodeDefinition(buf.subarray(pos + header, pos + header + length)),
					}
					size = header + length
					break
				}
				default:
					token = { kind: 'unknown', byte: t }
			}
		}

		if (!token) {
			pos = start
			break
		}
		tokens.push(token)
		pos += size
	}

	return { tokens, consumed: pos }
}

/**
 * Parses a node definition record, the bytes after `0xdf len.w [len.l]` (WRP p.84):
 * `parent.l, hash.l, index.w, namelen.b, name, longnamelen.b, longname, flags.w, <type data>`.
 * Flags: b0…b3 unit, b4…b7 type, b9 read-only (WRP p.84–85, Table 3; same in libwing `src/node.rs`).
 * @returns undefined when the record is shorter than its header says.
 */
export function parseNodeDefinition(record: Uint8Array): NodeDefinition | undefined {
	const dv = view(record)
	let i = 0
	if (record.length < 11) return undefined
	const parentId = dv.getUint32(i)
	i += 4
	const id = dv.getUint32(i)
	i += 4
	const index = dv.getUint16(i)
	i += 2
	const nameLength = record[i++]
	if (record.length < i + nameLength + 1) return undefined
	const name = text(record, i, nameLength)
	i += nameLength
	const longNameLength = record[i++]
	if (record.length < i + longNameLength + 2) return undefined
	const longName = text(record, i, longNameLength)
	i += longNameLength
	const flags = dv.getUint16(i)

	return {
		parentId,
		id,
		index,
		name,
		longName,
		type: NODE_TYPES[(flags >> 4) & 0x0f] ?? 'unknown',
		unit: flags & 0x0f,
		readOnly: ((flags >> 9) & 1) === 1,
	}
}

/** The root node's id: children of the root report parent 0 (WRP p.25 example). */
export const ROOT_ID = 0

/**
 * Asks for the definitions of every child of node `id` (unescaped; frame it with `encodeFrame`).
 * Root: `0xda 0xdd`. Other nodes: `0xd7 <hash.l> 0xdd`. This is libwing's `request_node_definition`
 * (`src/console.rs`), which `tools/wingschema.rs` uses to walk the whole tree; the reply is one `0xdf` record per
 * child, then `0xde` (WRP p.25–27 examples).
 */
export function encodeChildDefinitionsRequest(id: number): Uint8Array {
	if (id === ROOT_ID) return Uint8Array.of(TOKEN.ROOT, TOKEN.DEFINITION_REQUEST)
	const out = new Uint8Array(6)
	out[0] = TOKEN.NODE_HASH
	view(out).setUint32(1, id >>> 0)
	out[5] = TOKEN.DEFINITION_REQUEST
	return out
}

/**
 * The numeric value of a value token, as `ControlEventSourceEvents.value` wants it.
 * Strings are converted with `Number()`; empty or non-numeric strings give NaN. Non-value tokens give undefined.
 */
export function tokenValue(token: Token): number | undefined {
	switch (token.kind) {
		case 'int':
		case 'float':
		case 'raw-float':
			return token.value
		case 'string':
			return token.value.trim() === '' ? NaN : Number(token.value)
		default:
			return undefined
	}
}
