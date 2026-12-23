import { vi } from 'vitest'

const STEP_MS = 100
const realTimeout = globalThis.setTimeout

/** Fake timers and clocks for code that uses real sockets on loopback: pass time with `passTime`. */
export function useSocketTime(): void {
	vi.useFakeTimers({
		toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
	})
}

/** Lets the sockets deliver between the steps. */
export async function passTime(ms: number): Promise<void> {
	for (let passed = 0; passed < ms; passed += STEP_MS) {
		await vi.advanceTimersByTimeAsync(Math.min(STEP_MS, ms - passed))
		await new Promise((resolve) => realTimeout(resolve, 2))
	}
}
