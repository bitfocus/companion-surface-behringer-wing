import type { OptionsObject, SurfaceContext } from '@companion-surface/base'
import { defaultConnectionOptions } from '../config.js'
import type { WingConsole } from '../console.js'
import { createGrid, type SurfaceGrid } from '../grid.js'
import type { Navigator } from '../navigator/navigator.js'
import { WingRemoteService } from '../remote.js'
import { WingSurface } from '../surface.js'
import { WingLink } from '../wing/link.js'
import { fakeInitialValues } from './fake-wing.js'
import { SimulatedAdapter, during, elapse } from './simulated-adapter.js'
import { SimulatedWing } from './simulated-wing.js'

const opened: CompanionHost[] = []

export async function closeHosts(): Promise<void> {
	for (const host of opened.splice(0)) await during(host.remote.destroy())
}

/**
 * Companion 5.1's side of the surface, as its bundled code does it: a page change redraws the whole page (1 ms
 * later), a release goes to the page of its press, closing the surface releases nothing, and a locked surface
 * ignores input and page changes and gets no draws.
 */
export class CompanionHost {
	page: number
	locked = false
	canChangePage = true
	surface: WingSurface | undefined
	console_!: WingConsole
	navigator!: Navigator
	grid!: SurfaceGrid
	/** As "down b3@21", with the page the press ran on */
	readonly keys: string[] = []
	readonly remote: WingRemoteService
	raw: OptionsObject

	constructor(
		readonly wing: SimulatedWing,
		raw: OptionsObject,
		page: number,
	) {
		opened.push(this)
		this.raw = { ...defaultConnectionOptions(), address: '127.0.0.1', ...raw }
		this.page = page
		this.remote = new WingRemoteService({ linkTo: () => new WingLink(new SimulatedAdapter(wing)) })
		this.remote.on('surfacesConnected', ([{ pluginInfo, surfaceId }]) => {
			void this.#open(pluginInfo.console, pluginInfo.navigator, surfaceId)
		})
	}

	async start(): Promise<void> {
		await this.remote.startConnections([{ connectionId: 'c', config: this.raw }])
	}

	/** As Companion's Save: a stop, then a start, without waiting between them */
	async save(patch: OptionsObject): Promise<void> {
		this.raw = { ...this.raw, ...patch }
		const stopped = this.remote.stopConnections(['c'])
		await during(this.remote.startConnections([{ connectionId: 'c', config: this.raw }]))
		await during(stopped)
	}

	goTo(page: number): void {
		this.page = page
		this.drawPage()
	}

	async lock(locked: boolean): Promise<void> {
		this.locked = locked
		await this.surface?.blank()
		this.drawPage()
	}

	drawPage(): void {
		const page = this.page
		setTimeout(() => {
			if (page !== this.page || this.locked) return
			for (const id of Object.keys(this.grid.layout.controls)) this.drawOne(id)
		}, 1)
	}

	drawOne(controlId: string): void {
		const text = `P${this.page} ${controlId}`
		const props = { controlId, pageNumber: this.page, pressed: false, text, color: '#ff0000' }
		void this.surface?.draw(new AbortController().signal, props)
	}

	async #open(console_: WingConsole, navigator: Navigator, id: string): Promise<void> {
		const config = console_.config
		this.console_ = console_
		this.navigator = navigator
		this.grid = createGrid(config.model, { grid: config.compactGrid, pageButtons: config.compactPageButtons })
		const pressedOn = new Map<string, number>()
		const isLocked = () => this.locked
		const context = {
			get isLocked() {
				return isLocked()
			},
			capabilities: { supportsNonSquareButtons: undefined, supportsLeds: undefined },
			disconnect: () => {
				const surface = this.surface
				this.surface = undefined
				void surface?.close()
			},
			keyDownById: (control: string) => {
				if (this.locked) return
				pressedOn.set(control, this.page)
				this.keys.push(`down ${control}@${this.page}`)
			},
			keyUpById: (control: string) => {
				if (!this.locked) this.keys.push(`up ${control}@${pressedOn.get(control)}`)
			},
			keyDownUpById: () => {},
			rotateLeftById: () => {},
			rotateRightById: () => {},
			rotateById: (control: string, delta: number) => {
				if (!this.locked) this.keys.push(`turn ${control} ${delta}@${this.page}`)
			},
			changePage: (forward: boolean) => {
				if (this.locked || !this.canChangePage) return
				this.goTo(this.page + (forward ? 1 : -1))
			},
			sendVariableValue: () => {},
		} satisfies SurfaceContext
		this.surface = new WingSurface(id, 'WING', console_, navigator, this.grid, context)
		await this.surface.init()
		await this.surface.updateConfig({ writeColors: true })
		await this.surface.blank()
		this.drawPage()
	}
}

export const shownName = (wing: SimulatedWing, path: string): string => wing.shownName(`/$ctl/user/${path}/bu`)
export const warnedPageLock = (wing: SimulatedWing): boolean =>
	wing.received.some((m) => m.args[0]?.value === 'PAGE LOCK?')

export async function tap(wing: SimulatedWing, path: string, ms = 100): Promise<void> {
	wing.press(`/$ctl/user/${path}/bu`)
	await elapse(ms)
	wing.release(`/$ctl/user/${path}/bu`)
}

export function compactHost(raw: OptionsObject = {}, page = 21): CompanionHost {
	const wing = new SimulatedWing('wing-compact', { ...fakeInitialValues('wing-compact'), '/$ctl/cfg/cscmode': 'USER' })
	const pages = { compactUserFirstPage: 21, compactUserLastPage: 25, compactWingPage: false }
	return new CompanionHost(wing, { model: 'compact', compactPageButtons: 'bottom', ...pages, ...raw }, page)
}

export function fullHost(raw: OptionsObject, sel: string, page = 21): CompanionHost {
	const wing = new SimulatedWing('ngc-full', { ...fakeInitialValues('ngc-full'), '/$ctl/user/sel': sel })
	return new CompanionHost(wing, { model: 'full', ...raw }, page)
}
