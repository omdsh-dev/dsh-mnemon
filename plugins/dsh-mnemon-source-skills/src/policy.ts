import { triageSuggestion } from './triage.ts'
import { DEFAULT_SKILLS_POLICY, EVOLUTION_SIGNALS, type AutoAdoptionEvent, type EvalCase, type EvolutionSignal, type ReviewLogEntry, type ReviewRecordInput, type ReviewRecordResult, type SkillCatalog, type SkillSuggestion, type SkillSummary, type SkillsPolicy, type Trajectory, type TrajectoryAnnotation, type TrajectorySummary } from './contracts.ts'
import { sameSuggestionSkill, skillOrigin } from './identity.ts'
import { isSkillName } from './frontmatter.ts'
import { MAX_CASES_PER_SKILL, MAX_TRAJECTORIES, type EvalsFile, type LedgerFile } from './store.ts'

const DISMISSED_COOLDOWN_MS = 24 * 60 * 60 * 1000
export const OPEN_STATUSES = new Set<SkillSuggestion['status']>(['pending', 'drafting', 'review'])

function bigrams(value: string): Map<string, number> {
  const text = value.toLowerCase().replace(/\s+/gu, ' ').trim()
  const grams = new Map<string, number>()
  const characters = [...text]
  for (let index = 0; index < characters.length - 1; index++) {
    const gram = characters[index]! + characters[index + 1]!
    grams.set(gram, (grams.get(gram) ?? 0) + 1)
  }
  return grams
}

function gramTotal(grams: ReadonlyMap<string, number>): number {
  let total = 0
  for (const count of grams.values()) total += count
  return total
}

function similarityWithPrecomputedRight(left: string, rightTrimmed: string, rightGrams: ReadonlyMap<string, number>, rightTotal: number): number {
  const a = bigrams(left)
  const total = gramTotal(a) + rightTotal
  if (total === 0) return left.trim() === rightTrimmed ? 1 : 0
  let shared = 0
  for (const [gram, count] of a) shared += Math.min(count, rightGrams.get(gram) ?? 0)
  return 2 * shared / total
}

export function similarity(left: string, right: string): number {
  const rightGrams = bigrams(right)
  return similarityWithPrecomputedRight(left, right.trim(), rightGrams, gramTotal(rightGrams))
}

export function normalizeSkillName(value: string): string | undefined {
  const name = value.trim().toLowerCase().replace(/[\s_]+/gu, '-').replace(/[^a-z0-9-]/gu, '').replace(/-+/gu, '-').replace(/^-|-$/gu, '')
  return isSkillName(name) ? name : undefined
}

function signals(values: readonly string[]): EvolutionSignal[] {
  return [...new Set(values.filter((value): value is EvolutionSignal => (EVOLUTION_SIGNALS as readonly string[]).includes(value)))]
}

function clip(value: string, maximum: number): string {
  const text = value.trim()
  return text.length <= maximum ? text : text.slice(0, maximum - 1) + '…'
}

const PROCESS_STARTED_AT = Date.now() - Math.round(process.uptime() * 1_000)
export const ORPHAN_DRAFT_ERROR = 'the host restarted while this draft was being written'

function orphanedDraft(suggestion: SkillSuggestion): boolean {
  const at = Date.parse(suggestion.updatedAt)
  return !Number.isFinite(at) || at < PROCESS_STARTED_AT
}

export function expireSuggestions(ledger: LedgerFile, now: Date): boolean {
  let changed = false
  const nowMs = now.getTime()
  let nowIso: string | undefined
  let reviewsById: Map<string, ReviewLogEntry> | undefined
  for (const suggestion of ledger.suggestions) {
    const lastAuto = suggestion.autoAdoption?.at(-1)
    if (lastAuto !== undefined && ['queued', 'drafting', 'backtesting', 'rewriting'].includes(lastAuto.stage)) {
      const lastAutoMs = Date.parse(lastAuto.at)
      if (!Number.isFinite(lastAutoMs) || lastAutoMs < PROCESS_STARTED_AT) {
        nowIso ??= now.toISOString()
        const event: AutoAdoptionEvent = { at: nowIso, stage: 'paused', attempt: lastAuto.attempt, reason: 'interrupted' }
        suggestion.autoAdoption = [...suggestion.autoAdoption!, event].slice(-16)
        reviewsById ??= new Map(ledger.reviews.map(entry => [entry.id, entry]))
        const review = suggestion.reviewId === undefined ? undefined : reviewsById.get(suggestion.reviewId)
        if (review !== undefined) review.autoAdoptions = [...(review.autoAdoptions ?? []), { ...event, suggestionId: suggestion.id, skillName: suggestion.skillName }].slice(-160)
        changed = true
      }
    }
    if (suggestion.status === 'pending' && Date.parse(suggestion.expiresAt) < nowMs) {
      nowIso ??= now.toISOString()
      suggestion.status = 'expired'
      suggestion.updatedAt = nowIso
      changed = true
    } else if (suggestion.status === 'drafting' && orphanedDraft(suggestion)) {
      nowIso ??= now.toISOString()
      suggestion.status = 'pending'
      suggestion.updatedAt = nowIso
      suggestion.lastError = ORPHAN_DRAFT_ERROR
      changed = true
    }
  }
  return changed
}

function summaryOf(trajectory: Trajectory): TrajectorySummary {
  const { steps: _steps, annotations: _annotations, reviewSummary: _summary, ...summary } = trajectory
  return summary
}

export function boundedTrajectories(ledger: LedgerFile, evals: EvalsFile): string[] {
  if (ledger.trajectories.length <= MAX_TRAJECTORIES) return []
  const cited = new Set<string>([
    ...ledger.suggestions.filter(suggestion => OPEN_STATUSES.has(suggestion.status)).flatMap(suggestion => suggestion.evidence.map(reference => reference.trajectoryId)),
    ...evals.cases.flatMap(entry => entry.origin.trajectoryId === undefined ? [] : [entry.origin.trajectoryId]),
  ])
  const order = ledger.trajectories
    .map(entry => ({ entry, createdAtMs: Date.parse(entry.createdAt) }))
    .sort((a, b) => a.createdAtMs - b.createdAtMs)
    .map(item => item.entry)
  const removable = [
    ...order.filter(entry => !entry.pinned && !cited.has(entry.id) && entry.outcome !== 'suggested'),
    ...order.filter(entry => !entry.pinned && !cited.has(entry.id) && entry.outcome === 'suggested'),
  ]
  const removed = removable.slice(0, ledger.trajectories.length - MAX_TRAJECTORIES).map(entry => entry.id)
  const removedSet = new Set(removed)
  ledger.trajectories = ledger.trajectories.filter(entry => !removedSet.has(entry.id))
  return removed
}

export function similarCase(cases: readonly EvalCase[], skillName: string, title: string, prompt: string): EvalCase | undefined {
  const candidate = `${title}\n${prompt}`
  const candidateTrimmed = candidate.trim()
  const candidateGrams = bigrams(candidate)
  const candidateTotal = gramTotal(candidateGrams)
  return cases.find(entry => entry.skillName === skillName
    && similarityWithPrecomputedRight(`${entry.title}\n${entry.prompt}`, candidateTrimmed, candidateGrams, candidateTotal) >= 0.8)
}

export function policyFrom(value: Partial<SkillsPolicy> | undefined): SkillsPolicy {
  const pick = (key: 'minConfidence' | 'expiryDays' | 'maxPendingPerSession', minimum: number, maximum: number): number => {
    const candidate = value?.[key]
    return typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= minimum && candidate <= maximum ? candidate : DEFAULT_SKILLS_POLICY[key]
  }
  const allowed = (key: 'allowCreate' | 'allowUpdate'): boolean => {
    const candidate = value?.[key]
    if (candidate !== undefined && typeof candidate !== 'boolean') throw new Error(`skills policy ${key} must be a boolean`)
    return candidate ?? true
  }
  return {
    allowCreate: allowed('allowCreate'),
    allowUpdate: allowed('allowUpdate'),
    minConfidence: pick('minConfidence', 0, 1),
    expiryDays: Math.round(pick('expiryDays', 1, 90)),
    maxPendingPerSession: Math.round(pick('maxPendingPerSession', 1, 20)),
  }
}

export interface AdmissionContext {
  ledger: LedgerFile
  evals: EvalsFile
  policy: SkillsPolicy
  catalog: SkillCatalog
  now: Date
  id: () => string
}

export function admitReview(context: AdmissionContext, input: ReviewRecordInput): { result: ReviewRecordResult; trajectory: Trajectory; removedTrajectories: string[] } {
  const { ledger, evals, policy, catalog, now } = context
  const at = now.toISOString()
  const reviewId = context.id()
  const trajectoryId = context.id()
  const stepIndexes = new Set(input.trajectory.steps.map(step => step.index))
  const steps = (values: readonly number[]) => [...new Set(values.filter(value => Number.isInteger(value) && stepIndexes.has(value)))].sort((a, b) => a - b)
  const skipped: ReviewRecordResult['skipped'] = []
  const allowed = (action: 'create' | 'update') => (action === 'create' ? policy.allowCreate : policy.allowUpdate) !== false
  const createdSuggestionIds: string[] = []
  let inserted = 0
  let updated = 0
  let casesAdded = 0
  expireSuggestions(ledger, now)
  const activeByName = new Map<string, SkillSummary>()
  for (const skill of catalog.skills) {
    if (skill.shadowedBy === undefined) activeByName.set(skill.name, skill)
  }

  const batch = new Map<string, ReviewRecordInput['suggestions'][number] & { skillName: string }>()
  for (const raw of input.suggestions) {
    const name = normalizeSkillName(raw.skillName)
    if (name === undefined) { skipped.push({ skillName: raw.skillName, action: raw.action, reason: 'invalid_name' }); continue }
    if (raw.action !== 'create' && raw.action !== 'update') { skipped.push({ skillName: name, action: String(raw.action), reason: 'invalid_action' }); continue }
    if (raw.summary.trim() === '' || !Number.isFinite(raw.confidence)) { skipped.push({ skillName: name, action: raw.action, reason: 'missing_or_invalid_fields' }); continue }
    if (steps(raw.steps).length === 0) { skipped.push({ skillName: name, action: raw.action, reason: 'no_evidence' }); continue }
    const existing = activeByName.get(name)
    const action = existing !== undefined ? 'update' : 'create'
    if (existing?.readOnly) { skipped.push({ skillName: name, action, reason: 'linked_skill' }); continue }
    if (existing?.evolutionDisabled) { skipped.push({ skillName: name, action, reason: 'evolution_disabled' }); continue }
    if (!allowed(action)) { skipped.push({ skillName: name, action, reason: 'suggestion_type_disabled' }); continue }
    if (raw.action === 'update' && existing === undefined) { skipped.push({ skillName: name, action: raw.action, reason: 'unknown_skill' }); continue }
    const key = `${name}::${action}`
    const previous = batch.get(key)
    if (previous === undefined || raw.confidence >= previous.confidence) batch.set(key, { ...raw, skillName: name, action })
  }

  const touched: SkillSuggestion[] = []
  for (const proposal of batch.values()) {
    const confidence = Math.min(1, Math.max(0, proposal.confidence))
    const cited = steps(proposal.steps)
    const evidence = { trajectoryId, steps: cited }
    if (confidence < policy.minConfidence) { skipped.push({ skillName: proposal.skillName, action: proposal.action, reason: 'low_confidence' }); continue }
    const skill = activeByName.get(proposal.skillName)
    const sameSkill = (suggestion: SkillSuggestion) => suggestion.skillName === proposal.skillName && suggestion.action === proposal.action
      && (skill === undefined || sameSuggestionSkill(ledger, suggestion, catalog, skill))
    const dismissed = ledger.suggestions.find(suggestion => sameSkill(suggestion)
      && suggestion.status === 'dismissed' && suggestion.sourceSessionId === input.review.sessionId && now.getTime() - Date.parse(suggestion.updatedAt) < DISMISSED_COOLDOWN_MS)
    if (dismissed !== undefined) { skipped.push({ skillName: proposal.skillName, action: proposal.action, reason: 'recently_dismissed' }); continue }
    const open = ledger.suggestions.find(suggestion => sameSkill(suggestion) && OPEN_STATUSES.has(suggestion.status))
    if (open !== undefined) {
      open.evidence = [...open.evidence, evidence].slice(-12)
      open.signals = signals([...open.signals, ...proposal.signals])
      if (open.status === 'pending' && confidence >= open.confidence) {
        open.summary = clip(proposal.summary, 600)
        if (proposal.rationale !== undefined && proposal.rationale.trim() !== '') open.rationale = clip(proposal.rationale, 2_000)
        open.confidence = confidence
        open.reviewId = reviewId
        if (skill !== undefined) { open.skillKey = skill.key; open.skillFileHash = skill.hash; open.origin = skillOrigin(catalog, skill) }
        updated++
      } else {
        skipped.push({ skillName: proposal.skillName, action: proposal.action, reason: open.status === 'pending' ? 'duplicate_lower_confidence' : 'in_progress' })
      }
      open.updatedAt = at
      touched.push(open)
      continue
    }
    const suggestion: SkillSuggestion = {
      id: context.id(),
      skillName: proposal.skillName,
      action: proposal.action,
      ...(proposal.action === 'create' && proposal.targetRoot !== undefined ? { targetRoot: proposal.targetRoot } : {}),
      summary: clip(proposal.summary, 600),
      ...(proposal.rationale === undefined || proposal.rationale.trim() === '' ? {} : { rationale: clip(proposal.rationale, 2_000) }),
      confidence,
      signals: signals(proposal.signals),
      evidence: [evidence],
      ...(skill === undefined ? {} : { skillKey: skill.key, skillFileHash: skill.hash, origin: skillOrigin(catalog, skill) }),
      sourceSessionId: input.review.sessionId,
      ...(input.review.sessionTitle === undefined ? {} : { sourceSessionTitle: input.review.sessionTitle }),
      reviewId,
      status: 'pending',
      createdAt: at,
      updatedAt: at,
      expiresAt: new Date(now.getTime() + policy.expiryDays * 24 * 60 * 60 * 1000).toISOString(),
    }
    ledger.suggestions.unshift(suggestion)
    createdSuggestionIds.push(suggestion.id)
    touched.push(suggestion)
    inserted++
  }

  const pending = ledger.suggestions.filter(suggestion => suggestion.status === 'pending' && suggestion.sourceSessionId === input.review.sessionId)
  if (pending.length > policy.maxPendingPerSession) {
    const excess = [...pending].sort((a, b) => a.confidence - b.confidence || Date.parse(a.createdAt) - Date.parse(b.createdAt)).slice(0, pending.length - policy.maxPendingPerSession)
    for (const suggestion of excess) { suggestion.status = 'expired'; suggestion.updatedAt = at }
  }

  const caseIds: string[] = []
  const caseCountBySkill = new Map<string, number>()
  for (const existingCase of evals.cases) {
    caseCountBySkill.set(existingCase.skillName, (caseCountBySkill.get(existingCase.skillName) ?? 0) + 1)
  }
  for (const raw of input.cases) {
    const name = normalizeSkillName(raw.skillName)
    const title = clip(raw.title, 120)
    const prompt = clip(raw.prompt, 4_000)
    const checks = raw.checks.filter(check => check.text.trim() !== '').slice(0, 8).map(check => ({ id: context.id(), text: clip(check.text, 300), must: check.must === true }))
    const cited = steps(raw.steps)
    if (name === undefined || title === '' || prompt === '' || checks.length === 0) { skipped.push({ skillName: raw.skillName, reason: 'invalid_case' }); continue }
    const existing = activeByName.get(name)
    if (existing?.evolutionDisabled) { skipped.push({ skillName: name, reason: 'evolution_disabled' }); continue }
    if (!allowed(existing === undefined ? 'create' : 'update')) { skipped.push({ skillName: name, reason: 'suggestion_type_disabled' }); continue }
    if (similarCase(evals.cases, name, title, prompt) !== undefined) { skipped.push({ skillName: name, reason: 'similar_case' }); continue }
    const currentCaseCount = caseCountBySkill.get(name) ?? 0
    if (currentCaseCount >= MAX_CASES_PER_SKILL) { skipped.push({ skillName: name, reason: 'case_limit' }); continue }
    if (!checks.some(check => check.must)) checks[0]!.must = true
    const suggestion = touched.find(entry => entry.skillName === name)
    const entry: EvalCase = {
      id: context.id(), skillName: name, title, prompt, checks,
      origin: { kind: 'review', trajectoryId, steps: cited, ...(suggestion === undefined ? {} : { suggestionId: suggestion.id }) },
      enabled: existing === undefined, createdAt: at, updatedAt: at,
    }
    evals.cases.unshift(entry)
    caseCountBySkill.set(name, currentCaseCount + 1)
    caseIds.push(entry.id)
    casesAdded++
  }

  const annotations: TrajectoryAnnotation[] = input.annotations
    .filter(annotation => stepIndexes.has(annotation.step) && (EVOLUTION_SIGNALS as readonly string[]).includes(annotation.signal))
    .slice(0, 60)
    .map(annotation => {
      const linked = touched.filter(suggestion => suggestion.evidence.some(reference => reference.trajectoryId === trajectoryId && reference.steps.includes(annotation.step))).map(suggestion => suggestion.id)
      return { step: annotation.step, signal: annotation.signal, note: clip(annotation.note, 400), ...(linked.length === 0 ? {} : { suggestionIds: linked }) }
    })
  const outcome = input.review.outcome === 'error' ? 'error' as const : touched.length > 0 || casesAdded > 0 ? 'suggested' as const : 'nothing' as const
  const trajectory: Trajectory = {
    ...input.trajectory,
    id: trajectoryId,
    annotations,
    annotationCount: annotations.length,
    signals: signals(annotations.map(annotation => annotation.signal)),
    suggestionIds: touched.map(suggestion => suggestion.id),
    caseIds,
    reviewId,
    outcome,
    pinned: false,
    createdAt: at,
    ...(input.review.summary === undefined ? {} : { reviewSummary: clip(input.review.summary, 600) }),
  }
  ledger.trajectories.unshift(summaryOf(trajectory))
  if (touched.length > 0) {
    const trajectoriesById = new Map(ledger.trajectories.map(entry => [entry.id, entry]))
    for (const suggestion of touched) suggestion.triage = triageSuggestion(suggestion, trajectoriesById)
  }
  const log: ReviewLogEntry = {
    ...input.review,
    id: reviewId,
    outcome,
    suggestions: inserted + updated,
    cases: casesAdded,
    trajectoryId,
    ...(touched.length === 0 ? {} : { suggestionIds: touched.map(suggestion => suggestion.id) }),
  }
  ledger.reviews.unshift(log)
  const removedTrajectories = boundedTrajectories(ledger, evals)
  return { result: { reviewId, trajectoryId, suggestionIds: touched.map(suggestion => suggestion.id), createdSuggestionIds, inserted, updated, casesAdded, skipped }, trajectory, removedTrajectories }
}

export function trajectorySummary(trajectory: Trajectory): TrajectorySummary {
  return summaryOf(trajectory)
}
