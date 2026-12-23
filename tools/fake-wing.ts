/**
 * An interactive fake WING for trying the surface in Companion by hand, until the emulator in the Wing module
 * repo can simulate presses (docs/emulator-request-cc-buttons.md).
 *
 *   node tools/fake-wing.ts [--model wing-compact|ngc-full|wing-rack] [--host 127.0.0.1] [--port 2223] [--serial S0001]
 *
 * Companion names a WING surface after its serial, so two fakes running side by side need different ones: the
 * default is S + the bound OSC port.
 *
 * For a clickable version with live labels and colours, see tools/fake-wing-web.ts.
 *
 * Type "help" for the commands (tools/fake-wing-commands.ts).
 */
import readline from 'node:readline'
import { parseArgs } from 'node:util'
import { fakeInitialValues, FakeWing } from '../src/__tests__/fake-wing.ts'
import { runCommand } from './fake-wing-commands.ts'
import { orExit, parseModelOption, parsePortOption } from './options.ts'

const { values: flags } = orExit(() =>
	parseArgs({
		options: {
			model: { type: 'string', default: 'wing-compact' },
			host: { type: 'string', default: '127.0.0.1' },
			port: { type: 'string', default: '2223' },
			serial: { type: 'string' },
		},
	}),
)
const model = orExit(() => parseModelOption(flags.model))
const port = orExit(() => parsePortOption('--port', flags.port))

const wing = new FakeWing(model, fakeInitialValues(model), flags.serial)
try {
	await wing.start(port, flags.host)
	if (!flags.serial) wing.serial = `S${wing.port}`
} catch (e) {
	console.error(`Cannot listen for OSC on ${flags.host}:${port}: ${e instanceof Error ? e.message : e}`)
	process.exit(1)
}
console.log(`Fake ${model} on ${flags.host}:${wing.port}. Type "help".`)

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'wing> ' })
rl.prompt()
rl.on('line', (line) => {
	if (line.trim() === 'quit') process.exit(0)
	const output = runCommand(wing, line)
	if (output !== '') console.log(output)
	rl.prompt()
})
