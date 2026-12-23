import { LAST_COMPANION_PAGE, type ConnectionConfig } from '../config.js'
import { MENU_PAGE, type PageHold, type PageRange } from './pages.js'
import { compactSetMenu, layerSetMenu, type SetMenu } from './set-menu.js'

/**
 * One page per WING or Rack layer, a range for the Compact's User mode. undefined: a layer past the end of the
 * current set (`set`, an index into `config.sets`), which has no page in it.
 */
export function pageRangeOf(config: ConnectionConfig, view: number, set = 0): PageRange | undefined {
	if (config.model === 'compact') {
		const current = config.sets[set] ?? config.sets[0]
		const hold: PageHold = config.compactHold === 'jump' ? { jump: config.compactHoldPages } : config.compactHold
		return {
			...(current ?? config.compactUserPages),
			wrap: config.compactWrap,
			hold,
			...(hasWingPage(config) ? { wingPage: true } : {}),
			...(hasSetMenu(config) ? { home: MENU_PAGE } : {}),
			...(current ? { set: setNames(config)[config.sets.indexOf(current)] } : {}),
		}
	}
	const current = config.sets[set] ?? config.sets[0]
	if (view === homeViewOf(config)) {
		return hasSetMenu(config)
			? { first: current.first, last: current.first, home: MENU_PAGE, homeOnly: true }
			: undefined
	}
	if (!current) {
		const page = config.startPage + view
		return page <= LAST_COMPANION_PAGE ? { first: page, last: page } : undefined
	}
	const page = current.first + view
	return page <= current.last ? { first: page, last: page } : undefined
}

export function homeViewOf(config: ConnectionConfig): number | undefined {
	return config.homeLayer === null ? undefined : config.views.length
}

export function setNames(config: ConnectionConfig): string[] {
	return config.sets.map((set, index) => set.name ?? `SET ${index + 1}`)
}

export function hasSetMenu(config: ConnectionConfig): boolean {
	if (config.sets.length === 0) return false
	return config.model === 'compact' || config.homeLayer !== null
}

export function setMenuOf(config: ConnectionConfig): SetMenu {
	return config.model === 'compact' ? compactSetMenu(config.compactPageButtons) : layerSetMenu()
}

export function setOf(config: ConnectionConfig, page: number): number | undefined {
	const index = config.sets.findIndex((set) => page >= set.first && page <= set.last)
	return index < 0 ? undefined : index
}

/** Without page buttons the WING page could be neither reached nor left, so the setting then does nothing. */
export function hasWingPage(config: ConnectionConfig): boolean {
	return config.model === 'compact' && config.compactWingPage && config.compactPageButtons !== 'none'
}
