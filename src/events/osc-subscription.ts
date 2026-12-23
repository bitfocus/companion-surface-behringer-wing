import EventEmitter from 'node:events'
import type osc from 'osc'
import { createModuleLogger } from '@companion-surface/base'
import type { ControlEventSource, ControlEventSourceEvents } from './source.js'
import { numericValue, type WingOscClient } from '../wing/osc-client.js'

/** The Subscription lapses after 10 s without renewal (WRP p.14, p.28). */
export const SUBSCRIPTION_RENEW_INTERVAL = 8000

/**
 * Gets console changes by holding the WING's single OSC Subscription (`/*S`).
 *
 * The console has ONE Subscription and gives it to the last client that asks, without telling the previous
 * holder (WRP p.28; probe §5). The Wing Companion module renews its own every 9 s, so running both makes each
 * lose events. This source is therefore an exclusive mode: the user must disable the Wing module's connection
 * to the same console.
 */
export class OscSubscriptionSource extends EventEmitter<ControlEventSourceEvents> implements ControlEventSource {
	readonly kind = 'osc-subscription' as const
	readonly #logger = createModuleLogger('OscSubscription')
	readonly #client: WingOscClient
	#timer: NodeJS.Timeout | undefined
	#started = false

	constructor(client: WingOscClient) {
		super()
		this.#client = client
	}

	start(): void {
		if (this.#started) return
		this.#started = true
		this.#client.on('message', this.#onMessage)
		this.#client.on('connected', this.#subscribe)
		this.#client.on('interrupted', this.#subscribe)
		if (this.#client.isConnected) this.#subscribe()
		this.#timer = setInterval(this.#subscribe, SUBSCRIPTION_RENEW_INTERVAL)
	}

	stop(): void {
		if (!this.#started) return
		this.#started = false
		clearInterval(this.#timer)
		this.#timer = undefined
		this.#client.off('message', this.#onMessage)
		this.#client.off('connected', this.#subscribe)
		this.#client.off('interrupted', this.#subscribe)
		// There is no unsubscribe: the Subscription lapses 10 s after the last renewal
	}

	setWatchedPaths(_paths: readonly string[]): void {
		// The Subscription delivers every change; the caller filters
	}

	readonly #subscribe = (): void => {
		// Also guards a `connected` emit already under way when stop() was called
		if (!this.#started || !this.#client.isConnected) return
		this.#logger.debug('Renewing /*S')
		this.#client.sendRaw('/*S')
	}

	readonly #onMessage = (address: string, args: osc.MetaArgument[]): void => {
		if (!address.startsWith('/$ctl/')) return
		// Text values (such as `/$ctl/cfg/cscmode`) arrive as NaN: they only signal a change
		const text = args[0]?.type === 's' ? String(args[0].value) : undefined
		this.emit('value', address, numericValue(args), text)
	}
}
