import { isAbsolute } from 'node:path'
import { BUILTIN_SKILL_ROOT_KINDS, SKILL_ROOT_KINDS, type BuiltinSkillRootKind, type SkillCatalog, type SkillCreationChoices, type SkillCreationConfig, type SkillRootKind } from './contracts.ts'

export function isAbsoluteSkillRootPath(value: string): boolean {
  if (value === '' || value.length > 2_000 || value.includes('\0')) return false
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return true
  if (isAbsolute(value)) return true
  return /^[A-Za-z]:[\\/]/u.test(value) || /^\\\\[^\\]+\\[^\\]+/u.test(value)
}

export function validateCreationConfig(value: SkillCreationConfig | undefined): SkillCreationConfig | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || !Array.isArray(value.create)
    || value.create.length === 0 || value.create.length > SKILL_ROOT_KINDS.length
    || value.create.some(root => !SKILL_ROOT_KINDS.includes(root))
    || new Set(value.create).size !== value.create.length || !value.create.includes(value.default)) {
    throw new Error(`skillRoots requires 1..${SKILL_ROOT_KINDS.length} unique known create roots and a default included in create`)
  }
  let customRoot: string | undefined
  if (value.customRoot !== undefined) {
    if (typeof value.customRoot !== 'string') throw new Error('skillRoots.customRoot must be an absolute path string')
    const trimmed = value.customRoot.trim()
    if (trimmed !== '') {
      if (!isAbsoluteSkillRootPath(trimmed)) throw new Error('skillRoots.customRoot must be an absolute path or start with ~/')
      customRoot = trimmed
    }
  }
  if ((value.create.includes('custom') || value.default === 'custom') && customRoot === undefined) {
    throw new Error('skillRoots requires customRoot when custom is selected')
  }
  let customLinks: BuiltinSkillRootKind[] | undefined
  if (value.customLinks !== undefined) {
    if (!Array.isArray(value.customLinks)
      || value.customLinks.length > BUILTIN_SKILL_ROOT_KINDS.length
      || value.customLinks.some(root => !BUILTIN_SKILL_ROOT_KINDS.includes(root))
      || new Set(value.customLinks).size !== value.customLinks.length) {
      throw new Error('skillRoots.customLinks requires unique built-in skill roots')
    }
    if (value.customLinks.length > 0) {
      if (customRoot === undefined) throw new Error('skillRoots.customLinks requires customRoot')
      customLinks = [...value.customLinks]
    }
  }
  return {
    ...(customRoot === undefined ? {} : { customRoot }),
    ...(customLinks === undefined ? {} : { customLinks }),
    create: [...value.create],
    default: value.default,
  }
}

export function creationChoices(config: SkillCreationConfig, catalog: SkillCatalog): SkillCreationChoices {
  const available = (root: SkillRootKind) => catalog.roots.some(entry => entry.kind === root)
  const roots = config.create.filter(available)
  const fallback: SkillRootKind = config.default === 'project-agents' ? 'user-agents' : 'user-dsh'
  const selected = available(config.default) ? config.default : fallback
  if (!roots.includes(selected)) roots.push(selected)
  return { roots, default: selected }
}
