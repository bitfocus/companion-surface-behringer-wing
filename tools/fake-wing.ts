/**
 * An interactive fake WING for trying the surface in Companion by hand, until the emulator in the Wing module
 * repo can simulate presses (docs/emulator-request-cc-buttons.md).
 *
 *   node tools/fake-wing.ts [--model wing-compact|ngc-full|wing-rack] [--host 127.0.0.1] [--port 2223]
 *
 * For a clickable version with live labels and colours, see tools/fake-wing-web.ts.
 *
 * Commands: press <bank>/<col>[/bu|bd], release …, tap …, turn <layer>/<col> <delta>, get <path>, dump [filter], help, quit
 */
import readline from 'node:readline'
import { parseArgs } from 'node:util'
import { fakeInitialValues, FakeWing } from '../src/__tests__/fake-wing.ts'

const { values: flags } = parseArgs({
	options: {
		model: { type: 'string', default: 'wing-compact' },
		host: { type: 'string', default: '127.0.0.1' },
		port: { type: 'string', default: '2223' },
	},
})

const wing = new FakeWing(flags.model, fakeInitialValues(flags.model))
await wing.start(Number(flags.port), flags.host)
console.log(`Fake ${flags.model} on ${flags.host}:${wing.port}. Type "help".`)

const controlPath = (spec: string, defaultPart: string) => {
	const parts = spec.split('/')
	if (parts.length === 2) parts.push(defaultPart)
	return `/$ctl/user/${parts.join('/')}`
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'wing> ' })
rl.prompt()
rl.on('line', (line) => {
	const [cmd, arg, extra] = line.trim().split(/\s+/)
	if (!wing.holder && ['press', 'release', 'tap', 'turn'].includes(cmd))
		console.log('  (no /*S holder yet: is the surface connected?)')
	switch (cmd) {
		case 'press':
			wing.press(controlPath(arg, 'bu'))
			break
		case 'release':
			wing.release(controlPath(arg, 'bu'))
			break
		case 'tap':
			wing.press(controlPath(arg, 'bu'))
			setTimeout(() => wing.release(controlPath(arg, 'bu')), 150)
			break
		case 'turn': {
			const path = `${controlPath(arg, 'enc')}/val`
			const next = Math.max(0, Math.min(127, Number(wing.values.get(path) ?? 64) + Number(extra ?? 1)))
			wing.consoleSet(path, next)
			break
		}
		case 'get':
			console.log(`  ${arg} = ${wing.values.get(arg)}`)
			break
		case 'dump':
			for (const [k, v] of wing.values) if (!arg || k.includes(arg)) console.log(`  ${k} = ${v}`)
			break
		case 'quit':
			process.exit(0)
			break
		case '':
		case undefined:
			break
		default:
			console.log(
				'  press U1/1 | release U1/1 | tap U1/1 | tap 1/2/bd | turn 1/1 +3 | get <path> | dump [filter] | quit',
			)
	}
	rl.prompt()
})
