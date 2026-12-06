import { parseValPath, type Bank, type ControlPart } from '../../src/wing/banks.ts'

export function isControlPath(
	path: string,
	banks: ReadonlyArray<Pick<Bank, 'id' | 'parts'>>,
	parts: readonly ControlPart[],
): boolean {
	const ref = parseValPath(`${path}/val`)
	if (!ref || !parts.includes(ref.part)) return false
	return banks.some((b) => b.id === ref.bankId && b.parts.includes(ref.part))
}
