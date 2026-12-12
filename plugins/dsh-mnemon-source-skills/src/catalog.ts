import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { SKILL_ROOT_RANK, type SkillCatalog, type SkillDocument, type SkillProblem, type SkillRoot, type SkillRootKind, type SkillSummary } from './contracts.ts'
import { parseSkill, splitFrontmatter } from './frontmatter.ts'
import { readSkillResourceFiles } from './bundle-files.ts'

export interface SkillRootOptions {
  dshHome?: string
  agentsHome?: string
  customRoot?: string
  workspace?: string
  allowLinkedUpdates?: boolean
}

const MAX_FILE_BYTES = 1024 * 1024
const MAX_RESOURCES = 40
const MAX_PARSED_SKILL_CACHE = 2_048

interface CachedParsedSkill {
  identity: string
  parsed: ReturnType<typeof parseSkill>
  hash: string
  bytes: number
  modifiedAt: string
}

const parsedSkillCache = new Map<string, CachedParsedSkill>()

function expandHome(path: string): string {
  return path === '~' ? homedir() : path.startsWith('~/') || path.startsWith('~\\') ? join(homedir(), path.slice(2)) : path
}

function configuredHome(explicit: string | undefined, variable: string, fallback: string): string {
  const value = explicit?.trim() || process.env[variable]?.trim() || fallback
  return resolve(expandHome(value))
}

export function projectRoot(workspace: string): string {
  let current = resolve(workspace)
  while (true) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return resolve(workspace)
    current = parent
  }
}

export function skillRoots(options: SkillRootOptions): { projectRoot?: string; roots: Array<{ kind: SkillRootKind; path: string }> } {
  const dshHome = configuredHome(options.dshHome, 'DSH_HOME', join(homedir(), '.dsh'))
  const agentsHome = configuredHome(options.agentsHome, 'DSH_AGENTS_HOME', join(homedir(), '.agents'))
  const workspace = options.workspace === undefined || options.workspace.trim() === '' ? undefined : options.workspace
  const project = workspace === undefined ? undefined : projectRoot(workspace)
  const custom = options.customRoot === undefined || options.customRoot.trim() === '' ? undefined : resolve(expandHome(options.customRoot.trim()))
  const roots: Array<{ kind: SkillRootKind; path: string }> = [
    ...(project === undefined ? [] : [
      { kind: 'project-dsh' as const, path: join(project, '.dsh', 'skills') },
      { kind: 'project-agents' as const, path: join(project, '.agents', 'skills') },
    ]),
    ...(custom === undefined ? [] : [{ kind: 'custom' as const, path: custom }]),
    { kind: 'user-dsh', path: join(dshHome, 'skills') },
    { kind: 'user-agents', path: join(agentsHome, 'skills') },
  ]
  return { ...(project === undefined ? {} : { projectRoot: project }), roots }
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

export function linkedSkill(rootPath: string, path: string): boolean {
  return [rootPath, dirname(path), path].some(candidate => lstatSync(candidate).isSymbolicLink())
}

export function requireWritableRoot(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error('Linked skill roots are read-only; select a local skill root.')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export function requireWritableSkill(skill: Pick<SkillSummary, 'root' | 'rootPath' | 'path'>, allowLinkedUpdates = false): string {
  if (skill.root === 'custom') requireWritableRoot(skill.rootPath)
  if (!linkedSkill(skill.rootPath, skill.path)) return skill.path
  if (!allowLinkedUpdates) throw new Error('Linked skills are read-only; edit the original skill in its source repository or use a local copy.')
  return realpathSync(skill.path)
}

function entryKind(root: string, entry: Dirent): 'directory' | 'file' | undefined {
  if (entry.isDirectory()) return 'directory'
  if (entry.isFile()) return 'file'
  if (!entry.isSymbolicLink()) return undefined
  try {
    const info = statSync(join(root, entry.name))
    return info.isDirectory() ? 'directory' : info.isFile() ? 'file' : undefined
  } catch { return undefined }
}

function resources(directory: string): string[] {
  const found: string[] = []
  const visit = (path: string, prefix: string, depth: number) => {
    let entries: Dirent[]
    try { entries = readdirSync(path, { withFileTypes: true }) } catch { return }
    if (entries.length > 1) entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (found.length >= MAX_RESOURCES || entry.name.startsWith('.')) continue
      if (entry.isDirectory()) {
        if (depth < 2) visit(join(path, entry.name), prefix === '' ? entry.name : join(prefix, entry.name), depth + 1)
      } else if (depth > 0 || entry.name !== 'SKILL.md') {
        found.push(prefix === '' ? entry.name : join(prefix, entry.name))
      }
    }
  }
  visit(directory, '', 0)
  return found
}

function canonicalSkillPath(path: string): string {
  let real: string
  try { real = realpathSync(path) } catch { real = resolve(path) }
  return process.platform === 'win32' ? real.toLowerCase() : real
}

export function requireNoDiscoveryLinks(catalog: SkillCatalog, skill: SkillSummary): void {
  if (skill.root !== 'custom' || skill.layout !== 'bundle') return
  const directory = canonicalSkillPath(dirname(skill.path))
  for (const root of catalog.roots) {
    if (!root.exists || root.kind === 'custom') continue
    const link = join(root.path, skill.name)
    if (existsSync(link) && lstatSync(link).isSymbolicLink() && canonicalSkillPath(link) === directory) {
      throw new Error(`Remove the discovery link at ${link} before moving this custom skill.`)
    }
  }
}

export function readCatalog(options: SkillRootOptions): SkillCatalog {
  const { projectRoot: project, roots } = skillRoots(options)
  const listedRoots: SkillRoot[] = []
  const skills: SkillSummary[] = []
  const problems: SkillProblem[] = []
  for (const root of roots) {
    const exists = existsSync(root.path)
    const listed: SkillRoot = { kind: root.kind, path: root.path, exists }
    listedRoots.push(listed)
    if (!exists) continue
    let entries: Dirent[]
    let rootLinked = false
    try {
      entries = readdirSync(root.path, { withFileTypes: true })
      rootLinked = lstatSync(root.path).isSymbolicLink()
      if (rootLinked) listed.readOnly = true
    } catch (error) {
      problems.push({ root: root.kind, path: root.path, reason: error instanceof Error ? error.message : String(error) })
      continue
    }
    const seen = new Set<string>()
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (root.kind === 'user-dsh' && entry.name === '.system') continue
      const kind = entryKind(root.path, entry)
      const layout = kind === 'directory' ? 'bundle' as const : kind === 'file' && entry.name.endsWith('.md') ? 'flat' as const : undefined
      if (layout === undefined) continue
      const path = layout === 'bundle' ? join(root.path, entry.name, 'SKILL.md') : join(root.path, entry.name)
      let loaded: CachedParsedSkill
      let readOnly: boolean
      try {
        const linfo = lstatSync(path, { bigint: true })
        const pathIsLink = linfo.isSymbolicLink()
        const info = pathIsLink ? statSync(path, { bigint: true }) : linfo
        if (!info.isFile()) continue
        if (info.size > BigInt(MAX_FILE_BYTES)) { problems.push({ root: root.kind, path, reason: 'file is larger than 1 MiB' }); continue }
        readOnly = rootLinked || entry.isSymbolicLink() || pathIsLink
        const identity = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.mode}`
        const cached = parsedSkillCache.get(path)
        if (cached?.identity === identity) {
          parsedSkillCache.delete(path)
          parsedSkillCache.set(path, cached)
          loaded = cached
        } else {
          parsedSkillCache.delete(path)
          const raw = readFileSync(path)
          const parsed = parseSkill(raw.toString('utf8'))
          loaded = {
            identity,
            parsed,
            hash: 'problem' in parsed ? '' : sha256(raw),
            bytes: raw.byteLength,
            modifiedAt: info.mtime.toISOString(),
          }
          try {
            const after = statSync(path, { bigint: true })
            const afterIdentity = `${after.dev}:${after.ino}:${after.size}:${after.mtimeNs}:${after.ctimeNs}:${after.mode}`
            if (afterIdentity === identity) {
              if (parsedSkillCache.size >= MAX_PARSED_SKILL_CACHE) {
                const oldest = parsedSkillCache.keys().next().value
                if (oldest !== undefined) parsedSkillCache.delete(oldest)
              }
              parsedSkillCache.set(path, loaded)
            }
          } catch { }
        }
      } catch { continue }
      const { parsed } = loaded
      if ('problem' in parsed) { problems.push({ root: root.kind, path, reason: parsed.problem }); continue }
      if (seen.has(parsed.skill.name)) { problems.push({ root: root.kind, path, reason: `another file in this root already names "${parsed.skill.name}"` }); continue }
      seen.add(parsed.skill.name)
      skills.push({
        key: `${root.kind}:${parsed.skill.name}`,
        name: parsed.skill.name,
        description: parsed.skill.description,
        ...(parsed.skill.whenToUse === undefined ? {} : { whenToUse: parsed.skill.whenToUse }),
        root: root.kind,
        rootPath: root.path,
        path,
        layout,
        ...(readOnly ? { linked: true, ...(options.allowLinkedUpdates === true && !(root.kind === 'custom' && listed.readOnly) ? {} : { readOnly: true }) } : {}),
        invocation: parsed.skill.invocation,
        ...(parsed.skill.evolutionDisabled === true ? { evolutionDisabled: true } : {}),
        ...(parsed.skill.scope === undefined ? {} : { scope: parsed.skill.scope }),
        ...(parsed.skill.outOfScope === undefined ? {} : { outOfScope: parsed.skill.outOfScope }),
        hash: loaded.hash,
        bytes: loaded.bytes,
        modifiedAt: loaded.modifiedAt,
        ...(layout === 'bundle' ? { resources: resources(dirname(path)) } : {}),
      })
    }
  }
  const customFiles = new Set(skills
    .filter(skill => skill.root === 'custom' && !skill.linked)
    .map(skill => canonicalSkillPath(skill.path)))
  const uniqueSkills = customFiles.size === 0 ? skills : skills.filter(skill =>
    !skill.linked || !customFiles.has(canonicalSkillPath(skill.path)),
  )
  const winners = new Map<string, SkillSummary>()
  for (const skill of uniqueSkills) {
    const current = winners.get(skill.name)
    if (current === undefined || SKILL_ROOT_RANK[skill.root] < SKILL_ROOT_RANK[current.root]) winners.set(skill.name, skill)
  }
  for (const skill of uniqueSkills) {
    const winner = winners.get(skill.name)!
    if (winner !== skill) skill.shadowedBy = winner.key
  }
  uniqueSkills.sort((a, b) => a.name.localeCompare(b.name) || SKILL_ROOT_RANK[a.root] - SKILL_ROOT_RANK[b.root])
  return { ...(project === undefined ? {} : { projectRoot: project }), roots: listedRoots, skills: uniqueSkills, problems }
}

export function catalogFingerprint(options: SkillRootOptions): string {
  const hash = createHash('sha256')
  hash.update(`linked-updates:${options.allowLinkedUpdates === true}\0`)
  for (const root of skillRoots(options).roots) {
    hash.update(`${root.kind}\0${root.path}\0`)
    let entries: Dirent[]
    let rootLinked = false
    try {
      entries = readdirSync(root.path, { withFileTypes: true })
      rootLinked = lstatSync(root.path).isSymbolicLink()
      hash.update(`${rootLinked}\0`)
    } catch { hash.update('missing\0'); continue }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const flat = entry.name.endsWith('.md')
      const candidate = flat ? join(root.path, entry.name) : join(root.path, entry.name, 'SKILL.md')
      try {
        const linfo = lstatSync(candidate)
        const candidateIsLink = linfo.isSymbolicLink()
        const info = candidateIsLink ? statSync(candidate) : linfo
        const isLinked = rootLinked || entry.isSymbolicLink() || candidateIsLink
        hash.update(`${entry.name}\0${info.size}\0${info.mtimeMs}\0${isLinked}\0`)
        if (!flat) {
          const bundleDir = join(root.path, entry.name)
          for (const rel of resources(bundleDir)) {
            try {
              const resInfo = statSync(join(bundleDir, rel))
              hash.update(`res:${rel}\0${resInfo.size}\0${resInfo.mtimeMs}\0`)
            } catch { hash.update(`res:${rel}\0-\0`) }
          }
        }
      } catch { hash.update(`${entry.name}\0-\0`) }
    }
  }
  return hash.digest('hex').slice(0, 24)
}

export function findSkill(catalog: SkillCatalog, key: string): SkillSummary {
  const skill = catalog.skills.find(candidate => candidate.key === key)
  if (skill === undefined) throw new Error('skill is not in this catalog: ' + key)
  return skill
}

export function activeSkill(catalog: SkillCatalog, name: string): SkillSummary | undefined {
  return catalog.skills.find(skill => skill.name === name && skill.shadowedBy === undefined)
}

export function readSkillDocument(summary: SkillSummary): SkillDocument {
  const content = readFileSync(summary.path, 'utf8')
  const split = splitFrontmatter(content)
  const resourceFiles = summary.layout === 'bundle' ? readSkillResourceFiles(summary) : []
  return {
    ...summary,
    hash: sha256(content),
    bytes: Buffer.byteLength(content, 'utf8'),
    content,
    frontmatter: split?.frontmatter ?? '',
    body: split?.body ?? content,
    ...(resourceFiles.length === 0 ? {} : { resourceFiles }),
  }
}

export function rootPath(catalog: SkillCatalog, kind: SkillRootKind): string {
  const root = catalog.roots.find(candidate => candidate.kind === kind)
  if (root === undefined) throw new Error(kind.startsWith('project') ? 'project skill roots need a selected workspace' : 'unknown skill root: ' + kind)
  return root.path
}
