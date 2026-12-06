import {
	createModuleLogger,
	type CardGenerator,
	type ModuleLogger,
	type SurfaceContext,
	type SurfaceDrawProps,
	type SurfaceInstance,
} from '@companion-surface/base'
import type { PartDisplay, WingConsole } from './console.js'
import type { View } from './wing/banks.js'
import type { ControlInput } from './events/decoder.js'
import type { PageButton, SurfaceGrid } from './grid.js'
import { PageFollower, type PageRange } from './page-follower.js'
import { DEFAULT_SURFACE_CONFIG, pageRangeOf, parseSurfaceConfig, type SurfaceConfig } from './config.js'

/**
 * Page buttons are white: with wrapping (or no limit) there is always a page to go to. The palette as known has no
 * white, so this lights the column in the nearest entry (Gray blue) until console check C5 confirms the colours.
 */
const PAGE_BUTTON_COLOR = '#ffffff'

/**
 * The WING label of a page button: `< PAGE` and `PAGE 2/5 >`, or `PAGE 2 >` without a limit. The number counts
 * the mode's pages from 1. ASCII until console check C13 shows whether arrows work.
 */
export function pageButtonLabel(forward: boolean, page: number, range: PageRange): string {
	if (!forward) return '< PAGE'
	const n = page - range.first + 1
	if (range.last === null) return `PAGE ${n} >`
	return `PAGE ${n}/${Math.max(range.first, range.last) - range.first + 1} >`
}

/**
 * One WING as a Companion surface. The grid shows whatever the console shows (a user layer, or the Compact's
 * 16 buttons in one mode), and the surface follows the console onto that view's Companion pages (see PageFollower).
 */
export class WingSurface implements SurfaceInstance {
	readonly surfaceId: string
	readonly productName: string
	readonly #logger: ModuleLogger
	readonly #console: WingConsole
	readonly #grid: SurfaceGrid
	readonly #context: SurfaceContext
	readonly #pages: PageFollower
	/** The last draw of each control on each page, so a view's labels can be written as soon as it is shown */
	readonly #drawn = new Map<number | undefined, Map<string, PartDisplay>>()
	/** Held buttons, by console control, so a release goes to the button that was pressed even if the layer changed */
	readonly #held = new Map<string, string>()
	#config: SurfaceConfig = DEFAULT_SURFACE_CONFIG
	#detach: (() => void) | undefined

	constructor(surfaceId: string, productName: string, wing: WingConsole, grid: SurfaceGrid, context: SurfaceContext) {
		this.surfaceId = surfaceId
		this.productName = productName
		this.#console = wing
		this.#grid = grid
		this.#context = context
		this.#logger = createModuleLogger(`Surface/${surfaceId}`)
		this.#pages = new PageFollower({
			rangeOf: (view) => pageRangeOf(wing.config, view),
			// WING and Rack take a control over only once its page is drawn, so draw every layer's page at start.
			// The Compact takes everything over at connect.
			scanPages: () =>
				wing.config.model === 'compact' ? [] : wing.views.map((_, view) => pageRangeOf(wing.config, view).first),
			changePage: (forward) => this.#context.changePage(forward),
			onStuck: () => {
				this.#logger.warn(
					'The surface could not change page. In Companion, open the surface settings and tick "Follows the layer selected on the WING".',
				)
				this.#writeKnown()
			},
			onScanned: () => this.#takeOverUnshown(),
		})
	}

	async init(): Promise<void> {
		const detachInput = this.#console.attach({ onInput: (input) => this.#onInput(input) })
		const onLost = () => this.#context.disconnect(new Error('The WING stopped responding'))
		const onView = (index: number | null) => this.#onViewChanged(index)
		const onConfig = () => {
			this.#pages.realign()
			this.#writePageButtons()
		}
		this.#console.on('lost', onLost)
		this.#console.on('viewChanged', onView)
		this.#console.on('configChanged', onConfig)
		this.#detach = () => {
			detachInput()
			this.#console.off('lost', onLost)
			this.#console.off('viewChanged', onView)
			this.#console.off('configChanged', onConfig)
		}
		// Stopped while Companion was opening the surface: its 'lost' came before the listener, so close now, or the
		// surface stays open in Companion and the restarted connection's surface (same id) is refused
		if (this.#console.stopped) {
			onLost()
			return
		}
		this.#onViewChanged(this.#console.activeView)
	}

	async close(): Promise<void> {
		this.#detach?.()
		this.#detach = undefined
		this.#pages.close()
	}

	async updateConfig(config: Record<string, unknown>): Promise<void> {
		this.#config = parseSurfaceConfig(config)
	}

	async ready(): Promise<void> {
		// Nothing to prepare: Companion draws every control next
	}

	async setBrightness(_percent: number): Promise<void> {
		// Not supported: the WING's brightness is a console-wide setting (`/$ctl/cfg/lights`)
	}

	async blank(): Promise<void> {
		this.#console.blank()
	}

	async draw(signal: AbortSignal, props: SurfaceDrawProps): Promise<void> {
		if (signal.aborted) return
		const display = { text: props.text, color: props.color }
		let page = this.#drawn.get(props.pageNumber)
		if (!page) this.#drawn.set(props.pageNumber, (page = new Map()))
		page.set(props.controlId, display)

		this.#pages.onDraw(props.pageNumber)
		if (this.#pages.isCurrent(props.pageNumber)) this.#write(props.controlId, display)
		this.#writePageButtons()
	}

	async showStatus(_signal: AbortSignal, _cards: CardGenerator, statusMessage: string): Promise<void> {
		this.#logger.debug(`Status: ${statusMessage}`)
	}

	#onViewChanged(index: number | null): void {
		this.#pages.onViewChanged(index)
		this.#writeKnown()
	}

	/**
	 * Write what is already known for the shown view's page; Companion redraws it too once the page changes (or, if
	 * the surface cannot change page, what is on the page it is stuck on).
	 */
	#writeKnown(): void {
		if (this.#pages.targetPage === undefined) return
		const known = this.#drawn.get(this.#pages.pageToShow)
		for (const [controlId, display] of known ?? []) this.#write(controlId, display)
		this.#writePageButtons()
	}

	/**
	 * Write the page buttons' labels for the shown view and its page. They are the plugin's own, so they are
	 * written whatever the surface's name and colour settings say. A view without the bank (Main/Matrix with
	 * the bottom buttons) has none.
	 */
	#writePageButtons(): void {
		const index = this.#console.activeView
		const page = this.#pages.targetPage
		const view = index === null ? undefined : this.#console.views[index]
		if (index === null || !view || page === undefined) return
		const range = pageRangeOf(this.#console.config, index)
		for (const button of this.#grid.pageButtons) {
			const bank = view.banks[button.bankIndex]
			if (!bank) continue
			const display = { text: pageButtonLabel(button.forward, page, range), color: PAGE_BUTTON_COLOR }
			this.#console.draw(bank, button.column, 'bu', display, { names: true, colors: true })
		}
	}

	#pageButtonAt(bankIndex: number, column: number): PageButton | undefined {
		return this.#grid.pageButtons.find((b) => b.bankIndex === bankIndex && b.column === column)
	}

	/**
	 * After the start scan: take over the used controls of the views that are not shown, from their pages' draws,
	 * without writing labels or colours. Switching to them then needs no takeover.
	 */
	#takeOverUnshown(): void {
		this.#console.views.forEach((view, index) => {
			if (index === this.#console.activeView) return
			for (const [controlId, display] of this.#drawn.get(pageRangeOf(this.#console.config, index).first) ?? []) {
				this.#drawOn(view, controlId, display, { names: false, colors: false })
			}
		})
	}

	#write(controlId: string, display: PartDisplay): void {
		const index = this.#console.activeView
		const view = index === null ? undefined : this.#console.views[index]
		this.#drawOn(view, controlId, display, { names: this.#config.writeNames, colors: this.#config.writeColors })
	}

	#drawOn(
		view: View | undefined,
		controlId: string,
		display: PartDisplay,
		options: { names: boolean; colors: boolean },
	): void {
		const control = this.#grid.resolve(controlId)
		const bank = control && view?.banks[control.bankIndex]
		if (!control || !bank || !bank.parts.includes(control.part)) return
		this.#console.draw(bank, control.column, control.part, display, options)
	}

	#onInput(input: ControlInput): void {
		const key = `${input.ref.bankId}/${input.ref.column}/${input.ref.part}`
		if (input.type === 'up') {
			const held = this.#held.get(key)
			this.#held.delete(key)
			if (held) this.#context.keyUpById(held)
			return
		}

		const index = this.#console.activeView
		const view = index === null ? undefined : this.#console.views[index]
		const bankIndex = view?.banks.findIndex((b) => b.id === input.ref.bankId) ?? -1
		if (bankIndex < 0) {
			this.#logger.debug(`Ignoring ${input.type} on ${input.ref.bankId}: not the layer the WING shows`)
			return
		}
		const pageButton = input.ref.part === 'bu' ? this.#pageButtonAt(bankIndex, input.ref.column) : undefined
		if (pageButton) {
			// The plugin's own: a page step, not a Companion press
			if (input.type === 'down') {
				this.#pages.step(pageButton.forward)
				this.#writePageButtons()
			}
			return
		}
		const id = this.#grid.idFor({ bankIndex, column: input.ref.column, part: input.ref.part })
		if (!id) return
		switch (input.type) {
			case 'down':
				this.#held.set(key, id)
				this.#context.keyDownById(id)
				break
			case 'rotate':
				this.#context.rotateById(id, input.delta)
				break
		}
	}
}
