// Copied from https://github.com/colinbdclark/osc.js/pull/105

declare module 'osc' {
	export class EventEmitter<T> {
		addListener<E extends keyof T>(event: E, listener: T[E]): this

		on<E extends keyof T>(event: E, listener: T[E]): this

		once<E extends keyof T>(event: E, listener: T[E]): this

		removeListener<E extends keyof T>(event: E, listener: T[E]): this

		removeAllListeners(event?: keyof T): this

		setMaxListeners(n: number): this

		getMaxListeners(): number

		listeners<E extends keyof T>(event: E): T[E][]

		emit(event: string | symbol, ...args: any[]): boolean
		listenerCount(type: keyof T): number

		prependListener<E extends keyof T>(event: E, listener: T[E]): this

		prependOnceListener<E extends keyof T>(event: E, listener: T[E]): this

		eventNames(): Array<keyof T>
	}

	export const defaults: {
		metadata: boolean
		unpackSingleArgs: boolean
	}
	export type Argument = number | string | Uint8Array
	export type MetaArgument =
		| { type: 'i' | 'f'; value: number }
		| { type: 's'; value: string }
		| { type: 'b'; value: Uint8Array }

	export abstract class SLIPPort {}

	export interface OscMessage {
		address: string
		args: Argument | Array<Argument> | MetaArgument | Array<MetaArgument>
	}

	// eslint-disable-next-line @typescript-eslint/no-empty-object-type
	export interface OscBundle {}

	export interface SenderInfo {
		address: string
		port: number
		size: number
		family: 'IPv4' | 'IPv6'
	}

	export interface PortEvents {
		ready: () => void
		message: (message: OscMessage, timeTag: number | undefined, info: SenderInfo) => void
		bundle: (bundle: OscBundle, timeTag: number, info: SenderInfo) => void
		osc: (packet: OscBundle | OscMessage, info: SenderInfo) => void
		raw: (data: Uint8Array, info: SenderInfo) => void
		error: (err: Error) => void
	}

	export interface UdpOptions {
		localPort?: number // 57121
		localAddress?: string // '127.0.0.1'
		remotePort?: number
		remoteAddress?: string
		broadcast?: boolean // false
		/** In hops */
		multicastTTL?: number
		multicastMembership?: string[]

		socket?: any

		/** Wrap each argument as `{ type, value }` */
		metadata?: boolean
		unpackSingleArgs?: boolean
	}

	export interface OscSender {
		send(msg: OscMessage, address?: string, port?: number): void
	}

	export abstract class Port extends EventEmitter<PortEvents> implements OscSender {
		send(msg: OscMessage, address?: string, port?: number): void
	}

	export class SerialPort extends SLIPPort {
		open(): void

		close(): void

		listen(): void
	}

	export function readPacket(data: Uint8Array, options?: { metadata?: boolean }): OscMessage | OscBundle
	export function writePacket(packet: OscMessage | OscBundle, options?: { metadata?: boolean }): Uint8Array

	export class UDPPort extends Port {
		static setupMulticast(that: UDPPort): void

		options: UdpOptions

		constructor(options: UdpOptions)

		open(): void

		close(): void

		listen(): void
	}
}
