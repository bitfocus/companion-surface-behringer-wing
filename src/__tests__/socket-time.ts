import dgram from 'node:dgram'
import { vi } from 'vitest'

const STEP_MS = 100
const DELIVERY_TIMEOUT_MS = 5000
const now = performance.now.bind(performance)
type Method = (this: dgram.Socket, ...args: unknown[]) => unknown
const send = Reflect.get(dgram.Socket.prototype, 'send') as Method
const emit = Reflect.get(dgram.Socket.prototype, 'emit') as Method
let packetsUnderWay = 0

/**
 * Fake timers and clocks for code that uses real UDP sockets on loopback: pass time with `passTime`. Both ends must be
 * in this process, and open.
 */
export function useSocketTime(): void {
	packetsUnderWay = 0
	vi.spyOn(dgram.Socket.prototype, 'send').mockImplementation(function (this: dgram.Socket, ...args: unknown[]) {
		packetsUnderWay++
		Reflect.apply(send, this, args)
	})
	vi.spyOn(dgram.Socket.prototype, 'emit').mockImplementation(function (this: dgram.Socket, ...args: unknown[]) {
		if (args[0] === 'message') packetsUnderWay--
		return Reflect.apply(emit, this, args) as boolean
	})
	vi.useFakeTimers({
		toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
	})
}

/** Every packet sent in a step, and every answer to it, arrives in that step. */
export async function passTime(ms: number): Promise<void> {
	for (let passed = 0; passed < ms; passed += STEP_MS) {
		await vi.advanceTimersByTimeAsync(Math.min(STEP_MS, ms - passed))
		const deadline = now() + DELIVERY_TIMEOUT_MS
		while (packetsUnderWay > 0) {
			if (now() > deadline) throw new Error('A packet did not arrive')
			await new Promise((resolve) => setImmediate(resolve))
		}
	}
}
