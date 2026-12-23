const MODELS = ['wing-compact', 'ngc-full', 'wing-rack']

export function parseModelOption(text: string): string {
	if (!MODELS.includes(text)) throw new Error(`--model must be one of ${MODELS.join(', ')}, not "${text}"`)
	return text
}

/** 0 is allowed: any free port. */
export function parsePortOption(option: string, text: string): number {
	const port = /^\d+$/.test(text) ? Number(text) : NaN
	if (!(port <= 65535)) throw new Error(`${option} must be a port from 0 to 65535, not "${text}"`)
	return port
}

/** Ends the program with one line, not a stack trace, if `read` throws. */
export function orExit<T>(read: () => T): T {
	try {
		return read()
	} catch (e) {
		console.error(e instanceof Error ? e.message : e)
		process.exit(1)
	}
}
