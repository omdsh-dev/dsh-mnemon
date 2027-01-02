/**
 * High-fidelity in-memory Git engine (test-only, zero child processes).
 *
 * Implements `ProcessRunner` (`src/host/process.ts`) so `MnemonGitSync` and test
 * helpers can exercise real SHA-1 Git object/tree/commit/ref semantics, config
 * scoping (incl. `--file`, `include.path`, `includeIf.gitdir:`, `--worktree`),
 * non-fast-forward push rejections, pre-receive policy hooks, and disk worktree
 * synchronization (including symlinks checked out as plain files under
 * `core.symlinks=false`) without spawning `git.exe`.
 *
 * Real `git.exe` parity is verified by `tests/git-sync-real-contract.spec.ts`.
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { ProcessOptions, ProcessResult, ProcessRunner } from '../../src/host/process.ts'

interface GitBlobObj {
  readonly type: 'blob'
  readonly data: Buffer
}

interface TreeEntry {
  readonly mode: '100644' | '100755' | '120000' | '040000'
  readonly name: string
  readonly oid: string
  readonly type: 'blob' | 'tree'
}

interface GitTreeObj {
  readonly type: 'tree'
  readonly entries: readonly TreeEntry[]
}

interface GitCommitObj {
  readonly type: 'commit'
  readonly tree: string
  readonly parents: readonly string[]
  readonly author: string
  readonly committer: string
  readonly message: string
}

type GitObj = GitBlobObj | GitTreeObj | GitCommitObj

interface IndexEntry {
  readonly mode: '100644' | '100755' | '120000'
  readonly oid: string
}

interface MemRepo {
  readonly workTree: string
  readonly gitDir: string
  readonly bare: boolean
  readonly objects: Map<string, GitObj>
  readonly refs: Map<string, string>
  head: { readonly kind: 'sym'; readonly target: string } | { readonly kind: 'oid'; readonly oid: string }
  fetchHead: string | undefined
  index: Map<string, IndexEntry>
  localConfig: Map<string, string>
  worktreeConfig: Map<string, string>
  looseObjects: Set<string>
  packedObjects: Set<string>
}

export interface PreReceiveCommit {
  readonly oid: string
  readonly author: string
  readonly authorName: string
  readonly authorEmail: string
  readonly committer: string
  readonly message: string
}

export type PreReceiveHook = (commits: readonly PreReceiveCommit[], ref: string) => string | undefined

export interface InMemoryGitHub {
  readonly runner: ProcessRunner
  git(args: readonly string[], cwd?: string, env?: NodeJS.ProcessEnv): Promise<string>
  setPreReceiveHook(remotePath: string, hook: PreReceiveHook | undefined): void
  reset(): void
}

const OID_RE = /^[0-9a-f]{40}$/iu
const ZERO_OID = '0'.repeat(40)
const WIN32 = process.platform === 'win32'

function normPath(p: string): string {
  const abs = resolve(p).replaceAll('\\', '/').replace(/\/+$/u, '')
  return WIN32 ? abs.toLowerCase() : abs
}

function normRel(p: string): string {
  return p.replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '').replace(/\/{2,}/gu, '/')
}

function sha1Object(type: 'blob' | 'tree' | 'commit', body: Buffer): string {
  const header = Buffer.from(`${type} ${body.byteLength}\0`, 'ascii')
  return createHash('sha1').update(header).update(body).digest('hex')
}

function serializeTree(entries: readonly TreeEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) => {
    const ka = Buffer.from(a.type === 'tree' ? `${a.name}/` : a.name, 'utf8')
    const kb = Buffer.from(b.type === 'tree' ? `${b.name}/` : b.name, 'utf8')
    return Buffer.compare(ka, kb)
  })
  const parts: Buffer[] = []
  for (const entry of sorted) {
    const mode = entry.mode === '040000' ? '40000' : entry.mode
    parts.push(Buffer.from(`${mode} ${entry.name}\0`, 'ascii'))
    parts.push(Buffer.from(entry.oid, 'hex'))
  }
  return Buffer.concat(parts)
}

function formatCommitBody(
  tree: string,
  parents: readonly string[],
  author: string,
  committer: string,
  message: string,
): Buffer {
  const lines = [`tree ${tree}`]
  for (const parent of parents) lines.push(`parent ${parent}`)
  lines.push(`author ${author}`, `committer ${committer}`, '', message)
  return Buffer.from(lines.join('\n') + (message.endsWith('\n') ? '' : '\n'), 'utf8')
}

function parseIdentParts(ident: string): { name: string; email: string; ts: number; tz: string } {
  const match = /^(.*?) <([^>]*)> (-?\d+) ([+-]\d{4})$/u.exec(ident)
  if (match === null) return { name: ident, email: '', ts: 0, tz: '+0000' }
  return { name: match[1]!, email: match[2]!, ts: Number(match[3]!), tz: match[4]! }
}

function formatIso8601(tsSec: number, tz: string): string {
  const sign = tz.startsWith('-') ? -1 : 1
  const hh = Number(tz.slice(1, 3))
  const mm = Number(tz.slice(3, 5))
  const offsetSec = sign * (hh * 3600 + mm * 60)
  const date = new Date((tsSec + offsetSec) * 1000)
  const iso = date.toISOString().slice(0, 19)
  return `${iso}${tz.slice(0, 3)}:${tz.slice(3, 5)}`
}

function decodeFormatEscapes(fmt: string): string {
  return fmt.replace(/%x([0-9a-fA-F]{2})/gu, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
}

function formatCommit(oid: string, commit: GitCommitObj, fmt: string): string {
  const author = parseIdentParts(commit.author)
  const committer = parseIdentParts(commit.committer)
  const subject = commit.message.split(/\r?\n/u)[0] ?? ''
  return decodeFormatEscapes(fmt)
    .replaceAll('%H', oid)
    .replaceAll('%h', oid.slice(0, 7))
    .replaceAll('%s', subject)
    .replaceAll('%B', commit.message)
    .replaceAll('%an', author.name)
    .replaceAll('%ae', author.email)
    .replaceAll('%cn', committer.name)
    .replaceAll('%ce', committer.email)
    .replaceAll('%cI', formatIso8601(committer.ts, committer.tz))
    .replaceAll('%aI', formatIso8601(author.ts, author.tz))
    .replaceAll('%at', String(author.ts))
    .replaceAll('%ct', String(committer.ts))
    .replaceAll('%P', commit.parents.join(' '))
}

/** Minimal Git INI config parser/writer for real disk config files (`--file`, `GIT_CONFIG_GLOBAL`, etc.). */
function parseGitConfigFile(filePath: string): Array<{ key: string; value: string }> {
  if (!existsSync(filePath)) return []
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    return []
  }
  const entries: Array<{ key: string; value: string }> = []
  let section = ''
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const secMatch = /^\[([a-zA-Z0-9-]+)(?:\s+"((?:\\.|[^"\\])*)")?\]$/u.exec(line)
    if (secMatch !== null) {
      const base = secMatch[1]!.toLowerCase()
      section = secMatch[2] === undefined ? base : `${base}.${secMatch[2].replace(/\\(.)/gu, '$1')}`
      continue
    }
    const eq = line.indexOf('=')
    if (eq === -1) {
      entries.push({ key: section === '' ? line.toLowerCase() : `${section}.${line.toLowerCase()}`, value: 'true' })
      continue
    }
    const name = line.slice(0, eq).trim().toLowerCase()
    let val = line.slice(eq + 1).trim()
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\(.)/gu, '$1')
    }
    entries.push({ key: section === '' ? name : `${section}.${name}`, value: val })
  }
  return entries
}

function splitConfigKey(fullKey: string): { section: string; subsection: string | undefined; name: string } {
  const parts = fullKey.split('.')
  if (parts.length <= 2) {
    return { section: parts[0]!.toLowerCase(), subsection: undefined, name: (parts[1] ?? '').toLowerCase() }
  }
  return {
    section: parts[0]!.toLowerCase(),
    subsection: parts.slice(1, -1).join('.'),
    name: parts[parts.length - 1]!.toLowerCase(),
  }
}

function normalizeConfigKey(fullKey: string): string {
  const { section, subsection, name } = splitConfigKey(fullKey)
  return subsection === undefined ? `${section}.${name}` : `${section}.${subsection}.${name}`
}

function writeGitConfigFile(filePath: string, key: string, value: string | undefined): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const norm = normalizeConfigKey(key)
  const existing = parseGitConfigFile(filePath).filter(entry => normalizeConfigKey(entry.key) !== norm)
  if (value !== undefined) existing.push({ key: norm, value })
  const grouped = new Map<string, Array<{ name: string; value: string }>>()
  for (const entry of existing) {
    const { section, subsection, name } = splitConfigKey(entry.key)
    const header = subsection === undefined ? `[${section}]` : `[${section} "${subsection.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"]`
    const bucket = grouped.get(header) ?? []
    bucket.push({ name, value: entry.value })
    grouped.set(header, bucket)
  }
  const lines: string[] = []
  for (const [header, items] of grouped) {
    lines.push(header)
    for (const item of items) {
      const needsQuote = /\s|"|\\/u.test(item.value)
      const encoded = needsQuote ? `"${item.value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"` : item.value
      lines.push(`\t${item.name} = ${encoded}`)
    }
  }
  writeFileSync(filePath, lines.length === 0 ? '' : lines.join('\n') + '\n', 'utf8')
}

function expandConfigEntries(filePath: string, gitDir: string | undefined, seen = new Set<string>()): Map<string, string> {
  const out = new Map<string, string>()
  const canonical = normPath(filePath)
  if (seen.has(canonical) || !existsSync(filePath)) return out
  seen.add(canonical)
  const dir = dirname(filePath)
  for (const entry of parseGitConfigFile(filePath)) {
    const { section, subsection, name } = splitConfigKey(entry.key)
    if (section === 'include' && subsection === undefined && name === 'path') {
      const target = resolve(dir, entry.value)
      for (const [k, v] of expandConfigEntries(target, gitDir, seen)) out.set(k, v)
      continue
    }
    if (section === 'includeif' && subsection !== undefined && name === 'path' && gitDir !== undefined) {
      const cond = subsection
      if (cond.startsWith('gitdir:') || cond.startsWith('gitdir/i:')) {
        const insensitive = cond.startsWith('gitdir/i:') || WIN32
        let pattern = cond.slice(cond.indexOf(':') + 1).replaceAll('\\', '/').replace(/\/+$/u, '')
        let actual = resolve(gitDir).replaceAll('\\', '/').replace(/\/+$/u, '')
        if (insensitive) { pattern = pattern.toLowerCase(); actual = actual.toLowerCase() }
        const matched = actual === pattern || actual.startsWith(pattern + '/') || (pattern.endsWith('/**') && actual.startsWith(pattern.slice(0, -3)))
        if (matched) {
          const target = resolve(dir, entry.value)
          for (const [k, v] of expandConfigEntries(target, gitDir, seen)) out.set(k, v)
        }
      }
      continue
    }
    out.set(normalizeConfigKey(entry.key), entry.value)
  }
  return out
}

function ok(stdout = '', stderr = ''): ProcessResult {
  return { stdout, stderr, exitCode: 0 }
}

function fail(stderr: string, exitCode = 1, stdout = ''): ProcessResult {
  return { stdout, stderr: stderr.endsWith('\n') || stderr === '' ? stderr : stderr + '\n', exitCode }
}

function stripLiteralPrefix(spec: string): string {
  return spec.startsWith(':(literal)') ? spec.slice(':(literal)'.length) : spec
}

function matchesPathspecs(rel: string, specs: readonly string[]): boolean {
  if (specs.length === 0) return true
  const norm = normRel(rel)
  for (const raw of specs) {
    const spec = normRel(stripLiteralPrefix(raw))
    if (spec === '' || spec === '.') return true
    if (norm === spec || norm.startsWith(spec + '/')) return true
  }
  return false
}

function safeRm(target: string): void {
  rmSync(target, { recursive: true, force: true })
}

export function createInMemoryGitHub(): InMemoryGitHub {
  const reposByGitDir = new Map<string, MemRepo>()
  const reposByWorkTree = new Map<string, MemRepo>()
  const preReceiveHooks = new Map<string, PreReceiveHook>()
  let commitClockSec = Math.floor(Date.parse('2026-08-14T12:00:00.000Z') / 1000)

  function registerRepo(repo: MemRepo): void {
    reposByGitDir.set(normPath(repo.gitDir), repo)
    if (!repo.bare) reposByWorkTree.set(normPath(repo.workTree), repo)
  }

  function findRepo(startDir: string): MemRepo | undefined {
    let cur = resolve(startDir)
    for (;;) {
      const key = normPath(cur)
      const directBare = reposByGitDir.get(key)
      if (directBare !== undefined) {
        if (!existsSync(directBare.gitDir)) {
          reposByGitDir.delete(key)
          return undefined
        }
        return directBare
      }
      const work = reposByWorkTree.get(key)
      if (work !== undefined) {
        if (!existsSync(work.gitDir)) {
          reposByWorkTree.delete(key)
          reposByGitDir.delete(normPath(work.gitDir))
          return undefined
        }
        return work
      }
      const parent = dirname(cur)
      if (parent === cur) return undefined
      cur = parent
    }
  }

  function resolveRemoteRepo(url: string, cwd: string): MemRepo | undefined {
    if (/^(?:https?|ssh|git):\/\//iu.test(url) || /^[a-z0-9._-]+@[^:]+:/iu.test(url)) return undefined
    let target = url
    if (url.startsWith('file://')) {
      try {
        target = decodeURIComponent(new URL(url).pathname)
        if (WIN32 && /^\/[a-zA-Z]:/u.test(target)) target = target.slice(1)
      } catch {
        return undefined
      }
    }
    const abs = resolve(cwd, target)
    return reposByGitDir.get(normPath(abs)) ?? reposByWorkTree.get(normPath(abs))
  }

  function putObj(repo: MemRepo, obj: GitObj, markLoose = true): string {
    const body = obj.type === 'blob'
      ? obj.data
      : obj.type === 'tree'
        ? serializeTree(obj.entries)
        : formatCommitBody(obj.tree, obj.parents, obj.author, obj.committer, obj.message)
    const oid = sha1Object(obj.type, body)
    if (!repo.objects.has(oid)) {
      repo.objects.set(oid, obj)
      if (markLoose) repo.looseObjects.add(oid)
    }
    return oid
  }

  function objSize(obj: GitObj): number {
    if (obj.type === 'blob') return obj.data.byteLength
    if (obj.type === 'tree') return serializeTree(obj.entries).byteLength
    return formatCommitBody(obj.tree, obj.parents, obj.author, obj.committer, obj.message).byteLength
  }

  function getHeadOid(repo: MemRepo): string | undefined {
    if (repo.head.kind === 'oid') return repo.head.oid
    return repo.refs.get(repo.head.target)
  }

  function resolveRef(repo: MemRepo, expr: string): string | undefined {
    const trimmed = expr.trim()
    const caretMatch = /^(.+)\^(\d*)$/u.exec(trimmed)
    if (caretMatch !== null) {
      const base = resolveRef(repo, caretMatch[1]!)
      if (base === undefined) return undefined
      const obj = repo.objects.get(base)
      if (obj?.type !== 'commit') return undefined
      const idx = caretMatch[2] === '' ? 0 : Number(caretMatch[2]) - 1
      return obj.parents[idx]
    }
    const tildeMatch = /^(.+)~(\d+)$/u.exec(trimmed)
    if (tildeMatch !== null) {
      let cur = resolveRef(repo, tildeMatch[1]!)
      let steps = Number(tildeMatch[2])
      while (steps > 0 && cur !== undefined) {
        const obj = repo.objects.get(cur)
        if (obj?.type !== 'commit') return undefined
        cur = obj.parents[0]
        steps--
      }
      return cur
    }
    if (trimmed === 'HEAD') return getHeadOid(repo)
    if (trimmed === 'FETCH_HEAD') return repo.fetchHead
    if (repo.refs.has(trimmed)) return repo.refs.get(trimmed)
    if (repo.refs.has(`refs/heads/${trimmed}`)) return repo.refs.get(`refs/heads/${trimmed}`)
    if (repo.refs.has(`refs/tags/${trimmed}`)) return repo.refs.get(`refs/tags/${trimmed}`)
    if (OID_RE.test(trimmed) && repo.objects.has(trimmed.toLowerCase())) return trimmed.toLowerCase()
    return undefined
  }

  function resolveTreePath(repo: MemRepo, treeOid: string, relPath: string): TreeEntry | undefined {
    const norm = normRel(relPath)
    if (norm === '') return { mode: '040000', name: '', oid: treeOid, type: 'tree' }
    const parts = norm.split('/')
    let curTreeOid = treeOid
    for (let i = 0; i < parts.length; i++) {
      const tree = repo.objects.get(curTreeOid)
      if (tree?.type !== 'tree') return undefined
      const entry = tree.entries.find(e => e.name === parts[i])
      if (entry === undefined) return undefined
      if (i === parts.length - 1) return entry
      if (entry.type !== 'tree') return undefined
      curTreeOid = entry.oid
    }
    return undefined
  }

  function flattenTree(repo: MemRepo, treeOid: string, prefix = ''): Map<string, IndexEntry> {
    const out = new Map<string, IndexEntry>()
    const tree = repo.objects.get(treeOid)
    if (tree?.type !== 'tree') return out
    for (const entry of tree.entries) {
      const full = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.type === 'tree') {
        for (const [k, v] of flattenTree(repo, entry.oid, full)) out.set(k, v)
      } else {
        out.set(full, { mode: entry.mode === '040000' ? '100644' : entry.mode, oid: entry.oid })
      }
    }
    return out
  }

  function buildTreeFromIndex(repo: MemRepo, index: Map<string, IndexEntry>): string {
    interface DirNode {
      dirs: Map<string, DirNode>
      files: Array<{ name: string; mode: '100644' | '100755' | '120000'; oid: string }>
    }
    const root: DirNode = { dirs: new Map(), files: [] }
    for (const [rel, entry] of index) {
      const parts = normRel(rel).split('/').filter(Boolean)
      if (parts.length === 0) continue
      let node = root
      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i]!
        let next = node.dirs.get(part)
        if (next === undefined) {
          next = { dirs: new Map(), files: [] }
          node.dirs.set(part, next)
        }
        node = next
      }
      node.files.push({ name: parts[parts.length - 1]!, mode: entry.mode, oid: entry.oid })
    }
    const writeDir = (node: DirNode): string => {
      const entries: TreeEntry[] = []
      for (const file of node.files) {
        entries.push({ mode: file.mode, name: file.name, oid: file.oid, type: 'blob' })
      }
      for (const [name, child] of node.dirs) {
        if (child.dirs.size === 0 && child.files.length === 0) continue
        entries.push({ mode: '040000', name, oid: writeDir(child), type: 'tree' })
      }
      return putObj(repo, { type: 'tree', entries })
    }
    return writeDir(root)
  }

  function copyReachableObjects(from: MemRepo, to: MemRepo, startOid: string): void {
    const queue = [startOid]
    const visited = new Set<string>()
    while (queue.length > 0) {
      const oid = queue.pop()!
      if (visited.has(oid) || to.objects.has(oid)) continue
      visited.add(oid)
      const obj = from.objects.get(oid)
      if (obj === undefined) continue
      to.objects.set(oid, obj)
      to.looseObjects.add(oid)
      if (obj.type === 'commit') {
        queue.push(obj.tree)
        for (const parent of obj.parents) queue.push(parent)
      } else if (obj.type === 'tree') {
        for (const entry of obj.entries) queue.push(entry.oid)
      }
    }
  }

  function isAncestor(repo: MemRepo, ancestorOid: string, descendantOid: string): boolean {
    if (ancestorOid === descendantOid) return true
    const seen = new Set<string>()
    const stack = [descendantOid]
    while (stack.length > 0) {
      const cur = stack.pop()!
      if (seen.has(cur)) continue
      seen.add(cur)
      const obj = repo.objects.get(cur)
      if (obj?.type !== 'commit') continue
      for (const parent of obj.parents) {
        if (parent === ancestorOid) return true
        stack.push(parent)
      }
    }
    return false
  }

  function walkCommits(repo: MemRepo, startOid: string, stopOid?: string): string[] {
    const stopSet = new Set<string>()
    if (stopOid !== undefined) {
      const stack = [stopOid]
      while (stack.length > 0) {
        const cur = stack.pop()!
        if (stopSet.has(cur)) continue
        stopSet.add(cur)
        const obj = repo.objects.get(cur)
        if (obj?.type === 'commit') for (const p of obj.parents) stack.push(p)
      }
    }
    const order: string[] = []
    const seen = new Set<string>()
    const queue = [startOid]
    while (queue.length > 0) {
      const cur = queue.shift()!
      if (seen.has(cur) || stopSet.has(cur)) continue
      seen.add(cur)
      const obj = repo.objects.get(cur)
      if (obj?.type !== 'commit') continue
      order.push(cur)
      for (const p of obj.parents) queue.push(p)
    }
    return order
  }

  function effectiveConfig(repo: MemRepo | undefined, overrides: Map<string, string>, env: NodeJS.ProcessEnv): Map<string, string> {
    const merged = new Map<string, string>()
    const globalFile = env.GIT_CONFIG_GLOBAL
    if (globalFile !== undefined && globalFile !== '') {
      for (const [k, v] of expandConfigEntries(globalFile, repo?.gitDir)) merged.set(k, v)
    }
    if (repo !== undefined) {
      const localFile = join(repo.gitDir, 'config')
      for (const [k, v] of expandConfigEntries(localFile, repo.gitDir)) merged.set(k, v)
      for (const [k, v] of repo.localConfig) merged.set(k, v)
      if (merged.get('extensions.worktreeconfig') === 'true') {
        const wtFile = join(repo.gitDir, 'config.worktree')
        for (const [k, v] of expandConfigEntries(wtFile, repo.gitDir)) merged.set(k, v)
        for (const [k, v] of repo.worktreeConfig) merged.set(k, v)
      }
    }
    const count = Number(env.GIT_CONFIG_COUNT ?? '0')
    if (Number.isInteger(count) && count > 0) {
      for (let i = 0; i < count; i++) {
        const k = env[`GIT_CONFIG_KEY_${i}`]
        const v = env[`GIT_CONFIG_VALUE_${i}`]
        if (k !== undefined && v !== undefined) merged.set(normalizeConfigKey(k), v)
      }
    }
    for (const [k, v] of overrides) merged.set(normalizeConfigKey(k), v)
    return merged
  }

  function resolveIdent(
    role: 'AUTHOR' | 'COMMITTER',
    repo: MemRepo | undefined,
    overrides: Map<string, string>,
    env: NodeJS.ProcessEnv,
  ): { name: string; email: string } | undefined {
    const cfg = effectiveConfig(repo, overrides, env)
    const name = env[`GIT_${role}_NAME`] || cfg.get('user.name') || ''
    const email = env[`GIT_${role}_EMAIL`] || env.EMAIL || cfg.get('user.email') || ''
    if (name === '' || email === '') return undefined
    return { name, email }
  }

  function scanWorkTree(repo: MemRepo): Map<string, { kind: 'file' | 'symlink'; data: Buffer }> {
    const out = new Map<string, { kind: 'file' | 'symlink'; data: Buffer }>()
    if (repo.bare || !existsSync(repo.workTree)) return out
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === '.git' && normPath(dir) === normPath(repo.workTree)) continue
        const full = join(dir, name)
        const rel = normRel(relative(repo.workTree, full))
        const st = lstatSync(full)
        if (st.isSymbolicLink()) {
          out.set(rel, { kind: 'symlink', data: Buffer.from(readlinkSync(full), 'utf8') })
        } else if (st.isDirectory()) {
          walk(full)
        } else if (st.isFile()) {
          out.set(rel, { kind: 'file', data: readFileSync(full) })
        }
      }
    }
    walk(repo.workTree)
    return out
  }

  function writeDiskEntry(fullPath: string, data: Buffer): void {
    // Never traverse a symlinked parent directory when resetting a worktree.
    const parent = dirname(fullPath)
    if (existsSync(parent)) {
      try {
        if (lstatSync(parent).isSymbolicLink()) unlinkSync(parent)
      } catch {}
    }
    mkdirSync(parent, { recursive: true })
    if (existsSync(fullPath)) {
      try {
        const st = lstatSync(fullPath)
        if (st.isSymbolicLink() || st.isDirectory()) safeRm(fullPath)
      } catch {}
    }
    writeFileSync(fullPath, data)
  }

  function syncWorkTreeToIndex(repo: MemRepo, targetIndex: Map<string, IndexEntry>): void {
    if (repo.bare) return
    const existing = scanWorkTree(repo)
    // Remove tracked paths not present in targetIndex (without following symlinks).
    for (const rel of repo.index.keys()) {
      if (!targetIndex.has(rel)) {
        const full = join(repo.workTree, rel)
        try {
          lstatSync(full)
          safeRm(full)
        } catch {}
      }
    }
    // Check out every entry from targetIndex. Under core.symlinks=false, 120000
    // entries are written as plain text files containing the link target.
    for (const [rel, entry] of targetIndex) {
      const obj = repo.objects.get(entry.oid)
      if (obj?.type !== 'blob') continue
      const full = join(repo.workTree, rel)
      const current = existing.get(rel)
      if (current !== undefined && current.kind === 'file' && current.data.equals(obj.data)) continue
      // Check intermediate path components for symlinks before writing.
      const parts = normRel(rel).split('/')
      let cur = repo.workTree
      for (let i = 0; i < parts.length - 1; i++) {
        cur = join(cur, parts[i]!)
        try {
          if (lstatSync(cur).isSymbolicLink()) safeRm(cur)
        } catch {}
      }
      writeDiskEntry(full, obj.data)
    }
  }

  function removeEmptyDirs(root: string, dir: string): void {
    if (normPath(dir) === normPath(root)) return
    try {
      const st = lstatSync(dir)
      if (!st.isDirectory() || st.isSymbolicLink()) return
      if (readdirSync(dir).length === 0) {
        rmSync(dir, { recursive: true, force: true })
        removeEmptyDirs(root, dirname(dir))
      }
    } catch {}
  }

  function initRepo(targetDir: string, bare: boolean, initialBranch: string): MemRepo {
    const abs = resolve(targetDir)
    const gitDir = bare ? abs : join(abs, '.git')
    mkdirSync(join(gitDir, 'objects'), { recursive: true })
    mkdirSync(join(gitDir, 'refs', 'heads'), { recursive: true })
    mkdirSync(join(gitDir, 'hooks'), { recursive: true })
    mkdirSync(join(gitDir, 'info'), { recursive: true })
    writeFileSync(join(gitDir, 'HEAD'), `ref: refs/heads/${initialBranch}\n`, 'utf8')
    if (!existsSync(join(gitDir, 'config'))) {
      writeFileSync(join(gitDir, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = ${bare}\n`, 'utf8')
    }
    const existing = reposByGitDir.get(normPath(gitDir))
    if (existing !== undefined) return existing
    const repo: MemRepo = {
      workTree: abs,
      gitDir,
      bare,
      objects: new Map(),
      refs: new Map(),
      head: { kind: 'sym', target: `refs/heads/${initialBranch}` },
      fetchHead: undefined,
      index: new Map(),
      localConfig: new Map(),
      worktreeConfig: new Map(),
      looseObjects: new Set(),
      packedObjects: new Set(),
    }
    registerRepo(repo)
    return repo
  }

  function treeChangedUnder(repo: MemRepo, oidA: string, oidB: string | undefined, pathspecs: readonly string[]): boolean {
    const commitA = repo.objects.get(oidA)
    if (commitA?.type !== 'commit') return false
    if (pathspecs.length === 0) return true
    const entryA = pathspecs.map(s => resolveTreePath(repo, commitA.tree, s)?.oid)
    if (oidB === undefined) return entryA.some(v => v !== undefined)
    const commitB = repo.objects.get(oidB)
    if (commitB?.type !== 'commit') return true
    const entryB = pathspecs.map(s => resolveTreePath(repo, commitB.tree, s)?.oid)
    return entryA.some((v, i) => v !== entryB[i])
  }

  function execute(rawArgs: readonly string[], options: ProcessOptions): ProcessResult {
    const env: NodeJS.ProcessEnv = options.env ?? process.env
    const overrides = new Map<string, string>()
    let cwd = options.cwd ?? process.cwd()
    let i = 0
    while (i < rawArgs.length) {
      const arg = rawArgs[i]!
      if (arg === '-c' && i + 1 < rawArgs.length) {
        const kv = rawArgs[i + 1]!
        const eq = kv.indexOf('=')
        if (eq !== -1) overrides.set(normalizeConfigKey(kv.slice(0, eq)), kv.slice(eq + 1))
        i += 2
        continue
      }
      if (arg === '-C' && i + 1 < rawArgs.length) {
        cwd = resolve(cwd, rawArgs[i + 1]!)
        i += 2
        continue
      }
      if (arg === '--version') return ok('git version 2.47.0 (in-memory)\n')
      if (arg.startsWith('-')) { i++; continue }
      break
    }

    const sub = rawArgs[i]
    const args = rawArgs.slice(i + 1)
    if (sub === undefined) return ok()

    switch (sub) {
      case 'init': {
        let bare = false
        let initialBranch = 'master'
        let target: string | undefined
        for (let k = 0; k < args.length; k++) {
          const a = args[k]!
          if (a === '--bare') bare = true
          else if (a === '--quiet' || a === '-q') { /* quiet */ }
          else if (a.startsWith('--initial-branch=')) initialBranch = a.slice('--initial-branch='.length)
          else if (a === '-b' && k + 1 < args.length) initialBranch = args[++k]!
          else if (!a.startsWith('-')) target = a
        }
        const dir = target === undefined ? cwd : resolve(cwd, target)
        initRepo(dir, bare, initialBranch)
        return ok()
      }

      case 'clone': {
        let branch: string | undefined
        const pos: string[] = []
        for (let k = 0; k < args.length; k++) {
          const a = args[k]!
          if (a === '--quiet' || a === '-q') continue
          if ((a === '--branch' || a === '-b') && k + 1 < args.length) { branch = args[++k]!; continue }
          if (!a.startsWith('-')) pos.push(a)
        }
        const srcUrl = pos[0]
        const dstDir = pos[1]
        if (srcUrl === undefined || dstDir === undefined) return fail('fatal: clone requires source and destination')
        const remote = resolveRemoteRepo(srcUrl, cwd)
        if (remote === undefined) return fail(`fatal: '${srcUrl}' does not appear to be a git repository`, 128)
        const targetBranch = branch ?? (remote.head.kind === 'sym' ? remote.head.target.replace(/^refs\/heads\//u, '') : 'master')
        const dst = initRepo(resolve(cwd, dstDir), false, targetBranch)
        writeGitConfigFile(join(dst.gitDir, 'config'), 'remote.origin.url', srcUrl)
        dst.localConfig.set('remote.origin.url', srcUrl)
        for (const [ref, oid] of remote.refs) {
          copyReachableObjects(remote, dst, oid)
          dst.refs.set(ref, oid)
        }
        const tip = dst.refs.get(`refs/heads/${targetBranch}`) ?? (remote.head.kind === 'sym' ? dst.refs.get(remote.head.target) : undefined)
        if (tip !== undefined) {
          const commit = dst.objects.get(tip)
          if (commit?.type === 'commit') {
            const idx = flattenTree(dst, commit.tree)
            syncWorkTreeToIndex(dst, idx)
            dst.index = idx
          }
        }
        if (dst.refs.has(`refs/heads/${targetBranch}`)) {
          dst.head = { kind: 'sym', target: `refs/heads/${targetBranch}` }
          writeFileSync(join(dst.gitDir, 'HEAD'), `ref: refs/heads/${targetBranch}\n`, 'utf8')
        }
        return ok()
      }

      case 'config': {
        let mode: 'get' | 'set' | 'unset' = 'set'
        let filePath: string | undefined
        let scope: 'local' | 'worktree' | 'global' | undefined
        const pos: string[] = []
        for (let k = 0; k < args.length; k++) {
          const a = args[k]!
          if (a === '--get') mode = 'get'
          else if (a === '--unset') mode = 'unset'
          else if (a === '--local') scope = 'local'
          else if (a === '--worktree') scope = 'worktree'
          else if (a === '--global') scope = 'global'
          else if (a === '--file' && k + 1 < args.length) filePath = resolve(cwd, args[++k]!)
          else if (a.startsWith('--file=')) filePath = resolve(cwd, a.slice('--file='.length))
          else if (!a.startsWith('-')) pos.push(a)
        }
        const key = pos[0]
        if (key === undefined) return fail('usage: git config <key>')
        const normKey = normalizeConfigKey(key)
        const repo = findRepo(cwd)

        if (mode === 'get') {
          if (filePath !== undefined) {
            const entries = expandConfigEntries(filePath, repo?.gitDir)
            const val = entries.get(normKey)
            return val === undefined ? fail('', 1) : ok(val + '\n')
          }
          const cfg = effectiveConfig(repo, overrides, env)
          const val = cfg.get(normKey)
          return val === undefined ? fail('', 1) : ok(val + '\n')
        }

        if (filePath !== undefined) {
          writeGitConfigFile(filePath, normKey, mode === 'unset' ? undefined : pos[1] ?? '')
          return ok()
        }
        if (scope === 'global') {
          const g = env.GIT_CONFIG_GLOBAL
          if (g === undefined || g === '') return fail('fatal: no global config file', 128)
          writeGitConfigFile(g, normKey, mode === 'unset' ? undefined : pos[1] ?? '')
          return ok()
        }
        if (repo === undefined) return fail('fatal: not in a git directory', 128)
        if (scope === 'worktree') {
          if (mode === 'unset') repo.worktreeConfig.delete(normKey)
          else repo.worktreeConfig.set(normKey, pos[1] ?? '')
          writeGitConfigFile(join(repo.gitDir, 'config.worktree'), normKey, mode === 'unset' ? undefined : pos[1] ?? '')
          return ok()
        }
        if (mode === 'unset') {
          repo.localConfig.delete(normKey)
          writeGitConfigFile(join(repo.gitDir, 'config'), normKey, undefined)
        } else {
          const val = pos[1] ?? ''
          repo.localConfig.set(normKey, val)
          writeGitConfigFile(join(repo.gitDir, 'config'), normKey, val)
        }
        return ok()
      }

      case 'symbolic-ref': {
        const quiet = args.includes('--quiet') || args.includes('-q')
        const pos = args.filter(a => !a.startsWith('-'))
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        if (pos.length === 1) {
          if (pos[0] === 'HEAD' && repo.head.kind === 'sym') return ok(repo.head.target + '\n')
          return fail(quiet ? '' : 'fatal: ref HEAD is not a symbolic ref', 128)
        }
        if (pos.length === 2 && pos[0] === 'HEAD') {
          repo.head = { kind: 'sym', target: pos[1]! }
          writeFileSync(join(repo.gitDir, 'HEAD'), `ref: ${pos[1]!}\n`, 'utf8')
          return ok()
        }
        return fail('usage: git symbolic-ref HEAD [<ref>]')
      }

      case 'var': {
        const name = args[0]
        const repo = findRepo(cwd)
        if (name === 'GIT_AUTHOR_IDENT' || name === 'GIT_COMMITTER_IDENT') {
          const role = name === 'GIT_AUTHOR_IDENT' ? 'AUTHOR' : 'COMMITTER'
          const ident = resolveIdent(role, repo, overrides, env)
          if (ident === undefined) return fail('Author identity unknown\n', 128)
          return ok(`${ident.name} <${ident.email}> ${commitClockSec} +0000\n`)
        }
        return fail(`fatal: unknown variable ${name ?? ''}`, 128)
      }

      case 'ls-remote': {
        const headsOnly = args.includes('--heads')
        const pos = args.filter(a => !a.startsWith('-'))
        const url = pos[0]
        if (url === undefined) return fail('fatal: missing remote url', 128)
        const remote = resolveRemoteRepo(url, cwd)
        if (remote === undefined) {
          if (/^(?:https?|ssh|git):\/\//iu.test(url)) {
            return fail(`fatal: unable to access '${url}': Failed to connect`, 128)
          }
          return fail(`fatal: '${url}' does not appear to be a git repository`, 128)
        }
        const wanted = new Set(pos.slice(1))
        const lines: string[] = []
        for (const [ref, oid] of [...remote.refs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
          if (headsOnly && !ref.startsWith('refs/heads/')) continue
          if (wanted.size > 0 && !wanted.has(ref)) continue
          lines.push(`${oid}\t${ref}`)
        }
        return ok(lines.length === 0 ? '' : lines.join('\n') + '\n')
      }

      case 'fetch': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        const pos = args.filter(a => !a.startsWith('-'))
        const url = pos[0]
        const ref = pos[1]
        if (url === undefined || ref === undefined) return fail('fatal: fetch requires remote and ref', 128)
        const remote = resolveRemoteRepo(url, cwd)
        if (remote === undefined) return fail(`fatal: '${url}' does not appear to be a git repository`, 128)
        const oid = remote.refs.get(ref) ?? remote.refs.get(`refs/heads/${ref}`)
        if (oid === undefined) return fail(`fatal: couldn't find remote ref ${ref}`, 128)
        copyReachableObjects(remote, repo, oid)
        repo.fetchHead = oid
        return ok()
      }

      case 'reset': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        const pos = args.filter(a => !a.startsWith('-'))
        const target = pos[0] ?? 'HEAD'
        const oid = resolveRef(repo, target)
        if (oid === undefined) return fail(`fatal: ambiguous argument '${target}'`, 128)
        const commit = repo.objects.get(oid)
        if (commit?.type !== 'commit') return fail(`fatal: '${target}' is not a commit`, 128)
        if (repo.head.kind === 'sym') repo.refs.set(repo.head.target, oid)
        else repo.head = { kind: 'oid', oid }
        const idx = flattenTree(repo, commit.tree)
        syncWorkTreeToIndex(repo, idx)
        repo.index = idx
        return ok()
      }

      case 'read-tree': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        if (args.includes('--empty')) {
          repo.index.clear()
          return ok()
        }
        return ok()
      }

      case 'clean': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        const sepIdx = args.indexOf('--')
        const specs = sepIdx === -1 ? [] : args.slice(sepIdx + 1)
        const entries = scanWorkTree(repo)
        for (const rel of entries.keys()) {
          if (repo.index.has(rel)) continue
          if (!matchesPathspecs(rel, specs)) continue
          const full = join(repo.workTree, rel)
          try {
            lstatSync(full)
            safeRm(full)
            removeEmptyDirs(repo.workTree, dirname(full))
          } catch {}
        }
        return ok()
      }

      case 'update-ref': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        if (args[0] === '-d' && args[1] !== undefined) {
          repo.refs.delete(args[1])
          return ok()
        }
        if (args.length >= 2) {
          const oid = resolveRef(repo, args[1]!)
          if (oid === undefined) return fail(`fatal: invalid object ${args[1]!}`, 128)
          repo.refs.set(args[0]!, oid)
          return ok()
        }
        return fail('usage: git update-ref ...')
      }

      case 'add': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        const sepIdx = args.indexOf('--')
        const specs = sepIdx === -1 ? args.filter(a => !a.startsWith('-')) : args.slice(sepIdx + 1)
        const disk = scanWorkTree(repo)
        for (const [rel, info] of disk) {
          if (!matchesPathspecs(rel, specs)) continue
          const oid = putObj(repo, { type: 'blob', data: info.data })
          repo.index.set(rel, { mode: info.kind === 'symlink' ? '120000' : '100644', oid })
        }
        for (const rel of [...repo.index.keys()]) {
          if (!matchesPathspecs(rel, specs)) continue
          if (!disk.has(rel)) repo.index.delete(rel)
        }
        return ok()
      }

      case 'status': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        const sepIdx = args.indexOf('--')
        const specs = sepIdx === -1 ? [] : args.slice(sepIdx + 1)
        const headOid = getHeadOid(repo)
        const headCommit = headOid === undefined ? undefined : repo.objects.get(headOid)
        const headTree = headCommit?.type === 'commit' ? flattenTree(repo, headCommit.tree) : new Map<string, IndexEntry>()
        const disk = scanWorkTree(repo)
        const lines: string[] = []
        const allPaths = new Set([...headTree.keys(), ...repo.index.keys(), ...disk.keys()])
        for (const rel of [...allPaths].sort()) {
          if (!matchesPathspecs(rel, specs)) continue
          const h = headTree.get(rel)
          const idx = repo.index.get(rel)
          const d = disk.get(rel)
          if (h === undefined && idx === undefined && d !== undefined) {
            lines.push(`?? ${rel}`)
            continue
          }
          if (h === undefined && idx !== undefined) {
            lines.push(`A  ${rel}`)
            continue
          }
          if (h !== undefined && idx === undefined) {
            lines.push(`D  ${rel}`)
            continue
          }
          if (h !== undefined && idx !== undefined && (h.oid !== idx.oid || h.mode !== idx.mode)) {
            lines.push(`M  ${rel}`)
            continue
          }
          if (idx !== undefined && d === undefined) {
            lines.push(` D ${rel}`)
            continue
          }
          if (idx !== undefined && d !== undefined) {
            const diskOid = sha1Object('blob', d.data)
            if (diskOid !== idx.oid) lines.push(` M ${rel}`)
          }
        }
        return ok(lines.length === 0 ? '' : lines.join('\n') + '\n')
      }

      case 'commit': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        let message = ''
        let stageAll = false
        for (let k = 0; k < args.length; k++) {
          const a = args[k]!
          if (a === '--') break
          if (a === '-m' && k + 1 < args.length) message = args[++k]!
          else if (a === '-am' && k + 1 < args.length) { stageAll = true; message = args[++k]! }
          else if (a === '-a' || a === '--all') stageAll = true
        }
        if (stageAll) {
          const disk = scanWorkTree(repo)
          for (const rel of [...repo.index.keys()]) {
            const d = disk.get(rel)
            if (d === undefined) repo.index.delete(rel)
            else repo.index.set(rel, { mode: d.kind === 'symlink' ? '120000' : '100644', oid: putObj(repo, { type: 'blob', data: d.data }) })
          }
        }
        const author = resolveIdent('AUTHOR', repo, overrides, env)
        const committer = resolveIdent('COMMITTER', repo, overrides, env) ?? author
        if (author === undefined || committer === undefined) return fail('Author identity unknown', 128)
        const treeOid = buildTreeFromIndex(repo, repo.index)
        const parent = getHeadOid(repo)
        const ts = ++commitClockSec
        const oid = putObj(repo, {
          type: 'commit',
          tree: treeOid,
          parents: parent === undefined ? [] : [parent],
          author: `${author.name} <${author.email}> ${ts} +0000`,
          committer: `${committer.name} <${committer.email}> ${ts} +0000`,
          message,
        })
        if (repo.head.kind === 'sym') repo.refs.set(repo.head.target, oid)
        else repo.head = { kind: 'oid', oid }
        return ok(`[commit ${oid.slice(0, 7)}] ${message}\n`)
      }

      case 'push': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        const porcelain = args.includes('--porcelain')
        const pos = args.filter(a => !a.startsWith('-'))
        const urlOrRemote = pos[0]
        const refspec = pos[1]
        if (urlOrRemote === undefined) return fail('fatal: missing remote', 128)
        const cfg = effectiveConfig(repo, overrides, env)
        const resolvedUrl = cfg.get(`remote.${urlOrRemote}.url`) ?? urlOrRemote
        const remote = resolveRemoteRepo(resolvedUrl, cwd)
        if (remote === undefined) return fail(`fatal: '${resolvedUrl}' does not appear to be a git repository`, 128)
        const [srcRaw = 'HEAD', dstRaw] = (refspec ?? 'HEAD').split(':')
        const srcOid = resolveRef(repo, srcRaw)
        if (srcOid === undefined) return fail(`error: src refspec ${srcRaw} does not match any`, 1)
        const dstRef = dstRaw !== undefined
          ? (dstRaw.startsWith('refs/') ? dstRaw : `refs/heads/${dstRaw}`)
          : (srcRaw.startsWith('refs/') ? srcRaw : `refs/heads/${srcRaw}`)
        const oldOid = remote.refs.get(dstRef)
        if (oldOid !== undefined && oldOid !== srcOid) {
          // Check ancestry in the pushing repo (which holds srcOid and any fetched oldOid).
          // Calling isAncestor on `remote` before copying objects always returned false!
          const fastForward = repo.objects.has(oldOid) && isAncestor(repo, oldOid, srcOid)
          if (!fastForward) {
            const msg = porcelain
              ? `!\t${srcRaw}:${dstRef}\t[rejected] (non-fast-forward)\n`
              : `! [rejected] ${dstRef} (non-fast-forward)\n`
            return fail(msg, 1, porcelain ? msg : '')
          }
        }
        const hook = preReceiveHooks.get(normPath(remote.gitDir))
        if (hook !== undefined) {
          const newCommitOids = walkCommits(repo, srcOid, oldOid)
          const commits: PreReceiveCommit[] = newCommitOids.map(oid => {
            const c = repo.objects.get(oid) as GitCommitObj
            const a = parseIdentParts(c.author)
            return {
              oid,
              author: `${a.name} <${a.email}>`,
              authorName: a.name,
              authorEmail: a.email,
              committer: c.committer,
              message: c.message,
            }
          })
          const rejection = hook(commits, dstRef)
          if (rejection !== undefined) {
            const stderr = `remote: ${rejection}\nTo ${resolvedUrl}\n ! [remote rejected] ${dstRef} (pre-receive hook declined)\n`
            return fail(stderr, 1)
          }
        }
        copyReachableObjects(repo, remote, srcOid)
        remote.refs.set(dstRef, srcOid)
        const line = oldOid === srcOid ? `=\t${srcRaw}:${dstRef}\t[up to date]\n` : `*\t${srcRaw}:${dstRef}\t${oldOid ?? ZERO_OID}..${srcOid}\n`
        return ok(porcelain ? `To ${resolvedUrl}\n${line}` : '')
      }

      case 'rev-parse': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        if (args.includes('--absolute-git-dir')) return ok(resolve(repo.gitDir).replaceAll('\\', '/') + '\n')
        const target = args.find(a => !a.startsWith('-'))
        if (target === undefined) return fail('fatal: missing ref', 128)
        const oid = resolveRef(repo, target)
        return oid === undefined ? fail(`fatal: ambiguous argument '${target}'`, 128) : ok(oid + '\n')
      }

      case 'rev-list': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        const countOnly = args.includes('--count')
        const ref = args.find(a => !a.startsWith('-'))
        if (ref === undefined) return fail('fatal: missing ref', 128)
        const [rangeOld, rangeNew] = ref.includes('..') ? ref.split('..') : [undefined, ref]
        const newOid = resolveRef(repo, rangeNew!)
        if (newOid === undefined) return fail(`fatal: bad revision '${ref}'`, 128)
        const oldOid = rangeOld === undefined || rangeOld === '' ? undefined : resolveRef(repo, rangeOld)
        const list = walkCommits(repo, newOid, oldOid)
        return ok(countOnly ? `${list.length}\n` : list.map(o => `${o}\n`).join(''))
      }

      case 'merge-base': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        if (args[0] === '--is-ancestor' && args.length >= 3) {
          const a = resolveRef(repo, args[1]!)
          const b = resolveRef(repo, args[2]!)
          if (a === undefined || b === undefined) return fail('', 128)
          return isAncestor(repo, a, b) ? ok() : fail('', 1)
        }
        return fail('usage: git merge-base --is-ancestor <a> <b>')
      }

      case 'log': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        let limit = Infinity
        let fmt = '%H'
        let ref: string | undefined
        const sepIdx = args.indexOf('--')
        const headArgs = sepIdx === -1 ? args : args.slice(0, sepIdx)
        const pathspecs = sepIdx === -1 ? [] : args.slice(sepIdx + 1)
        for (let k = 0; k < headArgs.length; k++) {
          const a = headArgs[k]!
          if (a === '-1') limit = 1
          else if (/^-\d+$/u.test(a)) limit = Number(a.slice(1))
          else if (a.startsWith('--max-count=')) limit = Number(a.slice('--max-count='.length))
          else if (a === '-n' && k + 1 < headArgs.length) limit = Number(headArgs[++k]!)
          else if (a.startsWith('--format=')) fmt = a.slice('--format='.length)
          else if (!a.startsWith('-')) ref = a
        }
        const startOid = resolveRef(repo, ref ?? 'HEAD')
        if (startOid === undefined) return fail(`fatal: bad default revision '${ref ?? 'HEAD'}'`, 128)
        const lines: string[] = []
        let cur: string | undefined = startOid
        while (cur !== undefined && lines.length < limit) {
          const commit = repo.objects.get(cur)
          if (commit?.type !== 'commit') break
          if (treeChangedUnder(repo, cur, commit.parents[0], pathspecs)) {
            lines.push(formatCommit(cur, commit, fmt))
          }
          cur = commit.parents[0]
        }
        return ok(lines.length === 0 ? '' : lines.join('\n') + '\n')
      }

      case 'show': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        let fmt: string | undefined
        const pos: string[] = []
        for (const a of args) {
          if (a.startsWith('--format=')) fmt = a.slice('--format='.length)
          else if (a === '-s' || a === '--no-patch') continue
          else if (!a.startsWith('-')) pos.push(a)
        }
        const spec = pos[0]
        if (spec === undefined) return fail('fatal: missing object', 128)
        const colon = spec.indexOf(':')
        if (colon !== -1 && fmt === undefined) {
          const refPart = spec.slice(0, colon)
          const filePart = spec.slice(colon + 1)
          const oid = resolveRef(repo, refPart)
          if (oid === undefined) return fail(`fatal: invalid object name '${refPart}'`, 128)
          const commit = repo.objects.get(oid)
          if (commit?.type !== 'commit') return fail(`fatal: '${refPart}' is not a commit`, 128)
          const entry = resolveTreePath(repo, commit.tree, filePart)
          if (entry === undefined) return fail(`fatal: path '${filePart}' does not exist in '${refPart}'`, 128)
          const obj = repo.objects.get(entry.oid)
          if (obj?.type !== 'blob') return fail(`fatal: '${filePart}' is not a blob`, 128)
          return ok(obj.data.toString('utf8'))
        }
        const oid = resolveRef(repo, spec)
        if (oid === undefined) return fail(`fatal: bad revision '${spec}'`, 128)
        const commit = repo.objects.get(oid)
        if (commit?.type !== 'commit') return fail(`fatal: '${spec}' is not a commit`, 128)
        return ok(formatCommit(oid, commit, fmt ?? '%H') + '\n')
      }

      case 'ls-tree': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        const ref = args.find(a => !a.startsWith('-'))
        if (ref === undefined) return fail('fatal: missing tree-ish', 128)
        const oid = resolveRef(repo, ref)
        if (oid === undefined) return fail(`fatal: not a valid object name ${ref}`, 128)
        const commit = repo.objects.get(oid)
        const treeOid = commit?.type === 'commit' ? commit.tree : oid
        const flat = flattenTree(repo, treeOid)
        const names = [...flat.keys()].sort()
        return ok(names.length === 0 ? '' : names.join('\n') + '\n')
      }

      case 'branch': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        const listIdx = args.indexOf('--list')
        const pattern = listIdx === -1 ? undefined : args[listIdx + 1]
        const names = [...repo.refs.keys()]
          .filter(r => r.startsWith('refs/heads/'))
          .map(r => r.slice('refs/heads/'.length))
          .filter(n => pattern === undefined || n === pattern)
          .sort()
        return ok(names.length === 0 ? '' : names.join('\n') + '\n')
      }

      case 'count-objects': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        let looseBytes = 0
        for (const oid of repo.looseObjects) {
          const obj = repo.objects.get(oid)
          if (obj !== undefined) looseBytes += objSize(obj)
        }
        let packedBytes = 0
        for (const oid of repo.packedObjects) {
          const obj = repo.objects.get(oid)
          if (obj !== undefined) packedBytes += objSize(obj)
        }
        const inPack = repo.packedObjects.size
        const packs = inPack > 0 ? 1 : 0
        const kb = (b: number) => Math.ceil(b / 1024)
        return ok(
          `count: ${repo.looseObjects.size}\n` +
          `size: ${kb(looseBytes)}\n` +
          `in-pack: ${inPack}\n` +
          `packs: ${packs}\n` +
          `size-pack: ${kb(packedBytes)}\n` +
          `prune-packable: 0\n` +
          `garbage: 0\n` +
          `size-garbage: 0\n`,
        )
      }

      case 'repack':
      case 'gc': {
        const repo = findRepo(cwd)
        if (repo === undefined) return fail('fatal: not a git repository', 128)
        for (const oid of repo.looseObjects) repo.packedObjects.add(oid)
        repo.looseObjects.clear()
        if (repo.packedObjects.size > 0) {
          const packDir = join(repo.gitDir, 'objects', 'pack')
          mkdirSync(packDir, { recursive: true })
          const packName = `pack-${'0'.repeat(40)}`
          if (!existsSync(join(packDir, `${packName}.pack`))) {
            writeFileSync(join(packDir, `${packName}.pack`), Buffer.from('PACK\0\0\0\x02\0\0\0\0'))
            writeFileSync(join(packDir, `${packName}.idx`), Buffer.alloc(16))
          }
        }
        return ok()
      }

      default:
        return fail(`git: '${sub}' is not implemented in in-memory git helper`, 1)
    }
  }

  const runner: ProcessRunner = async (command, args, options) => {
    if (options.signal?.aborted === true) {
      throw new Error(`${options.label ?? 'git'} command aborted: ${String(options.signal.reason ?? 'cancelled')}`)
    }
    if (command !== 'git') {
      throw new Error(`in-memory git runner received unexpected command: ${command}`)
    }
    return execute(args, options)
  }

  return {
    runner,
    async git(args, cwd, env) {
      const result = await runner('git', args, { timeoutMs: 60_000, cwd, env, label: 'git' })
      if (result.exitCode !== 0) throw new Error('git ' + args.join(' ') + ': ' + result.stderr)
      return result.stdout
    },
    setPreReceiveHook(remotePath, hook) {
      const key = normPath(remotePath)
      if (hook === undefined) preReceiveHooks.delete(key)
      else preReceiveHooks.set(key, hook)
    },
    reset() {
      reposByGitDir.clear()
      reposByWorkTree.clear()
      preReceiveHooks.clear()
    },
  }
}
