import { describe, expect, it } from 'vitest'
import { findChild, resolvePath, splitPath } from '../resolver.js'
import { ROOT_ID, type NodeDefinition } from '../tokens.js'

function def(parentId: number, id: number, name: string, index = 0): NodeDefinition {
	return { parentId, id, index, name, longName: '', type: 'node', unit: 0, readOnly: false }
}

// Ids of /$ctl, /$ctl/user, /$ctl/user/U1, /$ctl/user/U1/1, /$ctl/user/U1/1/bu from libwing propmap.jsonl
const tree = new Map<number, NodeDefinition[]>([
	[ROOT_ID, [def(0, 0x70b10139, 'ch'), def(0, 0xcbb95143, '$ctl')]],
	[0xcbb95143, [def(0xcbb95143, 0xeb7f7670, 'user')]],
	[0xeb7f7670, [def(0xeb7f7670, 0x69ed8cb2, 'U1'), def(0xeb7f7670, 0xa141271d, '', 1)]],
	[0x69ed8cb2, [def(0x69ed8cb2, 0x7d571f48, '', 1)]],
	[0x7d571f48, [def(0x7d571f48, 0x70f71b21, 'bu')]],
	[0x70f71b21, [def(0x70f71b21, 0x11, 'mode'), def(0x70f71b21, 0x22, 'val')]],
])
const lookup = async (id: number): Promise<NodeDefinition[]> => Promise.resolve(tree.get(id) ?? [])

describe('splitPath', () => {
	it('ignores empty segments', () => {
		expect(splitPath('/$ctl//user/U1/')).toEqual(['$ctl', 'user', 'U1'])
	})
})

describe('findChild', () => {
	it('matches by name, then unnamed children by index', () => {
		const children = tree.get(0xeb7f7670) ?? []
		expect(findChild(children, 'U1')?.id).toBe(0x69ed8cb2)
		expect(findChild(children, '1')?.id).toBe(0xa141271d)
		expect(findChild(children, '2')).toBeUndefined()
	})
})

describe('resolvePath', () => {
	it('walks the tree to the node id', async () => {
		expect(await resolvePath('/$ctl/user/U1/1/bu/val', lookup)).toEqual({ ok: true, id: 0x22 })
	})

	it('reports the node that lacks the next segment', async () => {
		expect(await resolvePath('/$ctl/user/U1/1/bd/val', lookup)).toEqual({
			ok: false,
			parentId: 0x7d571f48,
			segment: 'bd',
			depth: 4,
		})
	})

	it('fails for an empty path', async () => {
		expect((await resolvePath('/', lookup)).ok).toBe(false)
	})

	it('passes lookup errors through', async () => {
		await expect(resolvePath('/a', async () => Promise.reject(new Error('timeout')))).rejects.toThrow('timeout')
	})
})
