import { afterEach, describe, expect, it, vi } from 'vitest'
import { WingConsole } from '../console.js'
import { DEFAULT_CONNECTION_CONFIG } from '../config.js'
import { OscSubscriptionSource } from '../events/osc-subscription.js'
import { type View } from '../wing/banks.js'
import { fakeInitialValues, FakeWing } from './fake-wing.js'

async function waitFor(check: () => boolean, timeout = 3000): Promise<void> {
	const start = performance.now()
	while (!check()) {
		if (performance.now() - start > timeout) throw new Error('Timed out')
		await new Promise((r) => setTimeout(r, 10))
	}
}

const opts = { names: true, colors: true }
const go = { text: 'Go', color: '#ff0000' }
const empty = { text: '', color: '#000000' }

describe('WingConsole on a fake full WING: takes over and gives back', () => {
	let wing: FakeWing
	let console_: WingConsole
	let views: View[]

	async function connect(extra: Record<string, string> = {}, config: Partial<typeof DEFAULT_CONNECTION_CONFIG> = {}) {
		wing = new FakeWing('ngc-full', { ...fakeInitialValues('ngc-full'), ...extra })
		await wing.start()
		let ready: View[] | null = null
		console_ = new WingConsole(
			{ ...DEFAULT_CONNECTION_CONFIG, address: '127.0.0.1', oscPort: wing.port, views: ['1'], ...config },
			(_config, client) => new OscSubscriptionSource(client),
		)
		console_.on('ready', (_info, v) => (ready = v))
		console_.start()
		await waitFor(() => ready !== null && wing.holder !== null)
		views = ready!
	}

	afterEach(async () => {
		vi.useRealTimers()
		await console_.stop()
		wing.stop()
	})

	it('gives back a control whose original was itself MIDI CC push (its channel, CC and name)', async () => {
		await connect({
			'/$ctl/user/1/1/bu/mode': 'MIDICCP',
			'/$ctl/user/1/1/bu/ch': '3',
			'/$ctl/user/1/1/bu/cc': '40',
			'/$ctl/user/1/1/bu/val': '100',
			'/$ctl/user/1/1/bu/name': 'Fog',
		})
		const layer1 = views[0].banks[0]
		console_.draw(layer1, 1, 'bu', go, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/bu/name') === 'Go')
		console_.draw(layer1, 1, 'bu', empty, opts)
		await waitFor(() => wing.values.get('/$ctl/user/1/1/col') === '3')
		await new Promise((r) => setTimeout(r, 100))
		expect(wing.values.get('/$ctl/user/1/1/bu/name')).toBe('Fog')
		expect(wing.values.get('/$ctl/user/1/1/bu/ch')).toBe('3')
		expect(wing.values.get('/$ctl/user/1/1/bu/cc')).toBe('40')
		expect(wing.values.get('/$ctl/user/1/1/bu/val')).toBe('100')
	})
})
