import {
	createModuleLogger,
	type OpenSurfaceResult,
	type SurfaceContext,
	type SurfacePlugin,
} from '@companion-surface/base'
import { WingRemoteService, type WingSurfaceInfo } from './remote.js'
import { WingSurface } from './surface.js'
import { createGrid } from './grid.js'
import { SURFACE_CONFIG_FIELDS } from './config.js'
import { modelDisplayName } from './wing/info.js'

const logger = createModuleLogger('Plugin')
const remote = new WingRemoteService()

const WingPlugin: SurfacePlugin<WingSurfaceInfo> = {
	remote,

	init: async (): Promise<void> => {
		await remote.init()
	},

	destroy: async (): Promise<void> => {
		await remote.destroy()
	},

	openSurface: async (
		surfaceId: string,
		pluginInfo: WingSurfaceInfo,
		context: SurfaceContext,
	): Promise<OpenSurfaceResult> => {
		const { console: wing, navigator } = pluginInfo
		// The console's reported model matches (a mismatch opens no surface), but the setting is what the page is built for
		const model = wing.config.model
		const views = wing.views.map((v) => v.id).join(', ')
		logger.debug(`Opening ${surfaceId}: ${wing.config.address}, layers ${views}`)
		const grid = createGrid(model, {
			grid: wing.config.compactGrid,
			pageButtons: wing.config.compactPageButtons,
		})

		return {
			surface: new WingSurface(surfaceId, `Behringer ${modelDisplayName(model)}`, wing, navigator, grid, context),
			registerProps: {
				brightness: false,
				surfaceLayout: grid.layout,
				pincodeMap: null,
				location: wing.config.address,
				canChangePage: { label: 'Follows the layer selected on the WING' },
				configFields: SURFACE_CONFIG_FIELDS,
			},
		}
	},
}

export default WingPlugin
