import { describe, expect, it } from 'vitest'
import type { SurfaceContext } from '@companion-surface/base'
import WingPlugin from '../main.js'
import { DEFAULT_CONNECTION_CONFIG, type ConnectionConfig } from '../config.js'
import type { WingConsole } from '../console.js'
import type { WingInfo } from '../wing/info.js'
import { Navigator } from '../navigator/navigator.js'

/** Only what `openSurface` reads of the console. */
function stubConsole(config: Partial<ConnectionConfig>, info: Partial<WingInfo> | null): WingConsole {
	return {
		config: { ...DEFAULT_CONNECTION_CONFIG, address: '10.0.0.5', ...config },
		info,
		views: [],
	} as unknown as WingConsole
}

function withNavigator(console_: WingConsole) {
	return { console: console_, navigator: new Navigator(console_.config) }
}

describe('openSurface', () => {
	it('takes the product name and the grid from the configured console type', async () => {
		const result = await WingPlugin.openSurface(
			'wing-S1',
			withNavigator(stubConsole({ model: 'compact', compactGrid: '2x8', compactPageButtons: 'top' }, null)),
			{} as SurfaceContext,
		)
		expect(result.surface.productName).toBe('Behringer WING Compact')
		expect(result.registerProps.surfaceLayout.controls['b3']).toEqual({ row: 1, column: 0 })
		expect(result.registerProps.surfaceLayout.controls['b1']).toBeUndefined()
	})

	it('uses the layer grid for a WING Rack: encoders on row 0', async () => {
		const result = await WingPlugin.openSurface(
			'wing-S2',
			withNavigator(stubConsole({ model: 'rack' }, { model: 'compact' })),
			{} as SurfaceContext,
		)
		expect(result.surface.productName).toBe('Behringer WING Rack')
		expect(Object.values(result.registerProps.surfaceLayout.controls).filter((c) => c.row === 0)).toHaveLength(4)
		expect(result.registerProps.surfaceLayout.controls['b5']).toBeUndefined()
	})
})
