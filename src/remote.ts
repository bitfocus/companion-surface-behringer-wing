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
import { WingConsole } from './console.js'
import { WingLink } from './wing/link.js'
import { nativeAdapter, subscriptionAdapter } from './wing/osc-adapter.js'
import { Navigator } from './navigator/navigator.js'
import { WingDiscovery } from './wing/discovery.js'
import { modelDisplayName, type WingInfo } from './wing/info.js'
import {
	CONNECTION_CONFIG_FIELDS,
	defaultConnectionOptions,
	parseConnectionConfig,
	sameSetup,
	settingLabel,
	settingsBlockingSave,
	setupProblems,
	type ConnectionConfig,
} from './config.js'

// Companion saves a connection as a stop and then a start, without waiting between them (Surface/Outbound.ts saveConfig)
const SAVE_GRACE_MS = 1000

function linkTo(config: ConnectionConfig): WingLink {
	return new WingLink(config.eventSource === 'native' ? nativeAdapter(config) : subscriptionAdapter(config))
}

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
		},
	}
}

const sameConsole = (a: ConnectionConfig, b: ConnectionConfig) => a.address === b.address && a.oscPort === b.oscPort

function chosenViews(config: ConnectionConfig): string {
	if (config.model === 'compact') return 'User mode'
	const home = config.homeLayer === null ? '' : `, Home layer ${config.homeLayer}`
	return `layers ${config.views.join(', ') || '(none)'}${home}`
}

export interface WingSurfaceInfo {
	console: WingConsole
	navigator: Navigator
}

interface ConnectionStart {
	connectionId: string
	raw: RemoteSurfaceConnectionInfo['config']
	config: ConnectionConfig
}

interface StoppingConnection {
	connectionId: string
	config: ConnectionConfig
	done: Promise<void>
}

/** Each connection is one console, announced as one surface once it answers and its layers are claimed. */
export class WingRemoteService
	extends EventEmitter<SurfacePluginRemoteEvents<WingSurfaceInfo>>
	implements SurfacePluginRemote<WingSurfaceInfo>
{
	readonly #logger = createModuleLogger('Remote')
	readonly #consoles = new Map<string, { console: WingConsole; config: ConnectionConfig; configKey: string }>()
	readonly #pendingStops = new Map<string, { timer: NodeJS.Timeout; done: Promise<void>; settle: () => void }>()
	readonly #waitingStarts = new Map<string, ConnectionStart>()
	readonly #stopping = new Set<StoppingConnection>()
	#destroying = false
	#discovery: WingDiscovery | undefined
	readonly #linkTo: (config: ConnectionConfig) => WingLink

	constructor(options: { linkTo?: (config: ConnectionConfig) => WingLink } = {}) {
		super()
		this.#linkTo = options.linkTo ?? linkTo
	}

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
		this.#destroying = true
		this.#waitingStarts.clear()
		await Promise.all([...this.#consoles.keys()].map(async (connectionId) => this.#stop(connectionId)))
		await Promise.all([...this.#stopping].map(async ({ done }) => done))
		this.#destroying = false
	}

	async startConnections(connectionInfos: RemoteSurfaceConnectionInfo[]): Promise<void> {
		if (this.#destroying) return
		const starts: ConnectionStart[] = []
		for (const { connectionId, config: raw } of connectionInfos) {
			const config = parseConnectionConfig(raw)
			if (this.#applyLive(connectionId, config)) continue
			void this.#stop(connectionId)
			const start = { connectionId, raw, config }
			this.#waitingStarts.set(connectionId, start)
			starts.push(start)
		}
		for (const start of starts) {
			const { connectionId, raw, config } = start
			await this.#givenBack(start)
			if (this.#waitingStarts.get(connectionId) !== start) continue
			this.#waitingStarts.delete(connectionId)
			if (!config.address) continue

			this.#logger.info(
				`Starting ${connectionId}: ${modelDisplayName(config.model)} at ${config.address}:${config.oscPort}, ${chosenViews(config)}`,
			)
			this.#logSetupProblems(connectionId, config)
			const blocking = settingsBlockingSave(raw)
			if (blocking.length > 0) {
				this.#logger.warn(
					`${connectionId} was saved by an earlier version of the plugin and has no valid value for ${blocking.map((id) => `"${settingLabel(id)}"`).join(', ')}. ` +
						'Companion cannot save it (Save does nothing) until every setting has a valid value. ' +
						'In Surfaces > Remote, remove the connection and add it again.',
				)
			}
			const wing = new WingConsole(config, this.#linkTo(config))
			const navigator = new Navigator(config)
			wing.on('ready', (info) => {
				this.emit('surfacesConnected', [
					{
						deviceHandle: `${connectionId}/${randomUUID()}`,
						surfaceId: `wing-${info.serial || info.address}`,
						description: `Behringer ${modelDisplayName(config.model)}`,
						pluginInfo: { console: wing, navigator },
					},
				])
			})
			this.#consoles.set(connectionId, { console: wing, config, configKey: JSON.stringify(config) })
			wing.start()
		}
	}

	/**
	 * A connection to the same console that is on its way out has to go first, whatever its id: its modes would be read
	 * as the engineer's originals.
	 */
	async #givenBack({ connectionId, config }: ConnectionStart): Promise<void> {
		for (;;) {
			for (const id of this.#pendingStops.keys()) {
				const leaving = this.#consoles.get(id)
				if (leaving && sameConsole(leaving.config, config)) void this.#stop(id)
			}
			const inTheWay = [...this.#stopping].filter(
				(s) => s.connectionId === connectionId || sameConsole(s.config, config),
			)
			if (inTheWay.length === 0) return
			await Promise.all(inTheWay.map(async (s) => s.done))
		}
	}

	/** Returns false if there is no running connection, or if it needs a restart. */
	#applyLive(connectionId: string, config: ConnectionConfig): boolean {
		const existing = this.#consoles.get(connectionId)
		if (!existing) return false
		const configKey = JSON.stringify(config)
		if (existing.configKey !== configKey) {
			if (!existing.console.updateConfig(config)) return false
			if (!sameSetup(config, existing.config)) this.#logSetupProblems(connectionId, config)
			existing.config = config
			existing.configKey = configKey
		}
		const pending = this.#pendingStops.get(connectionId)
		clearTimeout(pending?.timer)
		this.#pendingStops.delete(connectionId)
		pending?.settle()
		return true
	}

	/** A start for the same connection within `SAVE_GRACE_MS` cancels the stop: it was a Save. */
	async stopConnections(connectionIds: string[]): Promise<void> {
		await Promise.all(connectionIds.map(async (connectionId) => this.#stopAfterGrace(connectionId)))
	}

	async #stopAfterGrace(connectionId: string): Promise<void> {
		this.#waitingStarts.delete(connectionId)
		if (!this.#consoles.has(connectionId)) return this.#stopped(connectionId)
		const pending = this.#pendingStops.get(connectionId)
		if (pending) return pending.done
		let settle = () => {}
		const done = new Promise<void>((resolve) => (settle = resolve))
		const timer = setTimeout(() => void this.#stop(connectionId), SAVE_GRACE_MS)
		this.#pendingStops.set(connectionId, { timer, done, settle })
		return done
	}

	/** Resolves once the controls are given back. Never rejects. */
	async #stop(connectionId: string): Promise<void> {
		const pending = this.#pendingStops.get(connectionId)
		clearTimeout(pending?.timer)
		this.#pendingStops.delete(connectionId)
		const entry = this.#consoles.get(connectionId)
		if (entry) {
			this.#consoles.delete(connectionId)
			this.#logger.info(`Stopping ${connectionId}`)
			const stopping: StoppingConnection = {
				connectionId,
				config: entry.config,
				done: entry.console
					.stop()
					.catch((e) => this.#logger.error(`Failed to stop ${connectionId}: ${e}`))
					.finally(() => this.#stopping.delete(stopping)),
			}
			this.#stopping.add(stopping)
		}
		await this.#stopped(connectionId)
		pending?.settle()
	}

	async #stopped(connectionId: string): Promise<void> {
		await Promise.all([...this.#stopping].filter((s) => s.connectionId === connectionId).map(async (s) => s.done))
	}

	#logSetupProblems(connectionId: string, config: ConnectionConfig): void {
		for (const problem of setupProblems(config)) this.#logger.warn(`${connectionId}: ${problem}`)
	}

	rejectSurface(surfaceInfo: DetectionSurfaceInfo<WingSurfaceInfo>): void {
		// The layers stay claimed until the connection stops
		this.#logger.debug(`Surface ${surfaceInfo.surfaceId} was not opened`)
	}
}
