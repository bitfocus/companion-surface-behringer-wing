import { describe, expect, it } from 'vitest'
import { DEFAULT_CONNECTION_CONFIG } from '../config.js'
import { WingConsole } from '../console.js'
import { WingLink } from '../wing/link.js'
import { subscriptionAdapter } from '../wing/osc-adapter.js'
import { fakeInitialValues, FakeWing } from './fake-wing.js'

const fake = (model: string) => new FakeWing(model, fakeInitialValues(model))

describe('the fake Compact', () => {
	it('starts in USER mode, so the surface sees its buttons', async () => {
		const wing = fake('wing-compact')
		await wing.start()
		const config = { ...DEFAULT_CONNECTION_CONFIG, model: 'compact' as const, views: ['U'], address: '127.0.0.1' }
		const console_ = new WingConsole(config, new WingLink(subscriptionAdapter({ ...config, oscPort: wing.port })))
		try {
			const ready = new Promise((resolve) => console_.once('ready', resolve))
			console_.start()
			await ready
			expect(console_.activeView).toBe(0)
		} finally {
			await console_.stop()
			wing.stop()
		}
	})
})
