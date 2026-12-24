import EventEmitter from 'node:events'
import { WingOscClient, type WingOscClientOptions } from './osc-client.js'
import type { WingInfo } from './info.js'
import type { WingAdapter, WingAdapterEvents, WingValue } from './link.js'
import type { ControlEventSource } from '../events/source.js'
import { OscSubscriptionSource } from '../events/osc-subscription.js'
import { NativeEventSource } from '../events/native/index.js'

export type EventSourceFactory = (client: WingOscClient) => ControlEventSource

/**
 * Reads and writes over OSC (UDP); console changes come from an event source, which starts only once the link
 * listens, so a console that is refused keeps its single OSC Subscription free.
 */
export class OscAdapter extends EventEmitter<WingAdapterEvents> implements WingAdapter {
	readonly #client: WingOscClient
	readonly #createSource: EventSourceFactory
	#source: ControlEventSource | null = null

	constructor(options: WingOscClientOptions, createSource: EventSourceFactory) {
		super()
		this.#client = new WingOscClient(options)
		this.#createSource = createSource
		this.#client.on('connected', (info) => {
			this.#source?.recover?.()
			this.emit('connected', info)
		})
		this.#client.on('lost', () => this.emit('lost'))
		this.#client.on('interrupted', () => this.emit('interrupted'))
		this.#client.on('sent', (path, value) => this.emit('sent', path, value))
	}

	get info(): WingInfo | null {
		return this.#client.info
	}

	get reportsEveryWrite(): boolean {
		return this.#source?.kind === 'native'
	}

	start(): void {
		this.#client.start()
	}

	stop(): void {
		this.listen([])
		this.#client.stop()
	}

	async get(path: string): Promise<string | undefined> {
		return this.#client.get(path)
	}

	async children(path: string): Promise<string[] | undefined> {
		return this.#client.children(path)
	}

	set(path: string, value: WingValue): void {
		this.#client.set(path, value)
	}

	listen(paths: readonly string[]): void {
		if (paths.length === 0) {
			this.#source?.stop()
			this.#source?.removeAllListeners()
			this.#source = null
			return
		}
		if (!this.#source) {
			const source = this.#createSource(this.#client)
			source.on('value', (path, value, text) => this.emit('value', path, value, text))
			source.on('interrupted', () => this.emit('interrupted'))
			source.start()
			this.#source = source
		}
		this.#source.setWatchedPaths(paths)
	}

	takeUnconfirmed(): Array<[string, WingValue]> {
		return this.#client.takeUnconfirmed()
	}
}

export interface AdapterAddress {
	address: string
	oscPort: number
	nativePort: number
}

export function nativeAdapter({ address, oscPort, nativePort }: AdapterAddress): OscAdapter {
	return new OscAdapter(
		{ host: address, port: oscPort },
		() => new NativeEventSource({ host: address, port: nativePort }),
	)
}

/** Exclusive with the Behringer Wing module, which holds the same single Subscription. */
export function subscriptionAdapter({ address, oscPort }: Pick<AdapterAddress, 'address' | 'oscPort'>): OscAdapter {
	return new OscAdapter({ host: address, port: oscPort }, (client) => new OscSubscriptionSource(client))
}
