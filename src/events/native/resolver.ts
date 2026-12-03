/**
 * Resolves an OSC-style path such as `/$ctl/user/U1/1/bu/val` to its native node id by walking the tree from the
 * root, one "children definitions" request per level. This is how libwing `tools/wingschema.rs` discovers the tree.
 * No sockets here: the caller supplies the lookup.
 */
import { ROOT_ID, type NodeDefinition } from './tokens.js'

/** Returns the definitions of the children of `parentId` (`ROOT_ID` for the root). */
export type ChildLookup = (parentId: number) => Promise<readonly NodeDefinition[]>

export type ResolveResult =
	| { ok: true; id: number }
	/** `parentId` is the node whose children lacked `segment`. Its cached children are stale or the child is absent. */
	| { ok: false; parentId: number; segment: string; depth: number }

/** Splits a path into segments. Empty segments (leading, trailing or double `/`) are ignored. */
export function splitPath(path: string): string[] {
	return path.split('/').filter((s) => s !== '')
}

/**
 * Finds the child a path segment names. A child matches by name; a child without a name matches by its index,
 * as `/$ctl/user/1` does (libwing `tools/wingschema.rs` builds full names the same way).
 */
export function findChild(children: readonly NodeDefinition[], segment: string): NodeDefinition | undefined {
	return children.find((c) => c.name === segment) ?? children.find((c) => c.name === '' && String(c.index) === segment)
}

/** Walks `path` from the root. Rejects only if `lookup` rejects. */
export async function resolvePath(path: string, lookup: ChildLookup): Promise<ResolveResult> {
	const segments = splitPath(path)
	let parentId = ROOT_ID
	for (let depth = 0; depth < segments.length; depth++) {
		const segment = segments[depth]
		const children = await lookup(parentId)
		const child = findChild(children, segment)
		if (!child) return { ok: false, parentId, segment, depth }
		parentId = child.id
	}
	if (segments.length === 0) return { ok: false, parentId: ROOT_ID, segment: '', depth: 0 }
	return { ok: true, id: parentId }
}
