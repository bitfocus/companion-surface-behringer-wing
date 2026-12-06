import {
	createModuleLogger,
	type DetectionSurfaceInfo,
	type DiscoveredRemoteSurfaceInfo,
	type RemoteSurfaceConnectionInfo,
	type SurfacePluginRemote,
	type SurfacePluginRemoteEvents,
} from '@companion-surface/base'
import EventEmitter from 'node:events'
import { randomUUID } from 'node:crypto'
import { WingConsole, type EventSourceFactory } from './console.js'
import { OscSubscriptionSource } from './events/osc-subscription.js'
import { NativeEventSource } from './events/native/index.js'
import { WingDiscovery } from './wing/discovery.js'
import { modelDisplayName, type WingInfo } from './wing/info.js'
import {
	CONNECTION_CONFIG_FIELDS,
	defaultConnectionOptions,
	firstViewChosen,
	parseConnectionConfig,
	settingsBlockingSave,
	type ConnectionConfig,
} from './config.js'

const createEventSource: EventSourceFactory = (config, client) =>
	config.eventSource === 'native'
		? new NativeEventSource({ host: config.address, port: config.nativePort })
		: new OscSubscriptionSource(client)

/** Every setting but the type and first layer at its default: see `defaultConnectionOptions`. */
export function discoveredConnection(info: WingInfo): DiscoveredRemoteSurfaceInfo {
	return {
		id: info.address,
		displayName: info.name,
		description: `Behringer ${modelDisplayName(info.model)}`,
		addresses: info.address,
		config: {
			...defaultConnectionOptions(),
			address: info.address,
			model: info.model,
			...firstViewChosen(info.model),
		},
	}
}

export interface WingSurfaceInfo {
	console: WingConsole
}

/** Each connection is one console, announced as one surface once it answers and its layers are claimed. */
export class WingRemoteService
	extends EventEmitter<SurfacePluginRemoteEvents<WingSurfaceInfo>>
	implements SurfacePluginRemote<WingSurfaceInfo>
{
	readonly #logger = createModuleLogger('Remote')
	readonly #consoles = new Map<string, { console: WingConsole; config: ConnectionConfig; configKey: string }>()
	#discovery: WingDiscovery | undefined

	readonly configFields = CONNECTION_CONFIG_FIELDS
	readonly checkConfigMatchesExpression = '$(objA:address) == $(objB:address) && $(objA:oscPort) == $(objB:oscPort)'

	async init(): Promise<void> {
		this.#discovery = new WingDiscovery()
		this.#discovery.on('found', (info) => {
			this.emit('connectionsFound', [discoveredConnection(info)])
		})
		this.#discovery.on('forgotten', (address) => this.emit('connectionsForgotten', [address]))
		this.#discovery.start()
	}

	async destroy(): Promise<void> {
		this.#discovery?.stop()
		this.#discovery = undefined
		await this.stopConnections([...this.#consoles.keys()])
	}

	async startConnections(connectionInfos: RemoteSurfaceConnectionInfo[]): Promise<void> {
		for (const { connectionId, config: raw } of connectionInfos) {
			const config = parseConnectionConfig(raw)
			const configKey = JSON.stringify(config)
			const existing = this.#consoles.get(connectionId)
			if (existing?.configKey === configKey) continue
			if (JSON.stringify(config.ignoredActs) !== JSON.stringify(existing?.config.ignoredActs ?? [])) {
				this.#logIgnoredActs(connectionId, config)
			}
			if (existing?.console.updateConfig(config)) {
				existing.config = config
				existing.configKey = configKey
				continue
			}
			if (existing) await this.stopConnections([connectionId])
			if (!config.address) continue

			this.#logger.info(
				`Starting ${connectionId}: ${modelDisplayName(config.model)} at ${config.address}:${config.oscPort}, layers ${config.views.join(', ') || '(none)'}`,
			)
			if (config.ignoredLayers.length > 0) {
				this.#logger.warn(
					`${connectionId}: skipped ${config.ignoredLayers.map((p) => `"${p}"`).join(', ')} in "Layers": ` +
						'use layers 1–16 and ranges such as 1-4, separated by commas or spaces.',
				)
			}
			if (config.homeLayerInLayers) {
				this.#logger.warn(
					`${connectionId}: layer ${config.homeLayer} is the Home layer, so it is not used as one of the Layers. ` +
						'Remove it from "Layers".',
				)
			}
			const blocking = settingsBlockingSave(raw)
			if (blocking.length > 0) {
				const labels = new Set(CONNECTION_CONFIG_FIELDS.filter((f) => blocking.includes(f.id)).map((f) => f.label))
				this.#logger.warn(
					`${connectionId} was saved by an earlier version of the plugin and has no value for ${[...labels].map((l) => `"${l}"`).join(', ')}. ` +
						'Companion cannot save it (Save does nothing), so those settings stay at their defaults. ' +
						'In Surfaces > Remote, remove the connection and add it again.',
				)
			}
			const wing = new WingConsole(config, createEventSource)
			wing.on('ready', (info) => {
				this.emit('surfacesConnected', [
					{
						deviceHandle: `${connectionId}/${randomUUID()}`,
						surfaceId: `wing-${info.serial || info.address}`,
						description: `Behringer ${modelDisplayName(config.model)}`,
						pluginInfo: { console: wing },
					},
				])
			})
			this.#consoles.set(connectionId, { console: wing, config, configKey })
			wing.start()
		}
	}

	async stopConnections(connectionIds: string[]): Promise<void> {
		await Promise.all(
			connectionIds.map(async (connectionId) => {
				const entry = this.#consoles.get(connectionId)
				if (!entry) return
				this.#consoles.delete(connectionId)
				this.#logger.info(`Stopping ${connectionId}`)
				await entry.console.stop()
			}),
		)
	}

	#logIgnoredActs(connectionId: string, config: ConnectionConfig): void {
		for (const ignored of config.ignoredActs) {
			const why =
				ignored.reason === 'overlaps' ? `it overlaps act ${ignored.other}` : 'use pages and ranges such as 11-15'
			this.#logger.warn(`${connectionId}: skipped "${ignored.act}" in "Acts": ${why}.`)
		}
	}

	rejectSurface(surfaceInfo: DetectionSurfaceInfo<WingSurfaceInfo>): void {
		// The layers stay claimed until the connection stops
		this.#logger.debug(`Surface ${surfaceInfo.surfaceId} was not opened`)
	}
}
