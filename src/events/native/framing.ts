/**
 * Framing of the WING native protocol on TCP 2222: the `0xdf` escape byte and the channel switch `0xdf 0xd<ChID>`.
 *
 * Both routines follow the sample receive and transmit routines in WRP p.83 byte for byte, including the handling
 * of `0xdf 0xdf`. Pure code: no sockets, no timers.
 */

/** The escape byte (WRP p.83 `NRP_ESCAPE_CODE`). */
export const ESCAPE = 0xdf
/** After an escape, stands for a literal `0xdf` (WRP p.83 `NRP_ESCAPE_CODE - 1`). */
export const LITERAL_ESCAPE = 0xde
/** `0xdf 0xd<ChID>` selects channel ChID (WRP p.82–83 `NRP_CHANNEL_ID_BASE`). */
export const CHANNEL_BASE = 0xd0
/** ChID 0x0…0xD (WRP p.82, Table 1; p.83 `NRP_NUM_CHANNELS`). */
export const CHANNEL_COUNT = 14

/**
 * ChID of "Audio Engine & Control requests" (WRP p.82, Table 1: channel 2 = ChID 1). Node navigation, node
 * definitions and value data use it (WRP p.84). libwing selects it on connect with `0xdf 0xd1`
 * (libwing `src/console.rs`, `WingConsole::connect`).
 */
export const AUDIO_ENGINE_CHANNEL = 1

/** Bytes that arrived on one channel. `channel` is the ChID (0…13). */
export interface ChannelData {
	channel: number
	data: Buffer
}

/**
 * Unescapes the console's TCP byte stream and groups the bytes by the channel they were sent on.
 * Holds the escape state between chunks, so an escape split across two TCP chunks decodes correctly.
 */
export class NativeFrameDecoder {
	#escaped = false
	#channel = -1

	/** The ChID currently selected by the sender, or -1 before the first channel switch. */
	get channel(): number {
		return this.#channel
	}

	/**
	 * Decodes one TCP chunk. Bytes received before the first channel switch are dropped, as WRP p.83 does
	 * (`if (ch_id_rx >= 0) data_rx(...)`).
	 */
	push(chunk: Uint8Array): ChannelData[] {
		const out: ChannelData[] = []
		let run: number[] = []
		const flush = (): void => {
			if (run.length > 0) out.push({ channel: this.#channel, data: Buffer.from(run) })
			run = []
		}
		const emit = (byte: number): void => {
			if (this.#channel >= 0) run.push(byte)
		}

		for (const received of chunk) {
			if (received === ESCAPE && !this.#escaped) {
				this.#escaped = true
				continue
			}
			let byte = received
			// WRP p.83: a second 0xdf while escaped is emitted as data and the escape stays pending
			if (this.#escaped && byte !== ESCAPE) {
				this.#escaped = false
				if (byte === LITERAL_ESCAPE) {
					byte = ESCAPE
				} else if (byte >= CHANNEL_BASE && byte < CHANNEL_BASE + CHANNEL_COUNT) {
					flush()
					this.#channel = byte - CHANNEL_BASE
					continue
				} else {
					emit(ESCAPE)
				}
			}
			emit(byte)
		}
		flush()
		return out
	}
}

/**
 * Escapes `data` for the wire as the WRP p.83 transmit routine does: a `0xdf` that is followed by a byte in
 * `0xd0…0xde`, or that ends the data, gets a `0xde` inserted after it. The result always starts with the channel
 * switch `0xdf 0xd<channel>`, so every write is self-contained.
 */
export function encodeFrame(channel: number, data: Uint8Array): Buffer {
	if (!Number.isInteger(channel) || channel < 0 || channel >= CHANNEL_COUNT) {
		throw new RangeError(`Invalid native channel ${channel}`)
	}
	const out = [ESCAPE, CHANNEL_BASE + channel]
	let escaped = false
	for (const byte of data) {
		if (escaped && byte >= CHANNEL_BASE && byte <= CHANNEL_BASE + CHANNEL_COUNT) out.push(LITERAL_ESCAPE)
		escaped = byte === ESCAPE
		out.push(byte)
	}
	if (escaped) out.push(LITERAL_ESCAPE)
	return Buffer.from(out)
}
