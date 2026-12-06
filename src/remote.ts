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
import { viewsForModel } from './wing/banks.js'
import {
	CONNECTION_CONFIG_FIELDS,
	defaultConnectionOptions,
	firstViewChosen,
	parseConnectionConfig,
	sameSetup,
	settingLabel,
	settingsBlockingSave,
	setupProblems,
	type ConnectionConfig,
} from './config.js'

// Companion saves a connection as a stop and then a start, without waiting between them (Surface/Outbound.ts saveConfig)
const SAVE_GRACE_MS = 1000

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

function chosenViews(config: ConnectionConfig): string {
	if (config.model === 'compact') {
		const modes = viewsForModel('compact').filter((v) => config.views.includes(v.id))
		return `modes ${modes.map((v) => v.label).join(', ') || '(none)'}`
	}
	const home = config.homeLayer === null ? '' : `, Home layer ${config.homeLayer}`
	return `layers ${config.views.join(', ') || '(none)'}${home}`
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
	readonly #pendingStops = new Map<string, { timer: NodeJS.Timeout; done: Promise<void>; settle: () => void }>()
	readonly #stopping = new Set<Promise<void>>()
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
		for (const pending of this.#pendingStops.values()) clearTimeout(pending.timer)
		await Promise.all([...this.#consoles.keys()].map(async (connectionId) => this.#stop(connectionId)))
		await Promise.all(this.#stopping)
	}

	async startConnections(connectionInfos: RemoteSurfaceConnectionInfo[]): Promise<void> {
		for (const { connectionId, config: raw } of connectionInfos) {
			const pending = this.#pendingStops.get(connectionId)
			if (pending) {
				clearTimeout(pending.timer)
				this.#pendingStops.delete(connectionId)
				pending.settle()
			}
			const config = parseConnectionConfig(raw)
			const configKey = JSON.stringify(config)
			const existing = this.#consoles.get(connectionId)
			if (existing?.configKey === configKey) continue
			if (existing?.console.updateConfig(config)) {
				if (!sameSetup(config, existing.config)) this.#logSetupProblems(connectionId, config)
				existing.config = config
				existing.configKey = configKey
				continue
			}
			if (existing) await this.#stop(connectionId)
			if (!config.address) continue

			this.#logger.info(
				`Starting ${connectionId}: ${modelDisplayName(config.model)} at ${config.address}:${config.oscPort}, ${chosenViews(config)}`,
			)
			this.#logSetupProblems(connectionId, config)
			const blocking = settingsBlockingSave(raw)
			if (blocking.length > 0) {
				this.#logger.warn(
					`${connectionId} was saved by an earlier version of the plugin and has no valid value for ${blocking.map((id) => `"${settingLabel(id)}"`).join(', ')}. ` +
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

	/** A start for the same connection within `SAVE_GRACE_MS` cancels the stop: it was a Save. */
	async stopConnections(connectionIds: string[]): Promise<void> {
		await Promise.all(connectionIds.map(async (connectionId) => this.#stopAfterGrace(connectionId)))
	}

	async #stopAfterGrace(connectionId: string): Promise<void> {
		if (!this.#consoles.has(connectionId)) return
		const pending = this.#pendingStops.get(connectionId)
		if (pending) return pending.done
		let settle = () => {}
		const done = new Promise<void>((resolve) => (settle = resolve))
		const timer = setTimeout(() => {
			this.#pendingStops.delete(connectionId)
			this.#stop(connectionId)
				.catch((e) => this.#logger.error(`Failed to stop ${connectionId}: ${e}`))
				.finally(settle)
		}, SAVE_GRACE_MS)
		this.#pendingStops.set(connectionId, { timer, done, settle })
		return done
	}

	async #stop(connectionId: string): Promise<void> {
		const pending = this.#pendingStops.get(connectionId)
		this.#pendingStops.delete(connectionId)
		const entry = this.#consoles.get(connectionId)
		if (entry) {
			this.#consoles.delete(connectionId)
			this.#logger.info(`Stopping ${connectionId}`)
			const stopping = entry.console.stop()
			this.#stopping.add(stopping)
			await stopping.finally(() => this.#stopping.delete(stopping))
		}
		if (pending) {
			clearTimeout(pending.timer)
			pending.settle()
		}
	}

	#logSetupProblems(connectionId: string, config: ConnectionConfig): void {
		for (const problem of setupProblems(config)) this.#logger.warn(`${connectionId}: ${problem}`)
	}

	rejectSurface(surfaceInfo: DetectionSurfaceInfo<WingSurfaceInfo>): void {
		// The layers stay claimed until the connection stops
		this.#logger.debug(`Surface ${surfaceInfo.surfaceId} was not opened`)
	}
}
