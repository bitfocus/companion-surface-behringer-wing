import type EventEmitter from 'node:events'

export interface ControlEventSourceEvents {
	/**
	 * `path` is the full OSC-style path, for example `/$ctl/user/U1/1/bu/val`.
	 * Text values become NaN (or may be dropped by a source): NaN only signals that the
	 * parameter changed. A source that has the text passes it as `text`.
	 */
	value: [path: string, value: number, text?: string]
	/** Reports, a release too, may have been missed: at each drop, and again once the paths are heard again */
	interrupted: []
}

/**
 * The WING reports a custom control press only as a change of `…/bu|bd|enc/val` while that control is in a MIDI
 * mode (see docs/research-custom-control-surface.md §2.3). How those changes reach us is pluggable:
 * - `osc-subscription`: the surface holds the single OSC Subscription (`/*S`). Exclusive with the Wing module.
 * - `native`: a native TCP connection on port 2222, which gets console changes without a subscription.
 */
export interface ControlEventSource extends EventEmitter<ControlEventSourceEvents> {
	readonly kind: ControlEventSourceKind

	/** Safe to call once; reconnects are the source's own job. */
	start(): void

	/**
	 * The console answers again after it was lost. For a source with a connection of its own, which may be gone
	 * without a sign.
	 */
	recover?(): void

	/** Releases every socket and timer. The source is not reused afterwards. */
	stop(): void

	/**
	 * The paths the surface cares about. Called again whenever the set changes.
	 * A source may emit other paths too; the caller filters. The native source uses this list to resolve node ids.
	 */
	setWatchedPaths(paths: readonly string[]): void
}

export type ControlEventSourceKind = 'osc-subscription' | 'native'
