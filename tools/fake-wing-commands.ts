import type { FakeWing } from '../src/__tests__/fake-wing.ts'

export const USAGE =
	'  press U1/1 | release U1/1 | tap U1/1 | tap 1/2/bd | turn 1/1 +3 | layer 3 | mode DCA | get <path> | dump [filter] | quit'

const COMPACT_MODES = ['USER', 'DCA', 'MAIN']
const TAP_MS = 150

/** Returns what to print: `USAGE` for a command that this fake cannot do. */
export function runCommand(wing: FakeWing, line: string): string {
	const [command, arg = '', extra = '1'] = line.trim().split(/\s+/)
	const control = (...parts: string[]) => {
		const spec = arg.split('/').length === 2 ? `${arg}/${parts[0]}` : arg
		const path = `/$ctl/user/${spec}`
		return parts.includes(spec.split('/')[2]) && wing.values.has(`${path}/mode`) ? path : undefined
	}
	const noHolder = wing.holder ? '' : '  (no /*S holder yet: is the surface connected?)'

	switch (command) {
		case '':
			return ''
		case 'press':
		case 'release':
		case 'tap': {
			const button = control('bu', 'bd')
			if (!button) return USAGE
			if (command === 'release') wing.release(button)
			else wing.press(button)
			if (command === 'tap') setTimeout(() => wing.release(button), TAP_MS)
			return noHolder
		}
		case 'turn': {
			const encoder = control('enc')
			const delta = Number(extra)
			if (!encoder || !Number.isInteger(delta)) return USAGE
			const value = Number(wing.values.get(`${encoder}/val`) ?? 64) + delta
			wing.consoleSet(`${encoder}/val`, Math.max(0, Math.min(127, value)))
			return noHolder
		}
		case 'layer': {
			if (!wing.values.has('/$ctl/user/sel') || !/^([1-9]|1[0-6])$/.test(arg)) return USAGE
			wing.consoleSet('/$ctl/user/sel', Number(arg))
			return noHolder
		}
		case 'mode': {
			const mode = arg.toUpperCase()
			if (!wing.values.has('/$ctl/cfg/cscmode') || !COMPACT_MODES.includes(mode)) return USAGE
			wing.consoleSet('/$ctl/cfg/cscmode', mode)
			return noHolder
		}
		case 'get':
			return arg === '' ? USAGE : `  ${arg} = ${wing.values.get(arg)}`
		case 'dump':
			return [...wing.values]
				.filter(([path]) => path.includes(arg))
				.map(([path, value]) => `  ${path} = ${value}`)
				.join('\n')
		default:
			return USAGE
	}
}
