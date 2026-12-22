import { creationChoices, validateCreationConfig } from './creation-roots.ts'
import type { SkillCreationConfig } from './contracts.ts'
import { inQuotaDay, quota, retainedBudget, type BudgetEntry } from './auto-adoption-budget.ts'
import { triageSuggestion } from './triage.ts'
import type { AutoAdoptionReservation } from './contracts.ts'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { withMemoryStorageLock } from 'dsh-mnemon/extension-sdk'
import {
  SKILL_ROOT_KINDS, SKILL_ROOT_RANK, skillCaseSignature, skillDraftSignature, compareAutomaticSkillRuns, type AutoAdoptionEvent, type AutomaticAdoption, type DraftExpectation,
  type BacktestRun, type CaseResult, type CatalogView, type DraftPreferencesView, type DraftView, type EvalCase, type EvidencePack, type EvidenceReference, type ModelRoute, type SuggestionView,
  type MarketEntry, type MarketInstall, type MarketInstallState, type MarketItem, type MarketPreview, type MarketRegistry, type MarketRegistryFile, type MarketSearchResult,
  type MarketSourceKind, type MarketView, type ReviewRecordInput, type ReviewRecordResult, type RunTarget, type SkillCatalog, type SkillDocument,
  type SkillDraft, type SkillDraftFileChange, type SkillMergePreview, type SkillMergeResult, type SkillOrigin, type SkillRenamePreview, type SkillRenameResult,
  type SkillResolution, type SkillResourceFile, type SkillRootKind, type SkillSuggestion, type SkillSummary, type SkillVersion, type SkillVersionReason, type SkillsOverview,
  type Trajectory, type TrajectorySummary, type TrashEntry, type TrashRestoreInput, type TrashRestorePreview,
} from './contracts.ts'
import { activeSkill, catalogFingerprint, findSkill, linkedSkill, readCatalog, readSkillDocument, requireNoDiscoveryLinks, requireWritableRoot, requireWritableSkill, rootPath, sha256, type SkillRootOptions } from './catalog.ts'
import { snapshotResourcePreview, snapshotBundleFiles, snapshotScope, draftBundleSnapshots, changedBundleSnapshot, restoreBundleFiles, applyBundleFileChanges, extractConcreteBundleReferences, prepareDraftFileChanges, readBundleResourceState } from './bundle-files.ts'
import { legacySuggestionWorkspace, sameSuggestionSkill, skillOrigin, validOrigin } from './identity.ts'
import { isSkillName, repairSkillFrontmatter, setFrontmatterKey, skillTemplate, validateSkillContent, withInvocation } from './frontmatter.ts'
import { admitReview, expireSuggestions, OPEN_STATUSES, policyFrom, similarCase, trajectorySummary } from './policy.ts'
import { entryExists, keyDirectory, MAX_CASES_PER_SKILL, MAX_VERSIONS_PER_SKILL, SkillsStore, writeFileAtomic, type SkillBundleSnapshot, type EvalsFile, type LedgerFile, type RegistryRecord } from './store.ts'
import {
  bundledOfficialRegistry, defaultFetcher, fetchSkillDocument, fetchSkillFiles, indexedParts, inspectSkillFiles, isDiscoveryIndex, isPluginMarketplace, loadDiscovery,
  loadJson, loadRegistry, loadRepository, marketBudgetViolations, marketplaceRepository, OFFICIAL_REGISTRY_ID, OFFICIAL_REGISTRY_URL, parseDiscovery, parseRegistry, REGISTRY_REFRESH_MS,
  registryId, resolveIndexed, searchSkillsSh, skillMeta, SKILLS_SH_ID, SKILLS_SH_URL, skillsShAudits, skillsShSnapshot, type Fetcher, type SkillFile,
} from './market.ts'
import { detectSource, parseGithub } from './source-kind.ts'

const RUN_STALE_MS = 45 * 60 * 1000

export interface CaseInput {
  id?: string
  skillName: string
  title: string
  prompt: string
  context?: string
  requiresVision?: boolean
  checks: Array<{ id?: string; text: string; must: boolean }>
  enabled?: boolean
}

function clip(value: string, maximum: number): string {
  const text = value.trim()
  return text.length <= maximum ? text : text.slice(0, maximum - 1) + '…'
}

function mergeCaseKey(entry: EvalCase): string {
  return JSON.stringify([entry.title, entry.prompt, entry.context ?? '', entry.enabled, entry.requiresVision === true,
    entry.checks.map(check => [check.text, check.must])])
}

function bundleTextMap(files: readonly SkillResourceFile[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const file of files) if (file.content !== undefined) out[file.path] = file.content
  return out
}

function toResourceList(map: Record<string, string>): Array<{ path: string; content: string }> {
  return Object.keys(map).sort((a, b) => a.localeCompare(b)).map(path => ({ path, content: map[path]! }))
}

function staleRun(run: BacktestRun, now: number): BacktestRun {
  return run.status === 'running' && now - Date.parse(run.startedAt) > RUN_STALE_MS ? { ...run, status: 'interrupted' } : run
}

function runScore(results: readonly CaseResult[]): { passRate?: number; score?: number; errors: number } {
  const graded = results.filter(result => result.verdict !== 'error')
  const errors = results.length - graded.length
  if (graded.length === 0) return { errors }
  return {
    passRate: graded.filter(result => result.verdict === 'pass').length / graded.length,
    score: graded.reduce((sum, result) => sum + result.score, 0) / graded.length,
    errors,
  }
}

export class SkillsService {
  readonly store: SkillsStore
  private scopedCatalogCache: Map<string, SkillCatalog> | undefined
  private readonly creation: SkillCreationConfig | undefined

  constructor(dataDir: string, private readonly roots: Omit<SkillRootOptions, 'workspace'> & { skillRoots?: SkillCreationConfig } = {}, private readonly clock: () => Date = () => new Date(), private readonly fetcher: Fetcher = defaultFetcher) {
    this.creation = validateCreationConfig(roots.skillRoots)
    this.store = new SkillsStore(join(dataDir, 'skills'))
  }

  private defaultRoot(workspace: string | undefined): SkillRootKind {
    return this.creation === undefined ? 'user-dsh' : creationChoices(this.creation, this.catalog(workspace)).default
  }

  private options(workspace: string | undefined): SkillRootOptions {
    const customRoot = this.creation?.customRoot ?? this.roots.customRoot
    return { ...this.roots, ...(customRoot === undefined ? {} : { customRoot }), ...(workspace === undefined ? {} : { workspace }) }
  }

  private withCatalog<T>(operation: () => T): T {
    if (this.scopedCatalogCache !== undefined) return operation()
    this.scopedCatalogCache = new Map()
    try {
      return operation()
    } finally {
      this.scopedCatalogCache = undefined
    }
  }

  private invalidateCatalog(): void {
    this.scopedCatalogCache?.clear()
  }

  private writeSkillFile(path: string, content: string): void {
    writeFileAtomic(path, content)
    this.invalidateCatalog()
  }

  private write<T>(operation: () => T): Promise<T> {
    return withMemoryStorageLock(this.store.directory, () => this.withCatalog(operation))
  }

  revision(workspace: string | undefined): string {
    return 'skills:' + sha256(`${this.store.fingerprint()}#${catalogFingerprint(this.options(workspace))}`).slice(0, 32)
  }

  catalog(workspace: string | undefined): SkillCatalog {
    const options = this.options(workspace)
    const cache = this.scopedCatalogCache
    if (cache === undefined) return readCatalog(options)
    const normalizedWorkspace = workspace === undefined || workspace.trim() === '' ? '' : workspace
    const key = `${normalizedWorkspace}\0${options.dshHome ?? process.env.DSH_HOME ?? ''}\0${options.agentsHome ?? process.env.DSH_AGENTS_HOME ?? ''}\0${options.customRoot ?? ''}\0${options.allowLinkedUpdates === true}`
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    const loaded = readCatalog(options)
    cache.set(key, loaded)
    return loaded
  }

  private original(key: string | undefined, origin: SkillOrigin | undefined, legacyWorkspace?: string): { resolution: SkillResolution; skill?: SkillSummary; origin?: SkillOrigin } {
    if (key === undefined || (origin !== undefined && !validOrigin(key, origin))
      || (key.startsWith('project-') && origin === undefined && legacyWorkspace === undefined)) return { resolution: 'origin-unavailable' }
    const catalog = this.catalog(origin?.workspace ?? legacyWorkspace)
    const skill = catalog.skills.find(candidate => candidate.key === key && (origin === undefined || resolve(candidate.path) === resolve(origin.path)))
    return skill === undefined ? { resolution: 'missing' } : { resolution: 'available', skill, origin: skillOrigin(catalog, skill) }
  }

  private suggestionOriginal(ledger: LedgerFile, suggestion: SkillSuggestion) {
    return this.original(suggestion.skillKey, suggestion.origin, suggestion.origin === undefined ? legacySuggestionWorkspace(ledger, suggestion) : undefined)
  }

  private draftOriginal(ledger: LedgerFile, draft: SkillDraft) {
    if (draft.origin !== undefined) return this.original(draft.baseKey, draft.origin)
    const suggestion = ledger.suggestions.find(candidate => candidate.id === draft.suggestionId && candidate.skillKey === draft.baseKey)
    return suggestion === undefined ? this.original(draft.baseKey, undefined) : this.suggestionOriginal(ledger, suggestion)
  }

  private requireOriginal(original: { resolution: SkillResolution; skill?: SkillSummary; origin?: SkillOrigin }): SkillSummary {
    if (original.skill !== undefined) return original.skill
    throw new Error(original.resolution === 'origin-unavailable'
      ? 'The original workspace was not recorded reliably. Open the skill in its original workspace and generate a new draft; the existing draft and evidence are kept.'
      : 'The original skill file was deleted, moved, or cannot be read. Restore it or open the skill at its new location and generate a new draft.')
  }

  catalogView(workspace: string | undefined): CatalogView {
    const catalog = this.catalog(workspace)
    const ledger = this.store.ledger()
    const evals = this.store.evals()
    expireSuggestions(ledger, this.clock())
    const activeByName = new Map<string, SkillSummary>()
    for (const skill of catalog.skills) {
      if (skill.shadowedBy === undefined) activeByName.set(skill.name, skill)
    }
    const openCountBySkill = new Map<string, number>()
    for (const suggestion of ledger.suggestions) {
      if (OPEN_STATUSES.has(suggestion.status)) {
        openCountBySkill.set(suggestion.skillName, (openCountBySkill.get(suggestion.skillName) ?? 0) + 1)
      }
    }
    const enabledCasesBySkill = new Map<string, number>()
    for (const entry of evals.cases) {
      if (entry.enabled) {
        enabledCasesBySkill.set(entry.skillName, (enabledCasesBySkill.get(entry.skillName) ?? 0) + 1)
      }
    }
    const lastRunBySkill = new Map<string, BacktestRun>()
    for (const run of evals.runs) {
      if (run.status !== 'completed' || run.target.kind !== 'current' || lastRunBySkill.has(run.skillName)) continue
      const loaded = activeByName.get(run.skillName)
      if (run.target.hash === loaded?.hash) lastRunBySkill.set(run.skillName, run)
    }
    const stats: CatalogView['stats'] = {}
    for (const skill of catalog.skills) {
      if (stats[skill.name] !== undefined) continue
      const last = lastRunBySkill.get(skill.name)
      stats[skill.name] = {
        open: openCountBySkill.get(skill.name) ?? 0,
        cases: enabledCasesBySkill.get(skill.name) ?? 0,
        ...(last?.passRate === undefined ? {} : { lastPassRate: last.passRate }),
        ...(last?.score === undefined ? {} : { lastScore: last.score }),
        ...(last?.finishedAt === undefined ? {} : { lastRunAt: last.finishedAt }),
      }
    }
    return { ...catalog, stats, ...(this.creation === undefined ? {} : { creation: creationChoices(this.creation, catalog) }) }
  }

  overview(workspace: string | undefined): SkillsOverview {
    const now = this.clock()
    const nowMs = now.getTime()
    const ledger = this.store.ledger()
    const evals = this.store.evals()
    expireSuggestions(ledger, now)
    const catalog = this.catalog(workspace)
    const attention: SkillsOverview['attention'] = []
    let pendingCount = 0
    let draftingCount = 0
    for (const suggestion of ledger.suggestions) {
      if (suggestion.status === 'pending') {
        pendingCount += 1
        attention.push({ kind: 'suggestion', id: suggestion.id, skillName: suggestion.skillName, title: suggestion.summary, at: suggestion.updatedAt })
      } else if (suggestion.status === 'drafting') {
        draftingCount += 1
      }
    }
    let readyDraftCount = 0
    for (const draft of ledger.drafts) {
      if (draft.status === 'ready') {
        readyDraftCount += 1
        attention.push({ kind: 'draft', id: draft.id, skillName: draft.skillName, title: draft.notes || draft.skillName, at: draft.updatedAt })
      }
    }
    let runsRunning = 0
    const topRunsBySkill = new Map<string, BacktestRun[]>()
    for (const run of evals.runs) {
      if (staleRun(run, nowMs).status === 'running') runsRunning += 1
      if (run.status === 'completed' && run.target.kind === 'current' && run.score !== undefined) {
        const pair = topRunsBySkill.get(run.skillName)
        if (pair === undefined) topRunsBySkill.set(run.skillName, [run])
        else if (pair.length < 2) pair.push(run)
      }
    }
    for (const [name, pair] of topRunsBySkill) {
      const [latest, previous] = pair
      if (latest !== undefined && previous !== undefined && latest.score! < previous.score! - 0.05) {
        attention.push({ kind: 'regression', id: latest.id, skillName: name, title: `${Math.round(previous.score! * 100)} → ${Math.round(latest.score! * 100)}`, at: latest.finishedAt ?? latest.startedAt })
      }
    }
    const sortedAttention = attention
      .map(item => ({ item, atMs: Date.parse(item.at) }))
      .sort((a, b) => b.atMs - a.atMs)
      .slice(0, 20)
      .map(entry => entry.item)
    let enabledCases = 0
    for (const entry of evals.cases) if (entry.enabled) enabledCases += 1
    const skillNames = new Set<string>()
    for (const skill of catalog.skills) skillNames.add(skill.name)
    return {
      counts: {
        skills: skillNames.size,
        pending: pendingCount,
        drafting: draftingCount,
        drafts: readyDraftCount,
        trajectories: ledger.trajectories.length,
        cases: enabledCases,
        runsRunning,
        trash: this.store.trashEntries().length,
      },
      ...(ledger.reviews[0] === undefined ? {} : { lastReviewAt: ledger.reviews[0].at }),
      attention: sortedAttention,
      reviews: ledger.reviews.slice(0, 20),
    }
  }

  skill(workspace: string | undefined, key: string): SkillDocument & { versions: SkillVersion[] } {
    const summary = findSkill(this.catalog(workspace), key)
    return { ...readSkillDocument(summary), versions: this.versions(key) }
  }

  versions(key: string): SkillVersion[] {
    return this.store.ledger().versions.filter(version => version.skillKey === key)
  }

  version(key: string, id: string): { version: SkillVersion; content: string } {
    const version = this.versions(key).find(candidate => candidate.id === id)
    if (version === undefined) throw new Error('version not found: ' + id)
    return { version, content: this.store.versionContent(version) }
  }

  suggestions(statuses?: readonly string[]): SkillSuggestion[] {
    const ledger = this.store.ledger()
    expireSuggestions(ledger, this.clock())
    const statusSet = statuses === undefined || statuses.length === 0 ? undefined : new Set(statuses)
    const filtered = statusSet === undefined
      ? ledger.suggestions
      : ledger.suggestions.filter(suggestion => statusSet.has(suggestion.status))
    if (filtered.length === 0) return []
    const trajectoriesById = new Map(ledger.trajectories.map(trajectory => [trajectory.id, trajectory]))
    return filtered.map(suggestion => ({ ...suggestion, triage: triageSuggestion(suggestion, trajectoriesById) }))
  }

  suggestion(workspace: string | undefined, id: string): SuggestionView {
    return this.withCatalog(() => {
      const ledger = this.store.ledger()
      expireSuggestions(ledger, this.clock())
      const suggestion = ledger.suggestions.find(candidate => candidate.id === id)
      if (suggestion === undefined) throw new Error('suggestion not found: ' + id)
      const original = suggestion.action === 'update' ? this.suggestionOriginal(ledger, suggestion) : undefined
      const catalog = this.catalog(workspace)
      const skill = original === undefined ? activeSkill(catalog, suggestion.skillName) : original.skill
      const draft = suggestion.draftId === undefined ? undefined : ledger.drafts.find(candidate => candidate.id === suggestion.draftId)
      const cited = new Set(suggestion.evidence.map(reference => reference.trajectoryId))
      return {
        suggestion: { ...suggestion, triage: triageSuggestion(suggestion, ledger.trajectories) },
        hashCurrent: suggestion.action === 'create' ? skill === undefined : skill !== undefined && skill.hash === suggestion.skillFileHash,
        ...(original === undefined ? {} : { resolution: original.resolution }),
        ...(skill === undefined ? {} : { skill: readSkillDocument(skill), skillInCatalog: catalog.skills.some(candidate => candidate.key === skill.key && candidate.path === skill.path) }),
        ...(draft === undefined ? {} : { draft }),
        trajectories: ledger.trajectories.filter(entry => cited.has(entry.id)),
      }
    })
  }

  aliases(): Record<string, string> {
    return { ...(this.store.ledger().aliases ?? {}) }
  }

  resolveSkillName(name: string, ledger?: LedgerFile): string {
    const aliases = (ledger ?? this.store.ledger()).aliases
    if (aliases === undefined) return name
    let current = name
    for (let step = 0; step < 16; step += 1) {
      const next = Object.hasOwn(aliases, current) ? aliases[current] : undefined
      if (next === undefined || next === current) break
      current = next
    }
    return current
  }

  private recordAlias(ledger: LedgerFile, fromName: string, toName: string): void {
    const aliases = { ...(ledger.aliases ?? {}) }
    for (const [alias, target] of Object.entries(aliases)) {
      if (target === fromName) {
        if (alias === toName) delete aliases[alias]
        else aliases[alias] = toName
      }
    }
    delete aliases[toName]
    if (fromName !== toName) aliases[fromName] = toName
    ledger.aliases = aliases
  }

  private clearAlias(ledger: LedgerFile, name: string): void {
    if (ledger.aliases !== undefined && Object.hasOwn(ledger.aliases, name)) {
      delete ledger.aliases[name]
    }
  }

  trajectories(filter: { skill?: string; signal?: string; sessionId?: string } = {}): TrajectorySummary[] {
    const ledger = this.store.ledger()
    const resolvedSkill = filter.skill === undefined ? undefined : this.resolveSkillName(filter.skill, ledger)
    const names = filter.skill === undefined ? undefined : new Set([filter.skill, resolvedSkill!])
    const skillSuggestionIds = names === undefined
      ? undefined
      : new Set(ledger.suggestions.filter(suggestion => names.has(suggestion.skillName)).map(suggestion => suggestion.id))
    return ledger.trajectories.filter(entry => (names === undefined || entry.stats.skills.some(name => names.has(name)) || entry.suggestionIds.some(id => skillSuggestionIds!.has(id)))
      && (filter.signal === undefined || entry.signals.includes(filter.signal as never))
      && (filter.sessionId === undefined || entry.sessionId === filter.sessionId))
  }

  trajectory(id: string): Trajectory {
    return this.store.trajectory(id)
  }

  cases(skillName?: string): EvalCase[] {
    const cases = this.store.evals().cases
    if (skillName === undefined) return cases
    const resolved = this.resolveSkillName(skillName)
    return cases.filter(entry => entry.skillName === resolved)
  }

  runs(skillName?: string): BacktestRun[] {
    const now = this.clock().getTime()
    const resolved = skillName === undefined ? undefined : this.resolveSkillName(skillName)
    return this.store.evals().runs.filter(run => resolved === undefined || run.skillName === resolved).map(run => staleRun(run, now))
  }

  run(id: string): BacktestRun {
    const run = this.store.evals().runs.find(candidate => candidate.id === id)
    if (run === undefined) throw new Error('run not found: ' + id)
    return staleRun(run, this.clock().getTime())
  }

  drafts(filter: { suggestionId?: string; skill?: string; path?: string } = {}): SkillDraft[] {
    return this.withCatalog(() => {
      const ledger = this.store.ledger()
      const resolvedSkill = filter.skill === undefined ? undefined : this.resolveSkillName(filter.skill, ledger)
      return ledger.drafts.filter(draft => (filter.suggestionId === undefined || draft.suggestionId === filter.suggestionId)
        && (resolvedSkill === undefined || draft.skillName === resolvedSkill)
        && (filter.path === undefined || this.draftOriginal(ledger, draft).skill?.path === filter.path))
    })
  }

  draft(workspace: string | undefined, id: string): DraftView {
    return this.withCatalog(() => {
      const ledger = this.store.ledger()
      const draft = ledger.drafts.find(candidate => candidate.id === id)
      if (draft === undefined) throw new Error('draft not found: ' + id)
      const original = draft.action === 'update' ? this.draftOriginal(ledger, draft) : undefined
      const base = original?.skill
      const baseDoc = base === undefined ? undefined : readSkillDocument(base)
      let fileConflict = false
      const baseFileContents: Record<string, string> = {}
      if (draft.action === 'update' && base !== undefined) {
        for (const [relPath, expectedHash] of Object.entries(draft.baseFileHashes ?? {})) {
          if (base.layout !== 'bundle') { fileConflict = true; break }
          try {
            const state = readBundleResourceState(dirname(base.path), relPath)
            if (state.hash !== expectedHash) { fileConflict = true }
            if (state.content !== undefined) baseFileContents[relPath] = state.content
          } catch { fileConflict = true }
        }
        for (const file of draft.files ?? []) {
          if (base.layout === 'bundle' && baseFileContents[file.path] === undefined) {
            try {
              const state = readBundleResourceState(dirname(base.path), file.path)
              if (state.content !== undefined) baseFileContents[file.path] = state.content
            } catch { }
          }
        }
      }
      const conflict = draft.action === 'update'
        ? base !== undefined && (base.hash !== draft.baseHash || fileConflict) ? 'base-changed' as const : undefined
        : activeSkill(this.catalog(workspace), draft.skillName) !== undefined ? 'target-exists' as const : undefined
      const now = this.clock().getTime()
      const evals = draft.runIds.length === 0 ? undefined : this.store.evals()
      const runs = evals === undefined ? [] : draft.runIds.flatMap(runId => {
        const run = evals.runs.find(candidate => candidate.id === runId)
        return run === undefined ? [] : [staleRun(run, now)]
      })
      return {
        draft,
        ...(conflict === undefined ? {} : { conflict }),
        ...(original === undefined ? {} : { resolution: original.resolution }),
        ...(baseDoc === undefined ? {} : { base: baseDoc }),
        ...(Object.keys(baseFileContents).length === 0 ? {} : { baseFileContents }),
        runs,
      }
    })
  }

  reviews(filter: { sessionId?: string; limit?: number } = {}): LedgerFile['reviews'] {
    const reviews = this.store.ledger().reviews
    return (filter.sessionId === undefined ? reviews : reviews.filter(review => review.sessionId === filter.sessionId)).slice(0, Math.max(1, Math.min(200, filter.limit ?? 50)))
  }

  evidencePack(workspace: string | undefined, input: { suggestionId?: string; draftId?: string; skill?: string; action?: 'create' | 'update' }): EvidencePack {
    return this.withCatalog(() => {
      const ledger = this.store.ledger()
      const evals = this.store.evals()
      const catalog = this.catalog(workspace)
      const prior = input.draftId === undefined ? undefined : ledger.drafts.find(candidate => candidate.id === input.draftId)
      if (input.draftId !== undefined && prior === undefined) throw new Error('draft not found: ' + input.draftId)
      if (prior !== undefined && input.suggestionId !== undefined && prior.suggestionId !== input.suggestionId) throw new Error('draft is for another suggestion')
      const suggestion = input.suggestionId === undefined ? undefined : ledger.suggestions.find(candidate => candidate.id === input.suggestionId)
      if (input.suggestionId !== undefined && suggestion === undefined) throw new Error('suggestion not found: ' + input.suggestionId)
      const rawSkillName = prior?.skillName ?? suggestion?.skillName ?? input.skill
      const skillName = rawSkillName === undefined ? undefined : activeSkill(catalog, rawSkillName) !== undefined ? rawSkillName : this.resolveSkillName(rawSkillName, ledger)
      if (skillName === undefined || !isSkillName(skillName)) throw new Error('a skill name or a suggestion is required')
      const loaded = prior?.action === 'update' ? this.requireOriginal(this.draftOriginal(ledger, prior))
        : suggestion?.action === 'update' ? this.requireOriginal(this.suggestionOriginal(ledger, suggestion)) : activeSkill(catalog, skillName)
      const action = loaded === undefined ? 'create' : 'update'
      let references = suggestion?.evidence
      if (references === undefined) {
        const skillSuggestionIds = new Set(ledger.suggestions.filter(candidate => candidate.skillName === skillName).map(candidate => candidate.id))
        references = ledger.trajectories
          .filter(entry => entry.stats.skills.includes(skillName) || entry.suggestionIds.some(id => skillSuggestionIds.has(id)))
          .slice(0, 3)
          .map(entry => ({ trajectoryId: entry.id, steps: [] as number[] }))
      }
      const excerpts: EvidencePack['excerpts'] = []
      for (const reference of references.slice(-4)) {
        let trajectory: Trajectory
        try { trajectory = this.store.trajectory(reference.trajectoryId, ledger) } catch { continue }
        const wanted = new Set(reference.steps)
        const keep = wanted.size === 0 ? trajectory.steps : trajectory.steps.filter(step => [...wanted].some(index => Math.abs(index - step.index) <= 1))
        excerpts.push({
          trajectoryId: trajectory.id,
          ...(trajectory.sessionTitle === undefined ? {} : { sessionTitle: trajectory.sessionTitle }),
          steps: keep.slice(0, 60),
          annotations: trajectory.annotations.filter(annotation => keep.some(step => step.index === annotation.step)),
        })
      }
      const cases = evals.cases.filter(entry => entry.skillName === skillName && entry.enabled)
      const lastRun = loaded === undefined ? undefined : evals.runs.find(run => run.skillName === skillName && run.status === 'completed' && run.target.kind === 'current' && run.target.hash === loaded.hash)
      return {
        skillName,
        action,
        ...(suggestion === undefined ? {} : { suggestion }),
        ...(loaded === undefined ? {} : { skill: readSkillDocument(loaded) }),
        excerpts,
        cases,
        ...(lastRun === undefined ? {} : { lastRun }),
        catalog: catalog.skills.filter(skill => skill.shadowedBy === undefined).slice(0, 80).map(skill => ({ name: skill.name, description: clip(skill.description, 200), root: skill.root })),
        drafts: ledger.drafts.filter(draft => draft.skillName === skillName
          && (loaded === undefined ? draft.action === 'create' : this.draftOriginal(ledger, draft).skill?.path === loaded.path)).slice(0, 3),
      }
    })
  }

  private recordVersion(
    ledger: LedgerFile,
    skillKey: string,
    content: string,
    reason: SkillVersionReason,
    previous: string | undefined,
    links: { suggestionId?: string; draftId?: string; note?: string } = {},
    bundles?: { previous?: SkillBundleSnapshot; current?: SkillBundleSnapshot },
  ): SkillVersion {
    const now = this.clock()
    const existing = ledger.versions.filter(version => version.skillKey === skillKey)
    const make = (body: string, why: SkillVersionReason, extra: typeof links, offset: number, bundleFiles?: SkillBundleSnapshot): SkillVersion => {
      const hash = sha256(body)
      const baseId = `${(now.getTime() + offset).toString(36)}-${hash.slice(0, 8)}`
      let id = baseId
      let suffix = 1
      while (existing.some(entry => entry.id === id)) id = `${baseId}-${suffix++}`
      const version: SkillVersion = {
        id, skillKey, hash, bytes: Buffer.byteLength(body, 'utf8'), reason: why,
        createdAt: new Date(now.getTime() + offset).toISOString(), ...extra,
      }
      this.store.saveVersionContent(version, body)
      if (bundleFiles !== undefined) this.store.saveVersionResources(version, bundleFiles)
      ledger.versions.unshift(version)
      return version
    }
    if (previous !== undefined && (bundles?.previous !== undefined || (existing.length === 0 && sha256(previous) !== sha256(content)))) {
      make(previous, existing.length === 0 ? 'original' : 'edit', {}, 0, bundles?.previous)
    }
    const version = make(content, reason, links, 1, bundles?.current)
    const forSkill = ledger.versions.filter(candidate => candidate.skillKey === skillKey)
    if (reason !== 'rename' && reason !== 'merge' && forSkill.length > MAX_VERSIONS_PER_SKILL) {
      const removable = forSkill.filter(candidate => candidate.reason !== 'original').slice(MAX_VERSIONS_PER_SKILL - 1)
      for (const old of removable) this.store.deleteVersionContent(old)
      ledger.versions = ledger.versions.filter(candidate => !removable.includes(candidate))
    }
    return version
  }

  private requireHash(skill: SkillSummary, expectedHash: string | undefined): string {
    const current = readFileSync(skill.path, 'utf8')
    if (expectedHash === undefined || sha256(current) !== expectedHash) throw new Error(`${skill.name} changed since it was read; reload it and try again`)
    return current
  }

  private linkCustomSkill(catalog: SkillCatalog, root: SkillRootKind, directory: string, name: string): void {
    if (root !== 'custom' || this.creation?.customLinks === undefined || this.creation.customLinks.length === 0) return
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    for (const targetKind of this.creation.customLinks) {
      const targetRoot = catalog.roots.find(entry => entry.kind === targetKind)
      if (targetRoot === undefined) continue
      try {
        if (existsSync(targetRoot.path) && lstatSync(targetRoot.path).isSymbolicLink()) continue
        const linkPath = join(targetRoot.path, name)
        if (entryExists(linkPath) || entryExists(linkPath + '.md')) continue
        mkdirSync(targetRoot.path, { recursive: true })
        symlinkSync(directory, linkPath, linkType)
      } catch {
        continue
      }
    }
    this.invalidateCatalog()
  }

  createSkill(workspace: string | undefined, input: { name: string; description: string; root?: SkillRootKind; content?: string }): Promise<SkillSummary> {
    return this.write(() => {
      if (!isSkillName(input.name)) throw new Error('a skill name uses lowercase letters, digits and single hyphens (max 64)')
      const catalog = this.catalog(workspace)
      const root = input.root ?? this.defaultRoot(workspace)
      if (!SKILL_ROOT_KINDS.includes(root)) throw new Error('unknown skill root: ' + root)
      requireWritableRoot(rootPath(catalog, root))
      const directory = join(rootPath(catalog, root), input.name)
      if (catalog.skills.some(skill => skill.root === root && skill.name === input.name) || existsSync(directory) || existsSync(directory + '.md')) throw new Error(`${input.name} already exists in this root`)
      const content = input.content?.trim() ? input.content : skillTemplate(input.name, input.description)
      validateSkillContent(content, input.name)
      this.writeSkillFile(join(directory, 'SKILL.md'), content)
      this.linkCustomSkill(catalog, root, directory, input.name)
      const ledger = this.store.ledger()
      this.clearAlias(ledger, input.name)
      this.recordVersion(ledger, `${root}:${input.name}`, content, 'create', undefined)
      this.store.saveLedger(ledger)
      return findSkill(this.catalog(workspace), `${root}:${input.name}`)
    })
  }

  private planRename(workspace: string | undefined, input: { key: string; newName: string }) {
    const newName = input.newName.trim()
    if (!isSkillName(newName)) throw new Error('a skill name uses lowercase letters, digits and single hyphens (max 64)')
    const catalog = this.catalog(workspace)
    const skill = findSkill(catalog, input.key)
    if (linkedSkill(skill.rootPath, skill.path)) throw new Error('Linked skills cannot be renamed; rename the original skill in its source repository or use a local copy.')
    if (skill.readOnly === true) throw new Error('Read-only skills cannot be renamed.')
    requireWritableRoot(skill.rootPath)
    requireNoDiscoveryLinks(catalog, skill)
    if (newName === skill.name) throw new Error('Choose a different name; this skill already has the same name.')
    const toEntry = skill.layout === 'bundle' ? join(skill.rootPath, newName) : join(skill.rootPath, `${newName}.md`)
    const toPath = skill.layout === 'bundle' ? join(toEntry, 'SKILL.md') : toEntry
    const fromEntry = skill.layout === 'bundle' ? dirname(skill.path) : skill.path
    if (catalog.skills.some(candidate => candidate.root === skill.root && candidate.name === newName)
      || entryExists(join(skill.rootPath, newName))
      || entryExists(join(skill.rootPath, `${newName}.md`))) {
      throw new Error(`${newName} already exists in this root`)
    }
    const ledger = this.store.ledger()
    const evals = this.store.evals()
    const preferences = this.store.preferences()
    const nowMs = this.clock().getTime()
    if (ledger.suggestions.some(suggestion => suggestion.status === 'drafting'
      && (suggestion.skillKey === skill.key || suggestion.skillName === skill.name || suggestion.skillName === newName))) {
      throw new Error('a draft is currently being written for this skill; wait for it to finish before renaming')
    }
    if (evals.runs.some(run => staleRun(run, nowMs).status === 'running'
      && (run.skillName === skill.name || run.skillName === newName || run.target.skillKey === skill.key))) {
      throw new Error('a backtest is currently running for this skill; wait for it to finish before renaming')
    }
    const toKey = `${skill.root}:${newName}`
    const otherSameNameExists = catalog.skills.some(candidate => candidate.key !== skill.key && candidate.name === skill.name)
    const versions = ledger.versions.filter(version => version.skillKey === skill.key)
    const suggestions = ledger.suggestions.filter(suggestion =>
      sameSuggestionSkill(ledger, suggestion, catalog, skill)
      || (!otherSameNameExists && suggestion.skillKey === undefined && suggestion.skillName === skill.name),
    )
    const drafts = ledger.drafts.filter(draft =>
      (draft.baseKey === skill.key && (draft.origin === undefined || resolve(draft.origin.path) === resolve(skill.path)))
      || (!otherSameNameExists && draft.action === 'create' && draft.skillName === skill.name),
    )
    const cases = otherSameNameExists ? [] : evals.cases.filter(entry => entry.skillName === skill.name)
    if (cases.length + evals.cases.filter(entry => entry.skillName === newName).length > MAX_CASES_PER_SKILL) {
      throw new Error(`a skill keeps at most ${MAX_CASES_PER_SKILL} cases`)
    }
    const runs = evals.runs.filter(run =>
      run.target.skillKey === skill.key || (!otherSameNameExists && run.skillName === skill.name),
    )
    const installs = ledger.installs.filter(install => install.skillKey === skill.key)
    const hasPreference = !otherSameNameExists && Object.hasOwn(preferences.skillRunModels, skill.name)
    const competing = catalog.skills.find(candidate => candidate.name === newName && candidate.root !== skill.root)
    const shadowWarning = competing === undefined
      ? undefined
      : SKILL_ROOT_RANK[competing.root] < SKILL_ROOT_RANK[skill.root]
        ? `${toKey} will be shadowed by ${competing.key}`
        : `${toKey} will shadow ${competing.key}`
    const preview: SkillRenamePreview = {
      fromKey: skill.key,
      toKey,
      fromName: skill.name,
      toName: newName,
      fromPath: skill.path,
      toPath,
      versionDirectory: { from: keyDirectory(skill.key), to: keyDirectory(toKey) },
      affected: {
        versions: versions.length,
        suggestions: suggestions.length,
        drafts: drafts.length,
        cases: cases.length,
        runs: runs.length,
        installs: installs.length,
        preferences: hasPreference ? 1 : 0,
      },
      ...(shadowWarning === undefined ? {} : { shadowWarning }),
    }
    return {
      catalog, skill, newName, toKey, fromEntry, toEntry, toPath, otherSameNameExists,
      ledger, evals, preferences, versions, suggestions, drafts, cases, runs, installs, hasPreference, preview,
    }
  }

  previewRenameSkill(workspace: string | undefined, input: { key: string; newName: string }): SkillRenamePreview {
    return this.withCatalog(() => this.planRename(workspace, input).preview)
  }

  renameSkill(workspace: string | undefined, input: { key: string; newName: string; expectedHash: string }): Promise<SkillRenameResult> {
    return this.write(() => {
      const plan = this.planRename(workspace, input)
      const { catalog, skill, newName, toKey, fromEntry, toEntry, toPath, otherSameNameExists, preview } = plan
      const previous = this.requireHash(skill, input.expectedHash)
      const oldHash = sha256(previous)
      const updatedContent = setFrontmatterKey(previous, 'name', newName)
      validateSkillContent(updatedContent, newName)
      const newHash = sha256(updatedContent)
      const priorVersions = new Set(plan.ledger.versions)
      const beforeEvals = structuredClone(plan.evals)
      const beforePreferences = structuredClone(plan.preferences)
      const ledger = plan.ledger
      const evals = plan.evals
      const preferences = plan.preferences
      const newOrigin: SkillOrigin = {
        path: toPath,
        ...(skill.root.startsWith('project-') && catalog.projectRoot !== undefined ? { workspace: catalog.projectRoot } : {}),
      }
      const rewrittenDraftContents = new Map<string, string>()
      for (const draft of plan.drafts) {
        if (draft.status !== 'ready') continue
        const rewritten = setFrontmatterKey(draft.content, 'name', newName)
        validateSkillContent(rewritten, newName)
        rewrittenDraftContents.set(draft.id, rewritten)
      }
      const nowIso = this.clock().toISOString()
      let movedOnDisk = false
      let wroteSkill = false
      let versionMigration: { rollback(): void } | undefined
      let savedEvals = false
      let savedPreferences = false
      try {
        moveInto(fromEntry, toEntry)
        movedOnDisk = true
        writeFileAtomic(toPath, updatedContent)
        wroteSkill = true
        this.invalidateCatalog()

        versionMigration = this.store.migrateVersionFiles(plan.versions, skill.key, toKey, plan.runs)
        for (const version of plan.versions) {
          version.archivedName ??= skill.name
          version.skillKey = toKey
        }
        for (const suggestion of plan.suggestions) {
          suggestion.skillName = newName
          if (suggestion.skillKey === skill.key) {
            suggestion.skillKey = toKey
            suggestion.origin = newOrigin
            if (suggestion.skillFileHash === oldHash) suggestion.skillFileHash = newHash
          }
          suggestion.updatedAt = nowIso
        }
        for (const draft of plan.drafts) {
          draft.skillName = newName
          if (draft.baseKey === skill.key) {
            draft.baseKey = toKey
            draft.origin = newOrigin
            if (draft.baseHash === oldHash) draft.baseHash = newHash
          }
          const rewritten = rewrittenDraftContents.get(draft.id)
          if (rewritten !== undefined) draft.content = rewritten
          draft.updatedAt = nowIso
        }
        for (const install of plan.installs) {
          install.skillKey = toKey
          install.name = newName
          if (install.hash === oldHash) install.hash = newHash
        }
        for (const entry of plan.cases) {
          entry.skillName = newName
          entry.updatedAt = nowIso
        }
        for (const run of plan.runs) {
          run.skillName = newName
          if (run.target.skillKey === skill.key) run.target.skillKey = toKey
        }
        if (plan.hasPreference) {
          if (!Object.hasOwn(preferences.skillRunModels, newName)) {
            preferences.skillRunModels[newName] = preferences.skillRunModels[skill.name]!
          }
          delete preferences.skillRunModels[skill.name]
        }
        if (!otherSameNameExists) this.recordAlias(ledger, skill.name, newName)
        else this.clearAlias(ledger, newName)

        this.recordVersion(ledger, toKey, updatedContent, 'rename', plan.versions.length === 0 ? previous : undefined, { note: skill.name })
        if (plan.versions.length === 0) {
          const original = ledger.versions.find(version => !priorVersions.has(version) && version.reason === 'original')
          if (original !== undefined) original.archivedName ??= skill.name
        }
        if (plan.cases.length > 0 || plan.runs.length > 0) {
          this.store.writeEvals(evals)
          savedEvals = true
        }
        if (plan.hasPreference) {
          this.store.savePreferences(preferences)
          savedPreferences = true
        }
        this.store.saveLedger(ledger)
      } catch (error) {
        if (savedPreferences) try { this.store.savePreferences(beforePreferences) } catch { }
        if (savedEvals) try { this.store.writeEvals(beforeEvals) } catch { }
        for (const version of ledger.versions) {
          if (!priorVersions.has(version)) try { this.store.deleteVersionContent(version) } catch { }
        }
        versionMigration?.rollback()
        if (wroteSkill) try { writeFileAtomic(toPath, previous) } catch { }
        if (movedOnDisk) try { moveInto(toEntry, fromEntry) } catch { }
        this.invalidateCatalog()
        throw error
      }
      return { skill: findSkill(this.catalog(workspace), toKey), preview }
    })
  }

  private planMerge(workspace: string | undefined, input: { targetKey: string; sourceKeys: readonly string[] }) {
    const sourceKeys = [...new Set(input.sourceKeys.map(key => key.trim()).filter(Boolean))]
    if (sourceKeys.length === 0) throw new Error('select at least one skill to merge')
    if (sourceKeys.length > 20) throw new Error('at most 20 skills can be merged at once')
    if (sourceKeys.includes(input.targetKey)) throw new Error('the survivor skill cannot also be in the absorbed list')
    const catalog = this.catalog(workspace)
    const target = findSkill(catalog, input.targetKey)
    const sources = sourceKeys.map(key => findSkill(catalog, key))
    const ledger = this.store.ledger()
    const evals = this.store.evals()
    const preferences = this.store.preferences()
    const nowMs = this.clock().getTime()
    const involved = [target, ...sources]
    const installedKeys = new Set(ledger.installs.map(install => install.skillKey))
    for (const item of involved) {
      if (linkedSkill(item.rootPath, item.path)) throw new Error(`Linked skill "${item.name}" cannot be merged; merge local skills only.`)
      if (item.readOnly === true) throw new Error(`Read-only skill "${item.name}" cannot be merged.`)
      requireWritableRoot(item.rootPath)
      if (item !== target) requireNoDiscoveryLinks(catalog, item)
      if (installedKeys.has(item.key)) {
        throw new Error(`Market-installed skill "${item.name}" cannot be merged; merge local skills only.`)
      }
    }
    const involvedKeys = new Set(involved.map(item => item.key))
    const involvedNames = new Set(involved.map(item => item.name))
    if (ledger.suggestions.some(suggestion => suggestion.status === 'drafting'
      && ((suggestion.skillKey !== undefined && involvedKeys.has(suggestion.skillKey)) || involvedNames.has(suggestion.skillName)))) {
      throw new Error('a draft is currently being written for one of the selected skills; wait for it to finish before merging')
    }
    if (evals.runs.some(run => staleRun(run, nowMs).status === 'running'
      && (involvedNames.has(run.skillName) || (run.target.skillKey !== undefined && involvedKeys.has(run.target.skillKey))))) {
      throw new Error('a backtest is currently running for one of the selected skills; wait for it to finish before merging')
    }
    const sourceKeySet = new Set(sourceKeys)
    const nonSourceNames = new Set<string>()
    for (const candidate of catalog.skills) {
      if (!sourceKeySet.has(candidate.key)) nonSourceNames.add(candidate.name)
    }
    const sourceNamesWithoutSurvivorCopy = new Set(
      sources
        .filter(source => !nonSourceNames.has(source.name))
        .map(source => source.name),
    )
    const versionsBySource = new Map<string, SkillVersion[]>()
    for (const source of sources) versionsBySource.set(source.key, [])
    let totalVersions = 0
    for (const version of ledger.versions) {
      const list = versionsBySource.get(version.skillKey)
      if (list !== undefined) {
        list.push(version)
        totalVersions += 1
      }
    }
    const targetOpen = ledger.suggestions.find(suggestion => OPEN_STATUSES.has(suggestion.status) && sameSuggestionSkill(ledger, suggestion, catalog, target))
    const sourceSuggestions = ledger.suggestions.filter(suggestion =>
      sources.some(source => sameSuggestionSkill(ledger, suggestion, catalog, source))
      || (suggestion.skillKey === undefined && sourceNamesWithoutSurvivorCopy.has(suggestion.skillName)),
    )
    const openSourceSuggestions = sourceSuggestions.filter(suggestion => OPEN_STATUSES.has(suggestion.status))
    const mergedSuggestions = targetOpen !== undefined
      ? openSourceSuggestions.length
      : Math.max(0, openSourceSuggestions.length - 1)
    const sourceDrafts = ledger.drafts.filter(draft =>
      sources.some(source => draft.baseKey === source.key && (draft.origin === undefined || resolve(draft.origin.path) === resolve(source.path)))
      || (draft.action === 'create' && sourceNamesWithoutSurvivorCopy.has(draft.skillName)),
    )
    const discardedDrafts = sourceDrafts.filter(draft => draft.status === 'ready').length

    const targetCases = evals.cases.filter(entry => entry.skillName === target.name)
    const caseKeys = new Set(targetCases.map(mergeCaseKey))
    const usedCases = new Set(evals.runs.flatMap(run => run.caseIds))
    const migratedCases: EvalCase[] = []
    const deduplicatedCases: EvalCase[] = []
    for (const entry of evals.cases) {
      if (!sourceNamesWithoutSurvivorCopy.has(entry.skillName)) continue
      const key = mergeCaseKey(entry)
      if (caseKeys.has(key) && entry.origin.kind === 'manual' && !usedCases.has(entry.id)) {
        deduplicatedCases.push(entry)
      } else {
        migratedCases.push(entry)
        caseKeys.add(key)
      }
    }
    if (targetCases.length + migratedCases.length > MAX_CASES_PER_SKILL) {
      throw new Error(`a skill keeps at most ${MAX_CASES_PER_SKILL} cases`)
    }
    const migratedRuns = evals.runs.filter(run =>
      (run.target.skillKey !== undefined && sourceKeySet.has(run.target.skillKey))
      || sourceNamesWithoutSurvivorCopy.has(run.skillName),
    )
    const preview: SkillMergePreview = {
      targetKey: target.key,
      targetName: target.name,
      targetPath: target.path,
      sources: sources.map(source => ({ key: source.key, name: source.name, path: source.path, layout: source.layout, hash: source.hash })),
      affected: {
        versions: totalVersions,
        suggestions: openSourceSuggestions.length,
        mergedSuggestions,
        discardedDrafts,
        cases: migratedCases.length,
        deduplicatedCases: deduplicatedCases.length,
        runs: migratedRuns.length,
      },
    }
    return {
      catalog, target, sources, ledger, evals, preferences,
      sourceKeySet, sourceNamesWithoutSurvivorCopy, versionsBySource, targetOpen,
      sourceSuggestions, openSourceSuggestions, sourceDrafts, migratedCases, deduplicatedCases, migratedRuns, preview,
    }
  }

  previewMergeSkills(workspace: string | undefined, input: { targetKey: string; sourceKeys: readonly string[] }): SkillMergePreview {
    return this.withCatalog(() => this.planMerge(workspace, input).preview)
  }

  mergeSkills(workspace: string | undefined, input: { targetKey: string; sourceKeys: readonly string[]; expectedHashes: Record<string, string>; content?: string }): Promise<SkillMergeResult> {
    return this.write(() => {
      const plan = this.planMerge(workspace, input)
      const { catalog, target, sources, preview } = plan
      const previousSurvivor = this.requireHash(target, input.expectedHashes[target.key])
      for (const source of sources) this.requireHash(source, input.expectedHashes[source.key])
      const nextSurvivorContent = input.content !== undefined ? input.content : previousSurvivor
      if (input.content !== undefined) validateSkillContent(nextSurvivorContent, target.name)
      const newSurvivorHash = sha256(nextSurvivorContent)

      const priorVersions = new Set(plan.ledger.versions)
      const beforeEvals = structuredClone(plan.evals)
      const beforePreferences = structuredClone(plan.preferences)
      const ledger = plan.ledger
      const evals = plan.evals
      const preferences = plan.preferences
      const nowIso = this.clock().toISOString()
      const targetOrigin = skillOrigin(catalog, target)

      const trashedRecords: Array<{ key: string; name: string; from: string; trashedTo: string }> = []
      const versionMigrations: Array<{ rollback(): void }> = []
      let wroteSurvivor = false
      let savedEvals = false
      let savedPreferences = false
      let preferencesChanged = false

      try {
        if (input.content !== undefined && nextSurvivorContent !== previousSurvivor) {
          writeFileAtomic(target.path, nextSurvivorContent)
          wroteSurvivor = true
        }
        for (const source of sources) {
          const entryPath = source.layout === 'bundle' ? dirname(source.path) : source.path
          const trashedTo = this.store.trash(entryPath, source.name, {
            ...this.trashOrigin(source, catalog),
            mergedInto: target.name,
            mergedIntoKey: target.key,
          })
          trashedRecords.push({ key: source.key, name: source.name, from: entryPath, trashedTo })
        }
        this.invalidateCatalog()

        const note = sources.map(source => source.name).join(', ')
        this.recordVersion(ledger, target.key, nextSurvivorContent, 'merge', wroteSurvivor ? previousSurvivor : undefined, { note })

        let survivorHasOriginal = ledger.versions.some(version => version.skillKey === target.key && version.reason === 'original')
        for (const source of sources) {
          const list = plan.versionsBySource.get(source.key) ?? []
          if (list.length === 0) continue
          versionMigrations.push(this.store.migrateVersionFiles(list, source.key, target.key, plan.migratedRuns))
          for (const version of list) {
            version.archivedName ??= source.name
            version.skillKey = target.key
            if (version.reason === 'original') {
              if (survivorHasOriginal) {
                version.reason = 'edit'
                version.note = version.note === undefined ? `${source.name} (original)` : `${source.name}: ${version.note}`
              } else {
                survivorHasOriginal = true
              }
            } else {
              version.note = version.note === undefined ? source.name : `${source.name}: ${version.note}`
            }
          }
        }

        // Discard ready drafts belonging to absorbed skills and migrate historical draft labels.
        for (const draft of plan.sourceDrafts) {
          if (draft.status === 'ready') draft.status = 'discarded'
          draft.skillName = target.name
          if (draft.baseKey !== undefined && plan.sourceKeySet.has(draft.baseKey)) {
            draft.baseKey = target.key
            draft.origin = targetOrigin
          }
          draft.updatedAt = nowIso
        }

        // Consolidate open suggestions onto survivor without breaking one-open-update-per-skill invariant.
        let survivorOpen = plan.targetOpen
        for (const suggestion of plan.openSourceSuggestions) {
          if (survivorOpen === undefined) {
            suggestion.skillName = target.name
            suggestion.skillKey = target.key
            suggestion.action = 'update'
            suggestion.origin = targetOrigin
            suggestion.skillFileHash = newSurvivorHash
            if (suggestion.status === 'review') {
              suggestion.status = 'pending'
              delete suggestion.draftId
            }
            suggestion.updatedAt = nowIso
            survivorOpen = suggestion
          } else {
            survivorOpen.evidence = mergeEvidenceReferences(survivorOpen.evidence, suggestion.evidence)
            survivorOpen.signals = [...new Set([...survivorOpen.signals, ...suggestion.signals])]
            survivorOpen.confidence = Math.max(survivorOpen.confidence, suggestion.confidence)
            if (survivorOpen.skillFileHash === sha256(previousSurvivor)) survivorOpen.skillFileHash = newSurvivorHash
            survivorOpen.updatedAt = nowIso
            suggestion.status = 'dismissed'
            suggestion.skillName = target.name
            if (suggestion.skillKey !== undefined && plan.sourceKeySet.has(suggestion.skillKey)) suggestion.skillKey = target.key
            suggestion.updatedAt = nowIso
          }
        }
        // Keep closed suggestions searchable under survivor.
        for (const suggestion of plan.sourceSuggestions) {
          if (OPEN_STATUSES.has(suggestion.status)) continue
          suggestion.skillName = target.name
          if (suggestion.skillKey !== undefined && plan.sourceKeySet.has(suggestion.skillKey)) suggestion.skillKey = target.key
        }

        // Migrate and deduplicate eval cases and migrate runs.
        const droppedCaseIds = new Set(plan.deduplicatedCases.map(entry => entry.id))
        if (droppedCaseIds.size > 0) evals.cases = evals.cases.filter(entry => !droppedCaseIds.has(entry.id))
        for (const entry of plan.migratedCases) {
          entry.skillName = target.name
          entry.updatedAt = nowIso
        }
        for (const run of plan.migratedRuns) {
          run.skillName = target.name
          if (run.target.skillKey !== undefined && plan.sourceKeySet.has(run.target.skillKey)) run.target.skillKey = target.key
        }

        // Migrate run model preferences when survivor has no override.
        for (const sourceName of plan.sourceNamesWithoutSurvivorCopy) {
          if (!Object.hasOwn(preferences.skillRunModels, sourceName)) continue
          if (!Object.hasOwn(preferences.skillRunModels, target.name)) {
            preferences.skillRunModels[target.name] = preferences.skillRunModels[sourceName]!
          }
          delete preferences.skillRunModels[sourceName]
          preferencesChanged = true
        }

        // Record merged-into aliases for absorbed names.
        for (const sourceName of plan.sourceNamesWithoutSurvivorCopy) {
          this.recordAlias(ledger, sourceName, target.name)
        }
        this.clearAlias(ledger, target.name)

        if (plan.migratedCases.length > 0 || plan.deduplicatedCases.length > 0 || plan.migratedRuns.length > 0) {
          this.store.writeEvals(evals)
          savedEvals = true
        }
        if (preferencesChanged) {
          this.store.savePreferences(preferences)
          savedPreferences = true
        }
        this.store.saveLedger(ledger)
      } catch (error) {
        if (savedPreferences) try { this.store.savePreferences(beforePreferences) } catch { }
        if (savedEvals) try { this.store.writeEvals(beforeEvals) } catch { }
        for (const version of ledger.versions) {
          if (!priorVersions.has(version)) try { this.store.deleteVersionContent(version) } catch { }
        }
        for (const migration of [...versionMigrations].reverse()) migration.rollback()
        if (wroteSurvivor) try { writeFileAtomic(target.path, previousSurvivor) } catch { }
        for (const trashed of [...trashedRecords].reverse()) try { this.store.untrash(trashed.trashedTo, trashed.from) } catch { }
        this.invalidateCatalog()
        throw error
      }
      return {
        skill: findSkill(this.catalog(workspace), target.key),
        trashed: trashedRecords.map(({ key, name, trashedTo }) => ({ key, name, trashedTo })),
        preview,
      }
    })
  }

  saveSkill(workspace: string | undefined, input: { key: string; content: string; expectedHash: string }): Promise<SkillSummary> {
    return this.write(() => {
      const skill = findSkill(this.catalog(workspace), input.key)
      const path = requireWritableSkill(skill, this.roots.allowLinkedUpdates)
      const previous = this.requireHash({ ...skill, path }, input.expectedHash)
      validateSkillContent(input.content, skill.name)
      this.writeSkillFile(path, input.content)
      const ledger = this.store.ledger()
      this.recordVersion(ledger, skill.key, input.content, 'edit', previous)
      this.store.saveLedger(ledger)
      return findSkill(this.catalog(workspace), skill.key)
    })
  }

  setInvocation(workspace: string | undefined, input: { key: string; modelInvocable: boolean; userInvocable: boolean; expectedHash: string }): Promise<SkillSummary> {
    return this.write(() => {
      const skill = findSkill(this.catalog(workspace), input.key)
      const path = requireWritableSkill(skill, this.roots.allowLinkedUpdates)
      const previous = this.requireHash({ ...skill, path }, input.expectedHash)
      const content = withInvocation(previous, { modelInvocable: input.modelInvocable, userInvocable: input.userInvocable })
      validateSkillContent(content, skill.name)
      this.writeSkillFile(path, content)
      const ledger = this.store.ledger()
      this.recordVersion(ledger, skill.key, content, 'invocation', previous)
      this.store.saveLedger(ledger)
      return findSkill(this.catalog(workspace), skill.key)
    })
  }

  deleteSkill(workspace: string | undefined, input: { key: string; expectedHash: string }): Promise<{ trashedTo: string }> {
    return this.write(() => {
      const catalog = this.catalog(workspace)
      const skill = findSkill(catalog, input.key)
      const previous = this.requireHash(skill, input.expectedHash)
      const ledger = this.store.ledger()
      if (ledger.versions.every(version => version.skillKey !== skill.key)) this.recordVersion(ledger, skill.key, previous, 'original', undefined)
      const path = skill.layout === 'bundle' ? dirname(skill.path) : skill.path
      const trashedTo = this.store.trash(path, skill.name, this.trashOrigin(skill, catalog))
      this.invalidateCatalog()
      const now = this.clock().toISOString()
      for (const suggestion of ledger.suggestions) {
        if (suggestion.skillKey === skill.key && suggestion.action === 'update' && OPEN_STATUSES.has(suggestion.status)) { suggestion.status = 'invalidated'; suggestion.updatedAt = now }
      }
      this.store.saveLedger(ledger)
      return { trashedTo }
    })
  }

  trashItems(): TrashEntry[] {
    return this.store.trashEntries()
  }

  private trashOrigin(skill: SkillSummary, catalog: SkillCatalog) {
    return {
      root: skill.root, key: skill.key, originalPath: skill.layout === 'bundle' ? dirname(skill.path) : skill.path,
      ...(skill.root.startsWith('project-') && catalog.projectRoot !== undefined ? { workspace: catalog.projectRoot } : {}),
    }
  }

  private trashTarget(workspace: string | undefined, input: TrashRestoreInput) {
    const entry = this.store.trashEntry(input.id)
    const name = input.name ?? entry.name
    if (!isSkillName(name)) throw new Error('a skill name uses lowercase letters, digits and single hyphens (max 64)')
    const selected = this.catalog(workspace)
    const root = input.root ?? entry.root
    if (root !== undefined && !SKILL_ROOT_KINDS.includes(root)) throw new Error('unknown skill root: ' + root)
    if (root === undefined || (input.root === undefined && root.startsWith('project-') && entry.workspace === undefined)) {
      return { entry, name, roots: selected.roots.map(item => item.kind), destination: undefined }
    }
    const catalog = input.root === undefined && entry.workspace !== undefined ? this.catalog(entry.workspace) : selected
    const directory = rootPath(catalog, root)
    let path = join(directory, entry.kind === 'file' ? `${name}.md` : name)
    if (input.root === undefined && name === entry.name && entry.originalPath !== undefined) {
      if (!isAbsolute(entry.originalPath) || resolve(dirname(entry.originalPath)) !== resolve(directory)) throw new Error('the original skill root has changed; choose a restore location')
      path = entry.originalPath
    }
    const conflict = catalog.skills.find(skill => skill.root === root && skill.name === name)
    const occupied = [path, join(directory, name), join(directory, `${name}.md`)].filter(entryExists)
    const conflictPath = conflict === undefined ? undefined : conflict.layout === 'bundle' ? dirname(conflict.path) : conflict.path
    if (occupied.some(candidate => candidate !== conflictPath)) throw new Error('the restore location already holds another file; choose a different name')
    return { entry, name, roots: selected.roots.map(item => item.kind), destination: { root, path, catalog, conflict, conflictPath } }
  }

  previewTrashRestore(workspace: string | undefined, input: TrashRestoreInput): TrashRestorePreview {
    return this.withCatalog(() => {
      const target = this.trashTarget(workspace, input)
      return {
        name: target.name, roots: target.roots, needsRoot: target.destination === undefined,
        ...(target.destination === undefined ? {} : { path: target.destination.path }),
        ...(target.destination?.conflict === undefined ? {} : { conflict: { hash: target.destination.conflict.hash } }),
      }
    })
  }

  restoreTrash(workspace: string | undefined, input: TrashRestoreInput): Promise<{ key: string; path: string }> {
    return this.write(() => {
      const { entry, name, destination } = this.trashTarget(workspace, input)
      if (destination === undefined) throw new Error('choose a root for this Trash entry; its original location is unknown')
      const { root, path, catalog, conflict, conflictPath } = destination
      if (conflict !== undefined && (input.replace !== true || input.expectedHash !== conflict.hash)) throw new Error(`${name} already exists in ${root}; rename it or confirm replacement of the current version`)
      let content: string | undefined
      if (name !== entry.name) {
        content = setFrontmatterKey(this.store.trashContent(entry), 'name', name)
        validateSkillContent(content, name)
      }
      let displaced: string | undefined
      try {
        if (conflict !== undefined) displaced = this.store.trash(conflictPath!, conflict.name, this.trashOrigin(conflict, catalog))
        this.store.restoreTrash(entry, path, content)
      } catch (error) {
        if (displaced !== undefined && !existsSync(conflictPath!)) try { renameSync(displaced, conflictPath!) } catch { }
        this.invalidateCatalog()
        throw error
      }
      this.invalidateCatalog()
      const key = `${root}:${name}`
      const ledger = this.store.ledger()
      this.clearAlias(ledger, name)
      try { content ??= readFileSync(entry.kind === 'file' ? path : join(path, 'SKILL.md'), 'utf8') } catch { }
      if (content !== undefined) this.recordVersion(ledger, key, content, 'restore', undefined)
      this.store.saveLedger(ledger)
      return { key, path }
    })
  }

  purgeTrash(input: { id: string }): Promise<{ purged: string }> {
    return this.write(() => {
      const entry = this.store.trashEntry(input.id)
      this.store.purgeTrash(entry)
      this.store.saveLedger(this.store.ledger())
      return { purged: entry.id }
    })
  }

  emptyTrash(): Promise<{ purged: number }> {
    return this.write(() => {
      const entries = this.store.trashEntries()
      for (const entry of entries) this.store.purgeTrash(entry)
      if (entries.length > 0) this.store.saveLedger(this.store.ledger())
      return { purged: entries.length }
    })
  }

  draftPreferences(): DraftPreferencesView {
    const stored = this.store.preferences()
    return {
      ...(stored.draftModel === undefined ? {} : { model: stored.draftModel }),
      ...(stored.runModel === undefined ? {} : { runModel: stored.runModel }),
      suggestionModels: stored.suggestionModels,
      skillRunModels: stored.skillRunModels,
    }
  }

  setDraftPreference(input: { slot?: string; suggestionId?: string; skillName?: string; model: ModelRoute | null }): Promise<DraftPreferencesView> {
    return this.write(() => {
      const preferences = this.store.preferences()
      if (input.slot === 'run') {
        if (input.skillName !== undefined) {
          if (input.model === null) delete preferences.skillRunModels[input.skillName]
          else preferences.skillRunModels[input.skillName] = input.model
        } else if (input.model === null) delete preferences.runModel
        else preferences.runModel = input.model
      } else if (input.suggestionId !== undefined) {
        if (input.model === null) delete preferences.suggestionModels[input.suggestionId]
        else preferences.suggestionModels[input.suggestionId] = input.model
      } else if (input.model === null) delete preferences.draftModel
      else preferences.draftModel = input.model
      this.store.savePreferences(preferences)
      return this.draftPreferences()
    })
  }

  restoreVersion(workspace: string | undefined, input: { key: string; versionId: string; expectedHash: string }): Promise<SkillSummary> {
    return this.write(() => {
      const skill = findSkill(this.catalog(workspace), input.key)
      const path = requireWritableSkill(skill, this.roots.allowLinkedUpdates)
      const previous = this.requireHash({ ...skill, path }, input.expectedHash)
      const ledger = this.store.ledger()
      const version = ledger.versions.find(candidate => candidate.skillKey === skill.key && candidate.id === input.versionId)
      if (version === undefined) throw new Error('version not found: ' + input.versionId)
      const archived = this.store.versionContent(version)
      const content = version.archivedName === undefined || version.archivedName === skill.name
        ? archived
        : setFrontmatterKey(archived, 'name', skill.name)
      validateSkillContent(content, skill.name)
      const targetResources = skill.layout === 'bundle' ? this.store.versionResources(version) : undefined
      const previousResources = skill.layout === 'bundle' && targetResources !== undefined
        ? snapshotBundleFiles(dirname(path), snapshotScope(targetResources))
        : undefined
      let bundleApplied: ReturnType<typeof restoreBundleFiles> | undefined
      if (targetResources !== undefined && skill.layout === 'bundle') {
        bundleApplied = restoreBundleFiles(dirname(path), targetResources, previousResources!)
      }
      try {
        this.writeSkillFile(path, content)
      } catch (error) {
        bundleApplied?.rollback()
        this.invalidateCatalog()
        throw error
      }
      this.recordVersion(ledger, skill.key, content, 'restore', previous, { note: version.id },
        targetResources === undefined ? undefined : { ...(previousResources === undefined ? {} : { previous: previousResources }), current: bundleApplied!.snapshot })
      this.store.saveLedger(ledger)
      return findSkill(this.catalog(workspace), skill.key)
    })
  }

  private withSuggestion<T>(id: string, change: (suggestion: SkillSuggestion, ledger: LedgerFile) => T): Promise<T> {
    return this.write(() => {
      const ledger = this.store.ledger()
      expireSuggestions(ledger, this.clock())
      const suggestion = ledger.suggestions.find(candidate => candidate.id === id)
      if (suggestion === undefined) throw new Error('suggestion not found: ' + id)
      const value = change(suggestion, ledger)
      suggestion.updatedAt = this.clock().toISOString()
      this.store.saveLedger(ledger)
      return value
    })
  }

  dismissSuggestion(id: string): Promise<SkillSuggestion> {
    return this.withSuggestion(id, (suggestion, ledger) => {
      if (!OPEN_STATUSES.has(suggestion.status)) throw new Error('this suggestion is already ' + suggestion.status)
      if (suggestion.status === 'drafting') throw new Error('a draft is being written for this suggestion; wait for it to finish')
      suggestion.status = 'dismissed'
      for (const draft of ledger.drafts) if (draft.suggestionId === id && draft.status === 'ready') { draft.status = 'discarded'; draft.updatedAt = suggestion.updatedAt }
      return suggestion
    })
  }

  deleteSuggestion(id: string): Promise<{ deleted: string }> {
    return this.write(() => {
      const ledger = this.store.ledger()
      expireSuggestions(ledger, this.clock())
      const index = ledger.suggestions.findIndex(candidate => candidate.id === id)
      if (index < 0) throw new Error('suggestion not found: ' + id)
      const suggestion = ledger.suggestions[index]!
      if (suggestion.status === 'drafting') throw new Error('a draft is being written for this suggestion; wait for it to finish')
      ledger.suggestions.splice(index, 1)
      ledger.drafts = ledger.drafts.filter(draft => draft.suggestionId !== id)
      const preferences = this.store.preferences()
      if (preferences.suggestionModels[id] !== undefined) {
        delete preferences.suggestionModels[id]
        this.store.savePreferences(preferences)
      }
      this.store.saveLedger(ledger)
      return { deleted: id }
    })
  }

  suggestionStatus(input: { id: string; status: 'drafting' | 'pending'; error?: string; expectedDraft?: DraftExpectation; signal?: AbortSignal }): Promise<SkillSuggestion> {
    return this.withSuggestion(input.id, (suggestion, ledger) => {
      input.signal?.throwIfAborted()
      this.requireExpectedDraft(ledger, suggestion, input.expectedDraft)
      if (input.status === 'drafting') {
        if (suggestion.status !== 'pending' && suggestion.status !== 'review') throw new Error('this suggestion is ' + suggestion.status + '; only an open suggestion can be drafted')
        suggestion.status = 'drafting'
        delete suggestion.lastError
      } else {
        if (suggestion.status !== 'drafting') return suggestion
        suggestion.status = suggestion.draftId === undefined ? 'pending' : 'review'
        if (input.error !== undefined) suggestion.lastError = clip(input.error, 500)
      }
      return suggestion
    })
  }

  private requireExpectedDraft(ledger: LedgerFile, suggestion: SkillSuggestion | undefined, expected: DraftExpectation | undefined): void {
    if (expected === undefined) return
    const current = ledger.drafts.find(draft => draft.id === suggestion?.draftId)
    const matches = expected === null ? suggestion !== undefined && suggestion.draftId === undefined
      : current?.id === expected.id && current.status === 'ready' && sha256(skillDraftSignature(current)) === expected.hash
    if (!matches) throw new Error('The suggestion or draft changed while this draft was being generated; leave it for manual review')
  }

  recordAutoAdoption(id: string, input: Omit<AutoAdoptionEvent, 'at'>): Promise<SkillSuggestion> {
    return this.withSuggestion(id, (suggestion, ledger) => {
      const event: AutoAdoptionEvent = { ...input, ...(input.detail === undefined ? {} : { detail: clip(input.detail, 500) }), at: this.clock().toISOString() }
      suggestion.autoAdoption = [...(suggestion.autoAdoption ?? []), event].slice(-16)
      const review = ledger.reviews.find(entry => entry.id === suggestion.reviewId)
      if (review !== undefined) review.autoAdoptions = [...(review.autoAdoptions ?? []), { ...event, suggestionId: id, skillName: suggestion.skillName }].slice(-160)
      return suggestion
    })
  }

  private automaticIdentity(workspace: string | undefined, suggestion: SkillSuggestion): string {
    const target = suggestion.action === 'update'
      ? this.requireOriginal(this.suggestionOriginal(this.store.ledger(), suggestion)).path
      : join(rootPath(this.catalog(workspace), suggestion.targetRoot ?? this.defaultRoot(workspace)), suggestion.skillName, 'SKILL.md')
    return sha256(resolve(target))
  }

  private budgetEntries(ledger: LedgerFile): BudgetEntry[] {
    const stored = this.store.autoAdoptionBudget()
    if (stored !== undefined) return retainedBudget(stored, this.clock())
    const entries = new Map<string, BudgetEntry>()
    for (const suggestion of ledger.suggestions) {
      const at = suggestion.autoAdoption?.find(event => event.stage === 'queued' || event.stage === 'drafting' || event.stage === 'adopted')?.at
      if (at !== undefined) {
        let identity = 'legacy:' + sha256(suggestion.skillName)
        try { identity = this.automaticIdentity(legacySuggestionWorkspace(ledger, suggestion), suggestion) } catch { }
        entries.set(suggestion.id, { id: randomUUID(), suggestionId: suggestion.id, identity, at })
      }
    }
    for (const review of ledger.reviews) for (const event of review.autoAdoptions ?? []) {
      if (!entries.has(event.suggestionId) && ['queued', 'drafting', 'adopted'].includes(event.stage)) entries.set(event.suggestionId, { id: randomUUID(), suggestionId: event.suggestionId, identity: 'legacy:' + sha256(event.skillName), at: event.at })
    }
    return retainedBudget([...entries.values()], this.clock())
  }

  private reserveBudget(ledger: LedgerFile, suggestion: SkillSuggestion, identity: string, limit: number, timeZone: string): AutoAdoptionReservation {
    const entries = this.budgetEntries(ledger)
    const value = quota(entries, this.clock(), limit, timeZone)
    if (entries.some(entry => inQuotaDay(entry, value) && (entry.suggestionId === suggestion.id || entry.identity === identity || entry.identity === 'legacy:' + sha256(suggestion.skillName)))) {
      this.store.saveAutoAdoptionBudget(entries)
      return { ...value, allowed: false, reason: 'duplicate-skill' }
    }
    if (value.used >= value.limit) {
      this.store.saveAutoAdoptionBudget(entries)
      return { ...value, allowed: false, reason: 'daily-limit' }
    }
    const entry: BudgetEntry = { id: randomUUID(), suggestionId: suggestion.id, identity, at: this.clock().toISOString() }
    this.store.saveAutoAdoptionBudget([...entries, entry])
    return { ...value, used: value.used + 1, allowed: true, reservationId: entry.id }
  }

  reserveAutomatic(workspace: string | undefined, id: string, limit: number, timeZone: string): Promise<AutoAdoptionReservation> {
    return this.write(() => {
      const ledger = this.store.ledger()
      expireSuggestions(ledger, this.clock())
      const suggestion = ledger.suggestions.find(candidate => candidate.id === id)
      if (suggestion?.status !== 'pending' || suggestion.draftId !== undefined) throw new Error('Suggestion changed; automatic adoption requires manual review')
      return this.reserveBudget(ledger, suggestion, this.automaticIdentity(workspace, suggestion), limit, timeZone)
    })
  }

  pinTrajectory(id: string, pinned: boolean): Promise<TrajectorySummary> {
    return this.write(() => {
      const ledger = this.store.ledger()
      const entry = ledger.trajectories.find(candidate => candidate.id === id)
      if (entry === undefined) throw new Error('trajectory not found: ' + id)
      entry.pinned = pinned
      const trajectory = this.store.trajectory(id, ledger)
      this.store.saveTrajectory({ ...trajectory, pinned })
      this.store.saveLedger(ledger)
      return entry
    })
  }

  deleteTrajectory(id: string): Promise<{ deleted: string }> {
    return this.write(() => {
      const ledger = this.store.ledger()
      const citing = ledger.suggestions.filter(suggestion => OPEN_STATUSES.has(suggestion.status) && suggestion.evidence.some(reference => reference.trajectoryId === id))
      if (citing.length > 0) throw new Error('an open suggestion cites this trajectory; dismiss or finish it first')
      ledger.trajectories = ledger.trajectories.filter(candidate => candidate.id !== id)
      this.store.deleteTrajectory(id)
      this.store.saveLedger(ledger)
      return { deleted: id }
    })
  }

  private normalizeCase(input: CaseInput, existing: EvalCase | undefined, origin: EvalCase['origin']): EvalCase {
    if (input.requiresVision !== undefined && typeof input.requiresVision !== 'boolean') throw new Error('requiresVision must be a boolean')
    if (!isSkillName(input.skillName)) throw new Error('a case belongs to a skill with a valid name')
    const title = clip(input.title, 120)
    const prompt = clip(input.prompt, 4_000)
    if (title === '' || prompt === '') throw new Error('a case needs a title and a task')
    const checks = input.checks.map(check => ({ id: check.id?.trim() || randomUUID(), text: clip(check.text, 300), must: check.must === true })).filter(check => check.text !== '').slice(0, 8)
    if (checks.length === 0) throw new Error('a case needs at least one check')
    if (!checks.some(check => check.must)) checks[0]!.must = true
    const now = this.clock().toISOString()
    return {
      id: existing?.id ?? randomUUID(), skillName: input.skillName, title, prompt,
      ...(input.context === undefined || input.context.trim() === '' ? {} : { context: clip(input.context, 4_000) }),
      ...((input.requiresVision ?? existing?.requiresVision) === true ? { requiresVision: true } : {}),
      checks, origin: existing?.origin ?? origin, enabled: input.enabled ?? existing?.enabled ?? true,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    }
  }

  saveCase(input: CaseInput): Promise<EvalCase> {
    return this.write(() => {
      const evals = this.store.evals()
      const existing = input.id === undefined ? undefined : evals.cases.find(candidate => candidate.id === input.id)
      if (input.id !== undefined && existing === undefined) throw new Error('case not found: ' + input.id)
      if (existing === undefined && evals.cases.filter(entry => entry.skillName === input.skillName).length >= MAX_CASES_PER_SKILL) throw new Error(`a skill keeps at most ${MAX_CASES_PER_SKILL} cases`)
      const entry = this.normalizeCase(input, existing, { kind: 'manual' })
      evals.cases = existing === undefined ? [entry, ...evals.cases] : evals.cases.map(candidate => candidate.id === entry.id ? entry : candidate)
      this.store.saveEvals(evals)
      return entry
    })
  }

  deleteCase(id: string): Promise<{ deleted: string }> {
    return this.write(() => {
      const evals = this.store.evals()
      if (!evals.cases.some(entry => entry.id === id)) throw new Error('case not found: ' + id)
      evals.cases = evals.cases.filter(entry => entry.id !== id)
      this.store.saveEvals(evals)
      return { deleted: id }
    })
  }

  addCases(input: { skillName: string; trajectoryId?: string; steps?: number[]; cases: CaseInput[] }): Promise<{ added: EvalCase[]; skipped: number }> {
    return this.write(() => {
      const evals = this.store.evals()
      const added: EvalCase[] = []
      let skipped = 0
      for (const raw of input.cases) {
        const entry = this.normalizeCase({ ...raw, skillName: input.skillName }, undefined, {
          kind: 'trajectory', ...(input.trajectoryId === undefined ? {} : { trajectoryId: input.trajectoryId }), ...(input.steps === undefined ? {} : { steps: input.steps }),
        })
        if (similarCase(evals.cases, entry.skillName, entry.title, entry.prompt) !== undefined || evals.cases.filter(candidate => candidate.skillName === entry.skillName).length >= MAX_CASES_PER_SKILL) { skipped++; continue }
        evals.cases.unshift(entry)
        added.push(entry)
      }
      this.store.saveEvals(evals)
      if (input.trajectoryId !== undefined && added.length > 0) {
        const ledger = this.store.ledger()
        const summary = ledger.trajectories.find(candidate => candidate.id === input.trajectoryId)
        if (summary !== undefined) {
          summary.caseIds = [...summary.caseIds, ...added.map(entry => entry.id)]
          try {
            const trajectory = this.store.trajectory(input.trajectoryId, ledger)
            this.store.saveTrajectory({ ...trajectory, caseIds: summary.caseIds })
          } catch { }
        }
        this.store.saveLedger(ledger)
      }
      return { added, skipped }
    })
  }

  recordDraft(workspace: string | undefined, input: { suggestionId?: string; draftId?: string; skillName: string; content: string; notes: string; changes: string[]; guidance: string[]; files?: SkillDraftFileChange[]; targetRoot?: SkillRootKind; expectedBaseHash?: string | null; expectedDraft?: DraftExpectation; signal?: AbortSignal }): Promise<SkillDraft> {
    return this.write(() => {
      input.signal?.throwIfAborted()
      const content = repairSkillFrontmatter(input.content)
      validateSkillContent(content, input.skillName)
      const ledger = this.store.ledger()
      const catalog = this.catalog(workspace)
      const now = this.clock().toISOString()
      const prior = input.draftId === undefined ? undefined : ledger.drafts.find(candidate => candidate.id === input.draftId)
      if (input.draftId !== undefined && prior === undefined) throw new Error('draft not found: ' + input.draftId)
      if (prior !== undefined && (prior.skillName !== input.skillName || prior.suggestionId !== input.suggestionId)) throw new Error('draft is for another skill or suggestion')
      const suggestion = input.suggestionId === undefined ? undefined : ledger.suggestions.find(candidate => candidate.id === input.suggestionId)
      if (input.suggestionId !== undefined && suggestion === undefined) throw new Error('suggestion not found: ' + input.suggestionId)
      if (suggestion !== undefined && suggestion.skillName !== input.skillName) throw new Error('suggestion is for another skill')
      this.requireExpectedDraft(ledger, suggestion, input.expectedDraft)
      const original = prior?.action === 'update' ? this.draftOriginal(ledger, prior) : suggestion?.action === 'update' ? this.suggestionOriginal(ledger, suggestion) : undefined
      const loaded = original === undefined ? activeSkill(catalog, input.skillName) : this.requireOriginal(original)
      if (loaded !== undefined) requireWritableSkill(loaded, this.roots.allowLinkedUpdates)
      if (input.expectedBaseHash !== undefined && (loaded?.hash ?? null) !== input.expectedBaseHash) throw new Error('The skill changed while this draft was being generated; regenerate it from the current file')
      const origin = loaded === undefined ? undefined : original?.origin ?? skillOrigin(catalog, loaded)
      const baseDoc = loaded === undefined ? undefined : readSkillDocument(loaded)
      const preparedFiles = prepareDraftFileChanges({
        action: loaded === undefined ? 'create' : 'update',
        isFlatSkill: loaded?.layout === 'flat',
        skillContent: content,
        ...(baseDoc === undefined ? {} : { baseContent: baseDoc.content }),
        existingResources: baseDoc?.resourceFiles ?? [],
        ...(input.files === undefined ? {} : { files: input.files }),
      })
      for (const draft of ledger.drafts) {
        if (draft.status === 'ready' && draft.skillName === input.skillName && draft.suggestionId === input.suggestionId
          && (loaded === undefined ? draft.action === 'create' : this.draftOriginal(ledger, draft).skill?.path === loaded.path)) { draft.status = 'discarded'; draft.updatedAt = now }
      }
      const draft: SkillDraft = {
        id: randomUUID(),
        ...(input.suggestionId === undefined ? {} : { suggestionId: input.suggestionId }),
        skillName: input.skillName,
        action: loaded === undefined ? 'create' : 'update',
        ...(loaded === undefined ? { targetRoot: input.targetRoot ?? prior?.targetRoot ?? suggestion?.targetRoot ?? this.defaultRoot(workspace) } : { baseKey: loaded.key, baseHash: loaded.hash, origin: origin! }),
        content,
        ...(preparedFiles.files === undefined ? {} : { files: preparedFiles.files }),
        ...(preparedFiles.baseFileHashes === undefined ? {} : { baseFileHashes: preparedFiles.baseFileHashes }),
        notes: clip(input.notes, 2_000),
        changes: input.changes.map(change => clip(change, 300)).filter(Boolean).slice(0, 12),
        guidance: input.guidance.map(text => clip(text, 2_000)).filter(Boolean).slice(-8),
        status: 'ready',
        runIds: [],
        createdAt: now,
        updatedAt: now,
      }
      ledger.drafts.unshift(draft)
      if (suggestion !== undefined) { suggestion.status = 'review'; suggestion.draftId = draft.id; suggestion.updatedAt = now; delete suggestion.lastError }
      this.store.saveLedger(ledger)
      return draft
    })
  }

  updateDraft(input: { id: string; content: string }): Promise<SkillDraft> {
    return this.write(() => {
      const ledger = this.store.ledger()
      const draft = ledger.drafts.find(candidate => candidate.id === input.id)
      if (draft === undefined || draft.status !== 'ready') throw new Error('only a draft waiting for review can be edited')
      validateSkillContent(input.content, draft.skillName)
      if (draft.files !== undefined || extractConcreteBundleReferences(input.content).length > 0) {
        const original = draft.action === 'update' ? this.draftOriginal(ledger, draft).skill : undefined
        const baseDoc = original === undefined ? undefined : readSkillDocument(original)
        prepareDraftFileChanges({
          action: draft.action,
          isFlatSkill: original?.layout === 'flat',
          skillContent: input.content,
          ...(baseDoc === undefined ? {} : { baseContent: baseDoc.content }),
          existingResources: baseDoc?.resourceFiles ?? [],
          ...(draft.files === undefined ? {} : { files: draft.files }),
        })
      }
      draft.content = input.content
      draft.updatedAt = this.clock().toISOString()
      this.store.saveLedger(ledger)
      return draft
    })
  }

  adoptDraft(workspace: string | undefined, id: string, input: { root?: SkillRootKind; automatic?: AutomaticAdoption; signal?: AbortSignal } = {}): Promise<{ skill: SkillSummary; version: SkillVersion }> {
    return this.write(() => {
      const ledger = this.store.ledger()
      const draft = ledger.drafts.find(candidate => candidate.id === id)
      if (draft === undefined || draft.status !== 'ready') throw new Error('only a draft waiting for review can be adopted')
      let automaticResult: ReturnType<typeof compareAutomaticSkillRuns> | undefined
      if (input.automatic !== undefined) {
        const proof = input.automatic
        const suggestion = ledger.suggestions.find(entry => entry.id === draft.suggestionId)
        const evals = this.store.evals()
        const cases = evals.cases.filter(entry => entry.skillName === draft.skillName && entry.enabled)
        const casesHash = sha256(skillCaseSignature(cases))
        const before = evals.runs.find(run => run.id === proof.baselineRunId)
        const after = evals.runs.find(run => run.id === proof.draftRunId)
        automaticResult = compareAutomaticSkillRuns(cases, before, after, casesHash)
        if (suggestion?.status !== 'review' || suggestion.draftId !== draft.id || Date.parse(suggestion.expiresAt) <= this.clock().getTime()
          || proof.draftHash !== sha256(skillDraftSignature(draft)) || casesHash !== proof.casesHash
          || before?.skillName !== draft.skillName || after?.skillName !== draft.skillName
          || !(Date.parse(before.startedAt) >= Date.parse(draft.createdAt)) || !(Date.parse(after.startedAt) >= Date.parse(draft.createdAt))
          || after.target.kind !== 'draft' || after.target.draftId !== draft.id || after.target.hash !== proof.draftHash
          || (draft.action === 'update' ? before.target.kind !== 'current' || before.target.hash !== draft.baseHash : before.target.kind !== 'none')
          || automaticResult.outcome !== 'not-worse') {
          throw new Error('The draft, cases, or complete matching backtest results changed; automatic adoption requires manual review')
        }
      }
      if (input.automatic !== undefined) {
        const suggestion = ledger.suggestions.find(entry => entry.id === draft.suggestionId)!
        const identity = this.automaticIdentity(workspace, { ...suggestion, targetRoot: input.root ?? draft.targetRoot ?? this.defaultRoot(workspace) })
        if (input.automatic.reservationId !== undefined) {
          const entry = this.budgetEntries(ledger).find(candidate => candidate.id === input.automatic!.reservationId)
          if (entry?.suggestionId !== suggestion.id || entry.identity !== identity) throw new Error('Automatic adoption reservation changed; manual review required')
        } else {
          const entries = this.budgetEntries(ledger)
          const value = quota(entries, this.clock(), 2, 'local')
          const migrated = entries.find(entry => entry.suggestionId === suggestion.id && inQuotaDay(entry, value))
          const reserved = migrated !== undefined && value.used <= value.limit
            ? { allowed: true }
            : this.reserveBudget(ledger, suggestion, identity, 2, 'local')
          if (migrated !== undefined && reserved.allowed) this.store.saveAutoAdoptionBudget(entries)
          if (!reserved.allowed) throw new Error('Automatic adoption daily budget requires manual review')
        }
      }
      input.signal?.throwIfAborted()
      validateSkillContent(draft.content, draft.skillName)
      const catalog = this.catalog(workspace)
      let key: string
      let previous: string | undefined
      let updated: SkillSummary | undefined
      let versionBundles: { previous?: SkillBundleSnapshot; current?: SkillBundleSnapshot } | undefined
      const hasFileChanges = (draft.files?.length ?? 0) > 0
      if (draft.action === 'update') {
        const original = this.draftOriginal(ledger, draft)
        const base = this.requireOriginal(original)
        const path = requireWritableSkill(base, this.roots.allowLinkedUpdates)
        previous = this.requireHash({ ...base, path }, draft.baseHash)
        if (draft.baseFileHashes !== undefined) {
          if (base.layout !== 'bundle') throw new Error(`${base.name} supporting files changed since this draft was created; generate a new draft`)
          for (const [relPath, expectedHash] of Object.entries(draft.baseFileHashes)) {
            const state = readBundleResourceState(dirname(path), relPath)
            if (state.hash !== expectedHash) throw new Error(`${base.name} (${relPath}) changed since it was read; generate a new draft`)
          }
        }
        if (hasFileChanges && base.layout !== 'bundle') {
          throw new Error(`${base.name} is a single .md file and cannot adopt supporting files`)
        }
        let bundleApplied: { rollback(): void } | undefined
        if (hasFileChanges) {
          versionBundles = draftBundleSnapshots(dirname(path), draft.files!)
          bundleApplied = applyBundleFileChanges(dirname(path), draft.files!)
        }
        try {
          this.writeSkillFile(path, draft.content)
        } catch (error) {
          bundleApplied?.rollback()
          this.invalidateCatalog()
          throw error
        }
        if (hasFileChanges) this.invalidateCatalog()
        key = base.key
        updated = findSkill(this.catalog(original.origin?.workspace), key)
      } else {
        const root = input.root ?? draft.targetRoot ?? this.defaultRoot(workspace)
        if (activeSkill(catalog, draft.skillName) !== undefined) throw new Error(`${draft.skillName} exists now; draft it again as an update`)
        const target = rootPath(catalog, root)
        requireWritableRoot(target)
        if (root.startsWith('project-')) {
          try {
            if (catalog.projectRoot === undefined || !statSync(catalog.projectRoot).isDirectory()) throw new Error('not a directory')
          } catch { throw new Error('The selected workspace project is unavailable; select an existing workspace or explicitly choose a user skill root.') }
        }
        const directory = join(target, draft.skillName)
        if (existsSync(directory) || existsSync(directory + '.md')) throw new Error(`${draft.skillName} already exists in this root`)
        const skillPath = join(directory, 'SKILL.md')
        this.writeSkillFile(skillPath, draft.content)
        if (hasFileChanges) {
          try {
            applyBundleFileChanges(directory, draft.files!)
          } catch (error) {
            rmSync(directory, { recursive: true, force: true })
            this.invalidateCatalog()
            throw error
          }
          this.invalidateCatalog()
          versionBundles = { current: changedBundleSnapshot({ version: 1, complete: true, files: {} }, draft.files!) }
        }
        this.linkCustomSkill(catalog, root, directory, draft.skillName)
        key = `${root}:${draft.skillName}`
        this.clearAlias(ledger, draft.skillName)
      }
      const now = this.clock().toISOString()
      const version = this.recordVersion(ledger, key, draft.content, 'evolution', previous, { draftId: draft.id, ...(draft.suggestionId === undefined ? {} : { suggestionId: draft.suggestionId }) }, versionBundles)
      draft.status = 'adopted'
      draft.updatedAt = now
      const suggestion = draft.suggestionId === undefined ? undefined : ledger.suggestions.find(candidate => candidate.id === draft.suggestionId)
      if (suggestion !== undefined) {
        suggestion.status = 'adopted'; suggestion.updatedAt = now
        if (input.automatic !== undefined && automaticResult !== undefined) {
          const event: AutoAdoptionEvent = { at: now, stage: 'adopted', attempt: input.automatic.attempt,
            ...(automaticResult.baselineScore === undefined ? {} : { baselineScore: automaticResult.baselineScore }),
            ...(automaticResult.draftScore === undefined ? {} : { draftScore: automaticResult.draftScore }),
          }
          suggestion.autoAdoption = [...(suggestion.autoAdoption ?? []), event].slice(-16)
          const review = ledger.reviews.find(entry => entry.id === suggestion.reviewId)
          if (review !== undefined) review.autoAdoptions = [...(review.autoAdoptions ?? []), { ...event, suggestionId: suggestion.id, skillName: suggestion.skillName }].slice(-160)
        }
      }
      this.store.saveLedger(ledger)
      return { skill: updated ?? findSkill(this.catalog(workspace), key), version }
    })
  }

  discardDraft(id: string): Promise<SkillDraft> {
    return this.write(() => {
      const ledger = this.store.ledger()
      const draft = ledger.drafts.find(candidate => candidate.id === id)
      if (draft === undefined || draft.status !== 'ready') throw new Error('only a draft waiting for review can be discarded')
      const now = this.clock().toISOString()
      draft.status = 'discarded'
      draft.updatedAt = now
      const suggestion = draft.suggestionId === undefined ? undefined : ledger.suggestions.find(candidate => candidate.id === draft.suggestionId)
      if (suggestion !== undefined && suggestion.status === 'review') { suggestion.status = 'pending'; delete suggestion.draftId; suggestion.updatedAt = now }
      this.store.saveLedger(ledger)
      return draft
    })
  }

  deleteDraft(id: string): Promise<{ deleted: string }> {
    return this.write(() => {
      const ledger = this.store.ledger()
      const index = ledger.drafts.findIndex(candidate => candidate.id === id)
      if (index < 0) throw new Error('draft not found: ' + id)
      const draft = ledger.drafts[index]!
      ledger.drafts.splice(index, 1)
      if (draft.suggestionId !== undefined) {
        const suggestion = ledger.suggestions.find(candidate => candidate.id === draft.suggestionId)
        if (suggestion?.draftId === draft.id) {
          delete suggestion.draftId
          if (suggestion.status === 'review') suggestion.status = 'pending'
          suggestion.updatedAt = this.clock().toISOString()
        }
      }
      this.store.saveLedger(ledger)
      return { deleted: id }
    })
  }

  reclaimOrphanDrafts(): Promise<{ reclaimed: number }> {
    return this.write(() => {
      const ledger = this.store.ledger()
      const before = ledger.suggestions.filter(suggestion => suggestion.status === 'drafting').length
      if (!expireSuggestions(ledger, this.clock())) return { reclaimed: 0 }
      this.store.saveLedger(ledger)
      const after = ledger.suggestions.filter(suggestion => suggestion.status === 'drafting').length
      return { reclaimed: Math.max(0, before - after) }
    })
  }

  reclaimStaleRuns(): Promise<{ reclaimed: number }> {
    return this.write(() => {
      const evals = this.store.evals()
      const now = this.clock()
      let reclaimed = 0
      for (const run of evals.runs) {
        if (run.status !== 'running' || Number.isFinite(Date.parse(run.startedAt)) && now.getTime() - Date.parse(run.startedAt) <= RUN_STALE_MS) continue
        run.status = 'interrupted'
        run.finishedAt = now.toISOString()
        run.error = 'Backtest exceeded its 45 minute deadline; run it again.'
        reclaimed++
      }
      if (reclaimed > 0) this.store.saveEvals(evals)
      return { reclaimed }
    })
  }

  targetContent(workspace: string | undefined, skillName: string, target: RunTarget): { content?: string; resources?: Array<{ path: string; content: string }>; target: RunTarget } {
    return this.withCatalog(() => {
      if (target.kind === 'none') return { target: { kind: 'none' } }
      if (target.kind === 'draft') {
        const ledger = this.store.ledger()
        const draft = ledger.drafts.find(candidate => candidate.id === target.draftId)
        if (draft === undefined || draft.skillName !== skillName) throw new Error('draft not found for this skill')
        const resourcesMap: Record<string, string> = {}
        if (draft.action === 'update') {
          const base = this.draftOriginal(ledger, draft).skill
          if (base !== undefined) Object.assign(resourcesMap, bundleTextMap(readSkillDocument(base).resourceFiles ?? []))
        }
        for (const change of draft.files ?? []) {
          if (change.action === 'delete') delete resourcesMap[change.path]
          else if (change.content !== undefined) resourcesMap[change.path] = change.content
        }
        const resources = toResourceList(resourcesMap)
        return {
          content: draft.content,
          ...(resources.length === 0 ? {} : { resources }),
          target: { kind: 'draft', draftId: draft.id, hash: sha256(skillDraftSignature(draft)) },
        }
      }
      if (target.kind === 'version') {
        const version = this.store.ledger().versions.find(candidate => candidate.id === target.versionId)
        if (version === undefined) throw new Error('version not found: ' + target.versionId)
        const versionResources = this.store.versionResources(version)
        const resources = versionResources === undefined ? [] : snapshotResourcePreview(versionResources)
        return {
          content: this.store.versionContent(version),
          ...(resources.length === 0 ? {} : { resources }),
          target: { kind: 'version', versionId: version.id, skillKey: version.skillKey, hash: version.hash },
        }
      }
      const ledger = target.draftId === undefined ? undefined : this.store.ledger()
      const draft = target.draftId === undefined ? undefined : ledger!.drafts.find(candidate => candidate.id === target.draftId && candidate.skillName === skillName)
      if (target.draftId !== undefined && draft === undefined) throw new Error('draft not found for this skill')
      const loaded = draft === undefined ? activeSkill(this.catalog(workspace), skillName) : this.requireOriginal(this.draftOriginal(ledger!, draft))
      if (loaded === undefined) throw new Error(`${skillName} has no file to test; test a draft or no skill`)
      const document = readSkillDocument(loaded)
      const resources = toResourceList(bundleTextMap(document.resourceFiles ?? []))
      return {
        content: document.content,
        ...(resources.length === 0 ? {} : { resources }),
        target: { kind: 'current', skillKey: loaded.key, hash: document.hash, ...(draft === undefined ? {} : { draftId: draft.id }) },
      }
    })
  }

  startRun(input: { skillName: string; target: RunTarget; caseIds: string[]; expectedCasesHash?: string; model?: BacktestRun['model']; signal?: AbortSignal }): Promise<BacktestRun> {
    return this.write(() => {
      input.signal?.throwIfAborted()
      const evals = this.store.evals()
      const cases = input.caseIds.map(id => evals.cases.find(entry => entry.id === id && entry.skillName === input.skillName))
      if (cases.length === 0 || cases.some(entry => entry === undefined)) throw new Error('a run needs at least one case of this skill')
      const casesHash = sha256(skillCaseSignature(cases as EvalCase[]))
      if (input.expectedCasesHash !== undefined && input.expectedCasesHash !== casesHash) throw new Error('Eval cases changed before this backtest started')
      const run: BacktestRun = {
        id: randomUUID(), skillName: input.skillName, target: input.target, status: 'running',
        progress: { done: 0, total: cases.length }, caseIds: input.caseIds, casesHash, ...(input.model === undefined ? {} : { model: input.model }), results: [], startedAt: this.clock().toISOString(),
      }
      evals.runs.unshift(run)
      this.store.saveEvals(evals)
      if (input.target.draftId !== undefined) {
        const ledger = this.store.ledger()
        const draft = ledger.drafts.find(candidate => candidate.id === input.target.draftId)
        if (draft !== undefined) draft.runIds = [...draft.runIds, run.id].slice(-12)
        this.store.saveLedger(ledger)
      }
      return run
    })
  }

  linkRun(draftId: string, runId: string): Promise<void> {
    return this.write(() => {
      const ledger = this.store.ledger()
      const draft = ledger.drafts.find(candidate => candidate.id === draftId)
      if (draft === undefined) throw new Error('draft not found: ' + draftId)
      if (!draft.runIds.includes(runId)) draft.runIds = [...draft.runIds, runId].slice(-12)
      this.store.saveLedger(ledger)
    })
  }

  progressRun(input: { id: string; result: CaseResult; signal?: AbortSignal }): Promise<BacktestRun> {
    return this.write(() => {
      input.signal?.throwIfAborted()
      const evals = this.store.evals()
      const run = evals.runs.find(candidate => candidate.id === input.id)
      if (run === undefined || run.status !== 'running') throw new Error('run is not running: ' + input.id)
      const result: CaseResult = {
        ...input.result,
        steps: input.result.steps.map(step => clip(step, 400)).slice(0, 20),
        answer: clip(input.result.answer, 2_000),
        checks: input.result.checks.map(check => ({ ...check, note: clip(check.note, 300) })),
        ...(input.result.summary === undefined ? {} : { summary: clip(input.result.summary, 500) }),
        ...(input.result.error === undefined ? {} : { error: clip(input.result.error, 500) }),
      }
      run.results = [...run.results.filter(existing => existing.caseId !== result.caseId), result]
      run.progress = { done: run.results.length, total: run.progress.total }
      this.store.saveEvals(evals)
      return run
    })
  }

  finishRun(input: { id: string; status: 'completed' | 'failed' | 'interrupted'; error?: string; signal?: AbortSignal }): Promise<BacktestRun> {
    return this.write(() => {
      input.signal?.throwIfAborted()
      const evals = this.store.evals()
      const run = evals.runs.find(candidate => candidate.id === input.id)
      if (run === undefined) throw new Error('run not found: ' + input.id)
      if (run.status !== 'running') return run
      run.status = input.status
      run.finishedAt = this.clock().toISOString()
      if (input.error !== undefined) run.error = clip(input.error, 500)
      if (run.results.length > 0) {
        const { passRate, score, errors } = runScore(run.results)
        delete run.passRate
        delete run.score
        Object.assign(run, passRate === undefined ? {} : { passRate }, score === undefined ? {} : { score }, errors > 0 ? { errors } : {})
      }
      this.store.saveEvals(evals)
      return run
    })
  }

  recordReview(workspace: string | undefined, input: ReviewRecordInput): Promise<ReviewRecordResult> {
    return this.write(() => {
      const ledger = this.store.ledger()
      const evals: EvalsFile = this.store.evals()
      const { result, trajectory, removedTrajectories } = admitReview({
        ledger, evals, policy: policyFrom(input.policy), catalog: this.catalog(workspace), now: this.clock(), id: randomUUID,
      }, input)
      this.store.saveTrajectory(trajectory)
      for (const id of removedTrajectories) this.store.deleteTrajectory(id)
      this.store.saveEvals(evals)
      this.store.saveLedger(ledger)
      return result
    })
  }

  trajectorySummary(trajectory: Trajectory): TrajectorySummary {
    return trajectorySummary(trajectory)
  }

  private registryRecords(): Array<RegistryRecord & { kind: MarketSourceKind }> {
    const stored = this.store.registries()
    const enabled = (id: string) => stored.find(record => record.id === id)?.enabled ?? true
    return [
      { id: OFFICIAL_REGISTRY_ID, kind: 'catalog', location: OFFICIAL_REGISTRY_URL, builtin: true, enabled: enabled(OFFICIAL_REGISTRY_ID) },
      { id: SKILLS_SH_ID, kind: 'search', location: SKILLS_SH_URL, builtin: true, enabled: enabled(SKILLS_SH_ID) },
      ...stored.filter(record => record.id !== OFFICIAL_REGISTRY_ID && record.id !== SKILLS_SH_ID).map(record => ({ ...record, kind: record.kind ?? 'catalog', builtin: false })),
    ]
  }

  private registryFile(record: RegistryRecord): { registry?: MarketRegistryFile; fetchedAt?: string; error?: string } {
    const cache = this.store.registryCache(record.id)
    if (cache?.registry !== undefined) return cache
    if (record.id === OFFICIAL_REGISTRY_ID) return { registry: bundledOfficialRegistry(), ...(cache?.error === undefined ? {} : { error: cache.error }) }
    return cache ?? {}
  }

  private loadSource(kind: MarketSourceKind, location: string, signal?: AbortSignal): Promise<MarketRegistryFile> {
    switch (kind) {
      case 'catalog': return loadRegistry(location, this.fetcher, signal)
      case 'well-known': return loadDiscovery(location, this.fetcher, signal)
      case 'github': return loadRepository(location, this.fetcher, signal)
      case 'search': return Promise.reject(new Error('a search source is searched, not listed'))
    }
  }

  private installIndices(catalog: SkillCatalog, installs: readonly MarketInstall[]): {
    activeByName: ReadonlyMap<string, SkillSummary>
    installByKey: ReadonlyMap<string, MarketInstall>
  } {
    const activeByName = new Map<string, SkillSummary>()
    for (const skill of catalog.skills) {
      if (skill.shadowedBy === undefined) activeByName.set(skill.name, skill)
    }
    const installByKey = new Map<string, MarketInstall>()
    for (const install of installs) {
      if (!installByKey.has(install.skillKey)) installByKey.set(install.skillKey, install)
    }
    return { activeByName, installByKey }
  }

  private installState(
    indices: { activeByName: ReadonlyMap<string, SkillSummary>; installByKey: ReadonlyMap<string, MarketInstall> },
    registry: string,
    name: string,
    version: string | undefined,
    sameOrigin?: (install: MarketInstall) => boolean,
  ): { state: MarketInstallState; skillKey?: string; installedVersion?: string } {
    const skill = indices.activeByName.get(name)
    if (skill === undefined) return { state: 'available' }
    const install = indices.installByKey.get(skill.key)
    const fromHere = install !== undefined && install.name === name && (install.registryId === registry || sameOrigin?.(install) === true)
    const state: MarketInstallState = !fromHere ? 'conflict'
      : skill.hash !== install!.hash ? 'modified'
      : version !== undefined && install!.version !== undefined && version !== install!.version ? 'update'
      : 'installed'
    return { state, skillKey: skill.key, ...(fromHere && install!.version !== undefined ? { installedVersion: install!.version } : {}) }
  }

  marketView(workspace: string | undefined): MarketView {
    const now = this.clock().getTime()
    const catalog = this.catalog(workspace)
    const installs = this.store.ledger().installs
    const indices = this.installIndices(catalog, installs)
    const registries: MarketRegistry[] = []
    const items: MarketItem[] = []
    const categories = new Map<string, MarketView['categories'][number]>()
    const stale: string[] = []
    for (const record of this.registryRecords()) {
      const file = record.kind === 'search' ? {} : this.registryFile(record)
      registries.push({
        id: record.id, kind: record.kind, location: record.location, builtin: record.builtin, enabled: record.enabled, entries: file.registry?.skills.length ?? 0,
        ...(file.registry?.name === undefined ? {} : { name: file.registry.name }),
        ...(file.registry?.description === undefined ? {} : { description: file.registry.description }),
        ...(file.registry?.homepage === undefined ? {} : { homepage: file.registry.homepage }),
        ...(file.fetchedAt === undefined ? {} : { fetchedAt: file.fetchedAt }),
        ...(file.error === undefined || record.builtin && file.fetchedAt === undefined ? {} : { error: file.error }),
      })
      if (!record.enabled || record.kind === 'search') continue
      if (file.fetchedAt === undefined || now - Date.parse(file.fetchedAt) > REGISTRY_REFRESH_MS) stale.push(record.id)
      for (const category of file.registry?.categories ?? []) if (!categories.has(category.id)) categories.set(category.id, category)
      for (const entry of file.registry?.skills ?? []) items.push({ ...entry, registryId: record.id, ...this.installState(indices, record.id, entry.name, entry.version) })
    }
    return { registries, categories: [...categories.values()], items, stale }
  }

  async searchMarket(workspace: string | undefined, query: string, signal?: AbortSignal): Promise<MarketSearchResult> {
    const text = query.trim().slice(0, 200)
    const index = this.registryRecords().find(record => record.id === SKILLS_SH_ID)!
    if (text.length < 2 || !index.enabled) return { query: text, items: [] }
    let found: Awaited<ReturnType<typeof searchSkillsSh>>
    try { found = await searchSkillsSh(text, this.fetcher, signal) } catch (error) {
      if (signal?.aborted === true) throw error
      return { query: text, items: [], error: error instanceof Error ? error.message : String(error) }
    }
    const catalog = this.catalog(workspace)
    const installs = this.store.ledger().installs
    const indices = this.installIndices(catalog, installs)
    return {
      query: text,
      items: found.map(skill => ({
        name: skill.name, description: '', source: { type: 'indexed', id: skill.id }, origin: skill.origin, installs: skill.installs, author: skill.origin.split('/')[0]!,
        registryId: SKILLS_SH_ID,
        ...this.installState(indices, SKILLS_SH_ID, skill.name, undefined, install => install.source.type === 'github' && install.source.repo === skill.origin),
      })),
    }
  }

  private entry(registry: string, name: string): { record: RegistryRecord; entry: MarketRegistryFile['skills'][number] } {
    const record = this.registryRecords().find(candidate => candidate.id === registry)
    if (record === undefined) throw new Error('unknown skill registry: ' + registry)
    const entry = this.registryFile(record).registry?.skills.find(candidate => candidate.name === name)
    if (entry === undefined) throw new Error(`${name} is not in registry ${registry}; refresh the market and try again`)
    return { record, entry }
  }

  private indexedEntry(id: string, signal?: AbortSignal): Promise<MarketEntry> {
    const parts = indexedParts(id)
    if (parts === undefined) throw new Error('not a skill id of skills.sh: ' + id)
    return resolveIndexed({ origin: parts.origin, skill: parts.skill, name: parts.skill }, this.fetcher, signal)
  }

  private buildMarketPreview(
    registryId: string,
    name: string,
    content: string,
    files: ReadonlyArray<{ path: string; bytes: number }>,
    options?: { audits?: MarketPreview['audits']; homepage?: string; partial?: boolean; truncated?: boolean },
  ): MarketPreview {
    const violations = marketBudgetViolations(files)
    return {
      registryId,
      name,
      content,
      files: files.slice(0, 200),
      totalFiles: files.length,
      totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
      ...(options?.truncated === true ? { truncated: true } : {}),
      ...(violations.length === 0 ? {} : { budgetViolations: violations }),
      ...(options?.audits === undefined ? {} : { audits: options.audits }),
      ...(options?.homepage === undefined ? {} : { homepage: options.homepage }),
      ...(options?.partial === true ? { partial: true } : {}),
    }
  }

  async marketPreview(registry: string, name: string, signal?: AbortSignal): Promise<MarketPreview> {
    if (registry === SKILLS_SH_ID) {
      const audits = skillsShAudits(name, this.fetcher, signal)
      try {
        const entry = await this.indexedEntry(name, signal)
        const [content, inspected] = await Promise.all([fetchSkillDocument(entry, '', this.fetcher, signal), inspectSkillFiles(entry, '', this.fetcher, signal)])
        return this.buildMarketPreview(registry, name, content, inspected.files, {
          audits: await audits,
          ...(entry.homepage === undefined ? {} : { homepage: entry.homepage }),
          truncated: inspected.truncated,
        })
      } catch (error) {
        if (signal?.aborted === true) throw error
        const snapshot = await skillsShSnapshot(name, this.fetcher, signal).catch(() => { throw error })
        return this.buildMarketPreview(
          registry,
          name,
          snapshot.find(file => file.path === 'SKILL.md')!.data.toString('utf8'),
          snapshot.map(file => ({ path: file.path, bytes: file.data.byteLength })),
          { audits: await audits, partial: true, homepage: `${SKILLS_SH_URL}/${name}` },
        )
      }
    }
    const { record, entry } = this.entry(registry, name)
    const [content, inspected] = await Promise.all([fetchSkillDocument(entry, record.location, this.fetcher, signal), inspectSkillFiles(entry, record.location, this.fetcher, signal)])
    return this.buildMarketPreview(registry, name, content, inspected.files, {
      ...(entry.homepage === undefined ? {} : { homepage: entry.homepage }),
      truncated: inspected.truncated,
    })
  }

  async refreshMarket(ids?: readonly string[], signal?: AbortSignal): Promise<MarketView['registries']> {
    const records = this.registryRecords().filter(record => record.enabled && record.kind !== 'search' && (ids === undefined || ids.includes(record.id)))
    const results = await Promise.all(records.map(async record => {
      try { return { record, registry: await this.loadSource(record.kind, record.location, signal) } } catch (error) { return { record, error: error instanceof Error ? error.message : String(error) } }
    }))
    await this.write(() => {
      const at = this.clock().toISOString()
      for (const result of results) {
        const previous = this.store.registryCache(result.record.id)
        this.store.saveRegistryCache(result.record.id, result.registry !== undefined
          ? { fetchedAt: at, registry: result.registry }
          : { ...(previous?.registry === undefined ? {} : { registry: previous.registry }), ...(previous?.fetchedAt === undefined ? {} : { fetchedAt: previous.fetchedAt }), error: result.error! })
      }
    })
    return this.marketView(undefined).registries
  }

  async addRegistry(input: string, signal?: AbortSignal): Promise<MarketRegistry> {
    const detected = detectSource(input)
    if (detected === undefined) throw new Error('add a GitHub repository (owner/repo), a website, or a JSON file by URL or absolute path')
    const taken = () => this.registryRecords().some(record => record.location === detected.location)
    if (taken()) throw new Error('this source is already added')
    let kind: MarketSourceKind
    let location = detected.location
    let registry: MarketRegistryFile
    if (detected.kind === 'json' || detected.kind === 'catalog') {
      const value = await loadJson(location, this.fetcher, signal)
      if (isPluginMarketplace(value)) {
        const repository = /^https?:\/\//u.test(location) ? marketplaceRepository(location) : undefined
        if (repository === undefined) throw new Error('a plugin marketplace is read from its GitHub repository; add the repository instead')
        kind = 'github'
        location = repository
        if (this.registryRecords().some(record => record.location === location)) throw new Error('this source is already added')
        registry = await loadRepository(location, this.fetcher, signal)
      } else if (isDiscoveryIndex(value)) {
        if (!/^https?:\/\//u.test(location)) throw new Error('an Agent Skills index is read from the site that publishes it')
        kind = 'well-known'
        registry = parseDiscovery(value, location)
      } else {
        kind = 'catalog'
        registry = parseRegistry(value).registry
      }
    } else {
      kind = detected.kind
      registry = await this.loadSource(kind, location, signal)
    }
    if (kind !== 'catalog' && registry.skills.length === 0) throw new Error('this source publishes no skill DSH can load')
    const id = await this.write(() => {
      const stored = this.store.registries()
      const added = stored.filter(record => record.id !== OFFICIAL_REGISTRY_ID && record.id !== SKILLS_SH_ID)
      if (added.some(record => record.location === location)) throw new Error('this source is already added')
      const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 56)
      const declared = kind === 'catalog' ? registry.id : kind === 'github' ? slug(parseGithub(location)!.repo) : slug(new URL(location).host)
      const id = registryId(location, declared === '' ? undefined : declared, new Set(added.map(record => record.id)))
      this.store.saveRegistries([...stored.filter(record => record.id === OFFICIAL_REGISTRY_ID || record.id === SKILLS_SH_ID), ...added, { id, kind, location, enabled: true, builtin: false }])
      this.store.saveRegistryCache(id, { fetchedAt: this.clock().toISOString(), registry })
      return id
    })
    return this.marketView(undefined).registries.find(record => record.id === id)!
  }

  removeRegistry(id: string): Promise<{ removed: string }> {
    return this.write(() => {
      if (id === OFFICIAL_REGISTRY_ID || id === SKILLS_SH_ID) throw new Error('a built-in source can be switched off, not removed')
      const records = this.store.registries()
      if (!records.some(record => record.id === id)) throw new Error('unknown skill registry: ' + id)
      this.store.saveRegistries(records.filter(record => record.id !== id))
      this.store.deleteRegistryCache(id)
      return { removed: id }
    })
  }

  toggleRegistry(id: string, enabled: boolean): Promise<MarketRegistry> {
    return this.write(() => {
      const records = this.registryRecords()
      const record = records.find(candidate => candidate.id === id)
      if (record === undefined) throw new Error('unknown skill registry: ' + id)
      this.store.saveRegistries(records.map(candidate => candidate.id === id ? { ...candidate, enabled } : candidate))
      return this.marketView(undefined).registries.find(candidate => candidate.id === id)!
    })
  }

  async installMarket(workspace: string | undefined, input: { registryId: string; name: string; root?: SkillRootKind; overwrite?: boolean }, signal?: AbortSignal): Promise<{ skill: SkillSummary; updated: boolean }> {
    const indexed = input.registryId === SKILLS_SH_ID
    const { record, entry } = indexed
      ? { record: this.registryRecords().find(candidate => candidate.id === SKILLS_SH_ID)!, entry: await this.indexedEntry(input.name, signal) }
      : this.entry(input.registryId, input.name)
    const files = await fetchSkillFiles(entry, record.location, this.fetcher, signal)
    const document = files.find(file => file.path === 'SKILL.md')!.data.toString('utf8')
    const name = indexed ? skillMeta(document)?.name ?? entry.name : entry.name
    validateSkillContent(document, name)
    return this.write(() => {
      const catalog = this.catalog(workspace)
      const ledger = this.store.ledger()
      const existing = activeSkill(catalog, name)
      const install = existing === undefined ? undefined : ledger.installs.find(candidate => candidate.skillKey === existing.key)
      if (existing !== undefined && (install === undefined || install.registryId !== record.id || install.name !== name)) {
        throw new Error(`a skill named ${name} already exists in ${existing.root}; it did not come from this market entry`)
      }
      if (existing !== undefined && existing.hash !== install!.hash && input.overwrite !== true) {
        throw new Error(`${name} was edited after it was installed; confirm to replace your changes`)
      }
      const root = existing?.root ?? input.root ?? this.defaultRoot(workspace)
      if (existing === undefined) requireWritableRoot(rootPath(catalog, root))
      const target = existing === undefined ? join(rootPath(catalog, root), name) : existing.layout === 'bundle' ? dirname(existing.path) : existing.path
      if (existing === undefined && (existsSync(target) || existsSync(target + '.md'))) throw new Error(`${name} already exists in this root`)
      const staged = stageFiles(this.store.stagingDirectory(), files)
      const previous = existing === undefined ? undefined : readFileSync(existing.path, 'utf8')
      let trashed: string | undefined
      try {
        if (existing !== undefined) trashed = this.store.trash(target, name, this.trashOrigin(existing, catalog))
        const finalTarget = existing?.layout === 'flat' ? join(dirname(target), name) : target
        moveInto(staged, finalTarget)
      } catch (error) {
        rmSync(staged, { recursive: true, force: true })
        if (trashed !== undefined && !existsSync(target)) try { renameSync(trashed, target) } catch { }
        this.invalidateCatalog()
        throw error
      }
      if (existing === undefined) this.linkCustomSkill(catalog, root, target, name)
      this.invalidateCatalog()
      const key = `${root}:${name}`
      const now = this.clock().toISOString()
      const hash = sha256(document)
      ledger.installs = [
        { skillKey: key, registryId: record.id, name, ...(entry.version === undefined ? {} : { version: entry.version }), source: entry.source, hash, files: files.length, installedAt: now } satisfies MarketInstall,
        ...ledger.installs.filter(candidate => candidate.skillKey !== key),
      ]
      this.recordVersion(ledger, key, document, 'install', previous, { note: `${record.id}/${indexed ? input.name : name}` })
      this.store.saveLedger(ledger)
      return { skill: findSkill(this.catalog(workspace), key), updated: existing !== undefined }
    })
  }

  installs(): MarketInstall[] {
    return this.store.ledger().installs
  }
}

function mergeEvidenceReferences(existing: readonly EvidenceReference[], incoming: readonly EvidenceReference[]): EvidenceReference[] {
  const byTrajectory = new Map<string, Set<number>>()
  for (const reference of [...existing, ...incoming]) {
    let steps = byTrajectory.get(reference.trajectoryId)
    if (steps === undefined) {
      steps = new Set()
      byTrajectory.set(reference.trajectoryId, steps)
    }
    for (const step of reference.steps) steps.add(step)
  }
  return [...byTrajectory.entries()].map(([trajectoryId, steps]) => ({
    trajectoryId,
    steps: [...steps].sort((a, b) => a - b),
  }))
}

function stageFiles(stagingRoot: string, files: readonly SkillFile[]): string {
  const directory = join(stagingRoot, randomUUID())
  for (const file of files) {
    const path = join(directory, ...file.path.split('/'))
    if (!path.startsWith(directory + sep)) throw new Error('a file of the skill escapes its folder: ' + file.path)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, file.data)
  }
  return directory
}

function moveInto(staged: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true })
  try {
    renameSync(staged, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    cpSync(staged, target, { recursive: true, errorOnExist: true })
    rmSync(staged, { recursive: true, force: true })
  }
}
