import { describe, expect, it } from 'vitest'
import { NativeFrameDecoder, encodeFrame } from '../framing.js'

const hex = (s: string): Buffer => Buffer.from(s.replace(/\s+/g, ''), 'hex')

function decodeAll(chunks: Uint8Array[]): { channel: number; hex: string }[] {
	const decoder = new NativeFrameDecoder()
	const out: { channel: number; hex: string }[] = []
	for (const chunk of chunks) {
		for (const { channel, data } of decoder.push(chunk)) {
			const last = out.at(-1)
			if (last && last.channel === channel) last.hex += data.toString('hex')
			else out.push({ channel, hex: data.toString('hex') })
		}
	}
	return out
}

describe('NativeFrameDecoder', () => {
	it('unescapes 0xdf 0xde to 0xdf (WRP p.83 example)', () => {
		expect(decodeAll([hex('dfd1 d702dfdeaf0e02')])).toEqual([{ channel: 1, hex: 'd702dfaf0e02' }])
	})

	it('keeps a lone 0xdf that is followed by a plain byte', () => {
		expect(decodeAll([hex('dfd1 d702dfaf0e02')])).toEqual([{ channel: 1, hex: 'd702dfaf0e02' }])
	})

	it('handles 0xdf 0xdf as the WRP p.83 receive routine does', () => {
		expect(decodeAll([hex('dfd1 d702dfdf0e02')])).toEqual([{ channel: 1, hex: 'd702dfdf0e02' }])
	})

	it('switches channels and groups bytes by channel', () => {
		expect(decodeAll([hex('dfd1 0102 dfd3 0304 dfd1 05')])).toEqual([
			{ channel: 1, hex: '0102' },
			{ channel: 3, hex: '0304' },
			{ channel: 1, hex: '05' },
		])
	})

	it('drops bytes before the first channel switch', () => {
		expect(decodeAll([hex('0102 dfd1 03')])).toEqual([{ channel: 1, hex: '03' }])
	})

	it('carries an escape across chunk boundaries', () => {
		expect(decodeAll([hex('df'), hex('d1 d7'), hex('df'), hex('de 01')])).toEqual([{ channel: 1, hex: 'd7df01' }])
		expect(decodeAll([hex('dfd1 01df'), hex('d3 02')])).toEqual([
			{ channel: 1, hex: '01' },
			{ channel: 3, hex: '02' },
		])
	})

	it('decodes the same bytes whichever way the stream is split', () => {
		const wire = hex('dfd1 d702dfdeaf0e02 dfdf0e dfd3 aa dfd1 dfde dfdedede')
		const whole = decodeAll([wire])
		for (let cut = 1; cut < wire.length; cut++) {
			expect(decodeAll([wire.subarray(0, cut), wire.subarray(cut)])).toEqual(whole)
		}
		expect(decodeAll([...wire].map((b) => Uint8Array.of(b)))).toEqual(whole)
	})
})

describe('encodeFrame', () => {
	it('matches the WRP p.83 transmit examples', () => {
		expect(encodeFrame(0, hex('d702dfaf0e02')).toString('hex')).toBe('dfd0d702dfaf0e02')
		expect(encodeFrame(1, hex('d702dfdf0e02')).toString('hex')).toBe('dfd1d702dfdf0e02')
		expect(encodeFrame(0, hex('d702dfd10e02')).toString('hex')).toBe('dfd0d702dfded10e02')
	})

	it('escapes a trailing 0xdf', () => {
		expect(encodeFrame(1, hex('01df')).toString('hex')).toBe('dfd101dfde')
	})

	it('encodes only a channel switch for empty data (the libwing keep-alive)', () => {
		expect(encodeFrame(1, new Uint8Array()).toString('hex')).toBe('dfd1')
	})

	it('round-trips through the decoder', () => {
		let seed = 7
		const rand = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 256
		for (let n = 0; n < 200; n++) {
			// Bias towards the special bytes
			const data = Uint8Array.from({ length: 1 + (n % 17) }, () => (rand() < 128 ? 0xd0 + (rand() % 16) : rand()))
			const decoded = decodeAll([encodeFrame(1, data)])
			expect(decoded).toEqual([{ channel: 1, hex: Buffer.from(data).toString('hex') }])
		}
	})

	it('rejects invalid channels', () => {
		expect(() => encodeFrame(14, new Uint8Array())).toThrow(RangeError)
		expect(() => encodeFrame(-1, new Uint8Array())).toThrow(RangeError)
	})
})
