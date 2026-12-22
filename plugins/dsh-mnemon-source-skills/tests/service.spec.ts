import { lstatSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withMemoryStorageLock } from 'dsh-mnemon/extension-sdk'
import { sha256 } from '../src/catalog.ts'
import { skillCaseSignature, skillDraftSignature, type RunTarget, type ReviewRecordInput, type SkillSuggestion, type TrajectorySummary } from '../src/contracts.ts'
import { parseSkill, repairSkillFrontmatter, setFrontmatterKey, withInvocation } from '../src/frontmatter.ts'
import { SkillsService } from '../src/service.ts'
import type { LedgerFile } from '../src/store.ts'
import { triageSuggestion } from '../src/triage.ts'

let root: string
let home: string
let agents: string
let workspace: string
let data: string
let now: Date

function skill(name: string, description = `Use ${name}.`, extra = ''): string {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# ${name}\n\n1. Step one\n`
}

function write(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

function service(allowLinkedUpdates = false): SkillsService {
  return new SkillsService(data, { dshHome: home, agentsHome: agents, allowLinkedUpdates }, () => now)
}

function review(overrides: Partial<ReviewRecordInput> = {}): ReviewRecordInput {
  return {
    review: { at: now.toISOString(), sessionId: 'session-1', sessionTitle: 'Release notes', trigger: 'automatic', durationMs: 1200, outcome: 'suggested', summary: 'The user corrected the format twice.' },
    trajectory: {
      sessionId: 'session-1', sessionTitle: 'Release notes', startedAt: now.toISOString(), endedAt: now.toISOString(),
      stats: { turns: 3, userCharacters: 400, toolCalls: 4, toolFailures: 1, uniqueTools: 2, skills: ['release-notes'] },
      steps: [
        { index: 1, turn: 1, kind: 'user', text: 'Write release notes from the changelog' },
        { index: 2, turn: 1, kind: 'skill', text: 'release-notes', skill: { name: 'release-notes', by: 'model' } },
        { index: 3, turn: 1, kind: 'tool', text: 'git log failed', tool: { name: 'bash', ok: false, input: 'git log --oneline', error: 'not a git repository' } },
        { index: 4, turn: 2, kind: 'user', text: 'No, group them by component from now on' },
        { index: 5, turn: 2, kind: 'assistant', text: 'Grouped by component.' },
      ],
      annotations: [],
    },
    annotations: [{ step: 4, signal: 'correction', note: 'Grouping by component was missing' }, { step: 99, signal: 'directive', note: 'out of range' }],
    suggestions: [{ skillName: 'release-notes', action: 'update', summary: 'Group entries by component', rationale: 'The user corrected it.', confidence: 0.8, signals: ['correction', 'directive'], steps: [3, 4] }],
    cases: [{ skillName: 'release-notes', title: 'Group by component', prompt: 'Write release notes for v2 from this changelog', checks: [{ text: 'Entries are grouped by component', must: true }, { text: 'Breaking changes come first', must: false }], steps: [1, 4] }],
    ...overrides,
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mnemon-skills-'))
  home = join(root, 'dsh')
  agents = join(root, 'agents')
  workspace = join(root, 'project', 'packages', 'app')
  data = join(root, 'data')
  mkdirSync(join(root, 'project', '.git'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  now = new Date('2026-10-21T08:00:00.000Z')
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('skill catalog', () => {
  it('reads the four roots with DSH rules and marks the skill DSH loads', () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    write(join(home, 'skills', 'flat-skill.md'), skill('flat-skill'))
    write(join(home, 'skills', '.system', 'SKILL.md'), skill('system-skill'))
    write(join(home, 'skills', 'broken', 'SKILL.md'), '# no frontmatter\n')
    write(join(root, 'project', '.dsh', 'skills', 'release-notes', 'SKILL.md'), skill('release-notes', 'Project override.'))
    write(join(agents, 'skills', 'Bad_Name', 'SKILL.md'), skill('Bad_Name'))
    write(join(home, 'skills', 'release-notes', 'templates', 'note.md'), 'x')
    const catalog = service().catalogView(workspace)
    expect(catalog.projectRoot).toBe(join(root, 'project'))
    expect(catalog.skills.map(entry => entry.key)).toEqual(['user-dsh:flat-skill', 'project-dsh:release-notes', 'user-dsh:release-notes'])
    expect(catalog.skills.find(entry => entry.key === 'user-dsh:release-notes')?.shadowedBy).toBe('project-dsh:release-notes')
    expect(catalog.skills.find(entry => entry.key === 'user-dsh:release-notes')?.resources).toEqual(['templates/note.md'])
    expect(catalog.skills.find(entry => entry.key === 'user-dsh:flat-skill')?.layout).toBe('flat')
    expect(catalog.problems.map(problem => problem.reason)).toEqual(['missing YAML frontmatter', 'invalid skill name "Bad_Name"'])
    expect(service().catalogView(undefined).roots.map(entry => entry.kind)).toEqual(['user-dsh', 'user-agents'])
    const tooLong = 'a'.repeat(65)
    write(join(agents, 'skills', 'too-long', 'SKILL.md'), skill(tooLong))
    expect(service().catalogView(workspace).problems.map(problem => problem.reason)).toContain(`invalid skill name "${tooLong}"`)
  })

  it('switches a skill with DSH frontmatter keys and keeps every other byte', () => {
    const raw = skill('pdf', 'Make PDFs.', 'version: 1.0.0\n')
    const off = withInvocation(raw, { modelInvocable: false, userInvocable: false })
    expect(off).toBe('---\nname: pdf\ndescription: Make PDFs.\nversion: 1.0.0\ndisable-model-invocation: true\nuser-invocable: false\n---\n\n# pdf\n\n1. Step one\n')
    expect(withInvocation(off, { modelInvocable: true, userInvocable: true })).toBe(raw)
    expect(setFrontmatterKey(off, 'user-invocable', 'true')).toContain('user-invocable: true\n---')
  })
})

describe('skill writes', () => {
  it.each(['bundle', 'flat'] as const)('rejects oversized %s edits with recovery guidance and preserves the UTF-8 byte boundary', async layout => {
    const path = join(home, 'skills', ...(layout === 'bundle' ? ['pdf', 'SKILL.md'] : ['pdf.md']))
    const prefix = skill('pdf')
    const room = 65_536 - Buffer.byteLength(prefix)
    const content = prefix + '字'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3)
    write(path, prefix)
    const store = service()
    const before = store.skill(workspace, 'user-dsh:pdf')
    const saved = await store.saveSkill(workspace, { key: before.key, expectedHash: before.hash, content })
    expect(saved.bytes).toBe(65_536)
    expect(content.length).toBeLessThan(65_536)
    const versions = store.versions(before.key)
    await expect(store.saveSkill(workspace, { key: before.key, expectedHash: saved.hash, content: content + 'x' }))
      .rejects.toThrow(/65537.*UTF-8.*references\/.*single.*\.md/s)
    expect(readFileSync(path, 'utf8')).toBe(content)
    expect(store.versions(before.key)).toEqual(versions)
    expect(store.drafts()).toEqual([])
    expect(existsSync(join(home, 'skills', 'pdf', 'references'))).toBe(false)
    expect(store.skill(workspace, before.key).layout).toBe(layout)
  })

  it('fences on the file hash and keeps the original and each edit as versions', async () => {
    const path = join(home, 'skills', 'pdf', 'SKILL.md')
    write(path, skill('pdf'))
    const store = service()
    const before = store.skill(workspace, 'user-dsh:pdf')
    await expect(store.saveSkill(workspace, { key: 'user-dsh:pdf', content: skill('pdf', 'Edited.'), expectedHash: 'stale' })).rejects.toThrow(/changed since it was read/)
    await expect(store.saveSkill(workspace, { key: 'user-dsh:pdf', content: skill('other'), expectedHash: before.hash })).rejects.toThrow(/names "other"/)
    const saved = await store.saveSkill(workspace, { key: 'user-dsh:pdf', content: skill('pdf', 'Edited.'), expectedHash: before.hash })
    expect(saved.description).toBe('Edited.')
    const versions = store.versions('user-dsh:pdf')
    expect(versions.map(version => version.reason)).toEqual(['edit', 'original'])
    const toggled = await store.setInvocation(workspace, { key: 'user-dsh:pdf', modelInvocable: false, userInvocable: true, expectedHash: saved.hash })
    expect(toggled.invocation).toEqual({ modelInvocable: false, userInvocable: true })
    expect(readFileSync(path, 'utf8')).toContain('disable-model-invocation: true')
    const original = store.versions('user-dsh:pdf').find(version => version.reason === 'original')!
    const restored = await store.restoreVersion(workspace, { key: 'user-dsh:pdf', versionId: original.id, expectedHash: toggled.hash })
    expect(readFileSync(path, 'utf8')).toBe(skill('pdf'))
    expect(restored.description).toBe('Use pdf.')
  })

  it('creates in the chosen root and moves a deleted skill to the trash', async () => {
    const store = service()
    const created = await store.createSkill(workspace, { name: 'deploy-check', description: 'Check a deploy.', root: 'project-dsh' })
    expect(created.path).toBe(join(root, 'project', '.dsh', 'skills', 'deploy-check', 'SKILL.md'))
    await expect(store.createSkill(workspace, { name: 'deploy-check', description: 'Again.', root: 'project-dsh' })).rejects.toThrow(/already exists/)
    await expect(store.createSkill(workspace, { name: 'Deploy Check', description: 'x' })).rejects.toThrow(/lowercase/)
    const { trashedTo } = await store.deleteSkill(workspace, { key: created.key, expectedHash: created.hash })
    expect(existsSync(created.path)).toBe(false)
    expect(readFileSync(join(trashedTo, 'SKILL.md'), 'utf8')).toContain('name: deploy-check')
    expect(store.catalogView(workspace).skills).toEqual([])
  })
})

describe('review admission', () => {
  it.each([
    { allowCreate: true, allowUpdate: true },
    { allowCreate: true, allowUpdate: false },
    { allowCreate: false, allowUpdate: true },
    { allowCreate: false, allowUpdate: false },
  ])('enforces actual suggestion and case types with %j', async policy => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    const input = review()
    const result = await store.recordReview(workspace, review({
      policy,
      suggestions: [
        // Calling an existing skill a creation must not bypass the update switch.
        { ...input.suggestions[0]!, action: 'create' },
        { ...input.suggestions[0]!, action: 'create', skillName: 'incident-triage' },
      ],
      cases: [input.cases[0]!, { ...input.cases[0]!, skillName: 'incident-triage' }],
    }))
    const count = Number(policy.allowCreate) + Number(policy.allowUpdate)
    expect(result).toMatchObject({ inserted: count, updated: 0, casesAdded: count })
    expect(store.suggestions().map(entry => entry.action).sort()).toEqual([
      ...(policy.allowCreate ? ['create'] : []), ...(policy.allowUpdate ? ['update'] : []),
    ])
    expect(store.cases('release-notes')).toHaveLength(Number(policy.allowUpdate))
    expect(store.cases('incident-triage')).toHaveLength(Number(policy.allowCreate))
    expect(store.trajectory(result.trajectoryId!).outcome).toBe(count === 0 ? 'nothing' : 'suggested')
  })

  it('leaves an existing suggestion unchanged when its type is disabled', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const before = store.suggestions()
    now = new Date(now.getTime() + 1_000)
    const result = await store.recordReview(workspace, review({ policy: { allowUpdate: false } }))
    expect(result).toMatchObject({ inserted: 0, updated: 0, casesAdded: 0, suggestionIds: [] })
    expect(store.suggestions()).toEqual(before)
  })

  it.each(['allowCreate', 'allowUpdate'])('rejects malformed %s before writing review data', async key => {
    const store = service()
    await expect(store.recordReview(workspace, review({ policy: { [key]: 'false' } as never }))).rejects.toThrow('must be a boolean')
    expect(store.overview(workspace).counts).toMatchObject({ trajectories: 0, pending: 0, cases: 0 })
  })

  it('records the trajectory, links evidence, and adds proposed cases once', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    const result = await store.recordReview(workspace, review())
    expect(result).toMatchObject({ inserted: 1, updated: 0, casesAdded: 1 })
    const [suggestion] = store.suggestions()
    expect(suggestion).toMatchObject({ skillName: 'release-notes', action: 'update', status: 'pending', confidence: 0.8, signals: ['correction', 'directive'], skillKey: 'user-dsh:release-notes' })
    expect(suggestion!.evidence).toEqual([{ trajectoryId: result.trajectoryId, steps: [3, 4] }])
    const trajectory = store.trajectory(result.trajectoryId!)
    expect(trajectory.annotations).toEqual([{ step: 4, signal: 'correction', note: 'Grouping by component was missing', suggestionIds: [suggestion!.id] }])
    expect(trajectory).toMatchObject({ outcome: 'suggested', signals: ['correction'], suggestionIds: [suggestion!.id] })
    expect(store.cases('release-notes')[0]).toMatchObject({ title: 'Group by component', enabled: false, origin: { kind: 'review', trajectoryId: result.trajectoryId, steps: [1, 4], suggestionId: suggestion!.id } })

    now = new Date(now.getTime() + 60_000)
    const again = await store.recordReview(workspace, review({ suggestions: [{ ...review().suggestions[0]!, confidence: 0.7, summary: 'Lower' }] }))
    expect(again).toMatchObject({ inserted: 0, updated: 0, casesAdded: 0 })
    expect(again.skipped.map(entry => entry.reason)).toEqual(['duplicate_lower_confidence', 'similar_case'])
    expect(store.suggestions()[0]!.evidence).toHaveLength(2)
    expect(store.overview(workspace).counts).toMatchObject({ skills: 1, pending: 1, trajectories: 2, cases: 0 })
  })

  it('drops weak, uncited and recently dismissed proposals and keeps the session within its limit', async () => {
    const store = service()
    // The Host passes its admission settings with each review; out-of-range values fall back.
    const result = await store.recordReview(workspace, review({
      policy: { maxPendingPerSession: 2, minConfidence: 2 },
      cases: [],
      suggestions: [
        { skillName: 'Weak One', action: 'create', summary: 'Weak', confidence: 0.3, signals: [], steps: [1] },
        { skillName: 'uncited', action: 'create', summary: 'No steps', confidence: 0.9, signals: [], steps: [42] },
        { skillName: 'missing', action: 'update', summary: 'Unknown', confidence: 0.9, signals: [], steps: [1] },
        { skillName: 'Alpha Flow', action: 'create', summary: 'A', confidence: 0.7, signals: ['procedure'], steps: [1] },
        { skillName: 'beta-flow', action: 'create', summary: 'B', confidence: 0.9, signals: ['procedure'], steps: [1] },
        { skillName: 'gamma-flow', action: 'create', summary: 'C', confidence: 0.8, signals: ['procedure'], steps: [1] },
      ],
    }))
    expect(result.skipped.map(entry => entry.reason)).toEqual(['no_evidence', 'unknown_skill', 'low_confidence'])
    expect(store.suggestions(['pending']).map(entry => entry.skillName)).toEqual(['gamma-flow', 'beta-flow'])
    expect(store.suggestions(['expired']).map(entry => entry.skillName)).toEqual(['alpha-flow'])
    const beta = store.suggestions(['pending']).find(entry => entry.skillName === 'beta-flow')!
    await store.dismissSuggestion(beta.id)
    const blocked = await store.recordReview(workspace, review({ cases: [], suggestions: [{ skillName: 'beta-flow', action: 'create', summary: 'B again', confidence: 0.95, signals: [], steps: [1] }] }))
    expect(blocked.skipped.map(entry => entry.reason)).toEqual(['recently_dismissed'])
    now = new Date(now.getTime() + 8 * 24 * 60 * 60 * 1000)
    expect(store.suggestions(['pending'])).toEqual([])
  })
})

describe('evolution drafts and backtests', () => {
  it('keeps a project improvement bound to its origin across scopes and restarts', async () => {
    const path = join(root, 'project', '.dsh', 'skills', 'release-notes', 'SKILL.md')
    const other = join(root, 'other-project')
    const otherPath = join(other, '.dsh', 'skills', 'release-notes', 'SKILL.md')
    write(path, skill('release-notes', 'Original project.'))
    write(otherPath, skill('release-notes', 'Other project.'))
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes', 'User copy.'))
    const store = service()
    await store.recordReview(workspace, review())
    const suggestion = store.suggestions()[0]!
    for (const scope of [undefined, other, workspace]) {
      const reopened = service()
      expect(reopened.suggestion(scope, suggestion.id).skill?.path).toBe(path)
      expect(reopened.evidencePack(scope, { suggestionId: suggestion.id }).skill?.content).toBe(skill('release-notes', 'Original project.'))
    }
    const next = skill('release-notes', 'Improved original.')
    const draft = await service().recordDraft(other, { suggestionId: suggestion.id, skillName: 'release-notes', content: next, notes: '', changes: [], guidance: [] })
    expect(service().draft(undefined, draft.id).base?.path).toBe(path)
    expect(service().targetContent(other, 'release-notes', { kind: 'current', draftId: draft.id }).content).toBe(skill('release-notes', 'Original project.'))
    expect((await service().adoptDraft(other, draft.id)).skill.path).toBe(path)
    expect(readFileSync(path, 'utf8')).toBe(next)
    expect(readFileSync(otherPath, 'utf8')).toBe(skill('release-notes', 'Other project.'))
  })

  it('does not merge suggestions or supersede manual drafts for same-name project files', async () => {
    const first = join(root, 'project', '.dsh', 'skills', 'release-notes', 'SKILL.md')
    const other = join(root, 'other-project')
    write(first, skill('release-notes'))
    write(join(other, '.dsh', 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    await store.recordReview(other, review())
    expect(store.suggestions()).toHaveLength(2)
    const input = { skillName: 'release-notes', content: skill('release-notes', 'Draft.'), notes: '', changes: [], guidance: [] }
    const one = await store.recordDraft(workspace, input)
    const two = await store.recordDraft(other, input)
    expect(service().draft(undefined, one.id).draft.status).toBe('ready')
    expect(service().draft(undefined, two.id).base?.path).not.toBe(first)
    expect(store.evidencePack(workspace, { skill: 'release-notes' }).drafts.map(draft => draft.id)).toEqual([one.id])
  })

  it('keeps a user suggestion on its exact root when a project or higher-priority copy appears', async () => {
    const path = join(agents, 'skills', 'release-notes', 'SKILL.md')
    write(path, skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const suggestion = store.suggestions()[0]!
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes', 'DSH copy.'))
    write(join(root, 'project', '.dsh', 'skills', 'release-notes', 'SKILL.md'), skill('release-notes', 'Project copy.'))
    expect(store.suggestion(workspace, suggestion.id).skill?.path).toBe(path)
    const draft = await store.recordDraft(workspace, { suggestionId: suggestion.id, skillName: 'release-notes', content: skill('release-notes', 'Improved.'), notes: '', changes: [], guidance: [] })
    expect((await store.adoptDraft(workspace, draft.id)).skill.path).toBe(path)
  })

  it('does not turn a removed or moved original into a creation or another same-name update', async () => {
    const path = join(root, 'project', '.dsh', 'skills', 'release-notes', 'SKILL.md')
    write(path, skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const suggestion = store.suggestions()[0]!
    const input = { suggestionId: suggestion.id, skillName: 'release-notes', content: skill('release-notes', 'Improved.'), notes: '', changes: [], guidance: [] }
    const draft = await store.recordDraft(workspace, input)
    rmSync(path)
    write(join(root, 'project', '.dsh', 'skills', 'moved.md'), skill('release-notes'))
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    expect(store.suggestion(workspace, suggestion.id)).toMatchObject({ resolution: 'missing', hashCurrent: false })
    expect(store.suggestion(workspace, suggestion.id).skill).toBeUndefined()
    expect(store.draft(workspace, draft.id).base).toBeUndefined()
    expect(() => store.evidencePack(workspace, { suggestionId: suggestion.id })).toThrow(/deleted|moved/i)
    await expect(store.recordDraft(workspace, input)).rejects.toThrow(/deleted|moved/i)
    await expect(store.adoptDraft(workspace, draft.id)).rejects.toThrow(/deleted|moved/i)
  })

  it('recovers a legacy project suggestion and its draft from the exact review trajectory', async () => {
    const path = join(root, 'project', '.dsh', 'skills', 'release-notes', 'SKILL.md')
    const other = join(root, 'other-project')
    write(path, skill('release-notes'))
    write(join(other, '.dsh', 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    const input = review()
    await store.recordReview(workspace, { ...input, trajectory: { ...input.trajectory, workspace } })
    const suggestion = store.suggestions()[0]!
    const draft = await store.recordDraft(workspace, { suggestionId: suggestion.id, skillName: 'release-notes', content: skill('release-notes', 'Improved.'), notes: '', changes: [], guidance: [] })
    const ledger = store.store.ledger()
    delete ledger.suggestions[0]!.origin
    delete ledger.drafts[0]!.origin
    store.store.saveLedger(ledger)
    expect(service().suggestion(undefined, suggestion.id).skill?.path).toBe(path)
    expect(service().draft(other, draft.id).base?.path).toBe(path)
    expect((await service().adoptDraft(other, draft.id)).skill.path).toBe(path)
  })

  it('does not infer a missing legacy origin from same-name files or matching hashes', async () => {
    const path = join(root, 'project', '.dsh', 'skills', 'release-notes', 'SKILL.md')
    write(path, skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const suggestion = store.suggestions()[0]!
    const draft = await store.recordDraft(workspace, { suggestionId: suggestion.id, skillName: 'release-notes', content: skill('release-notes', 'Improved.'), notes: '', changes: [], guidance: [] })
    const ledger = store.store.ledger()
    delete ledger.suggestions[0]!.origin
    delete ledger.drafts[0]!.origin
    store.store.saveLedger(ledger)
    expect(service().suggestion(workspace, suggestion.id)).toMatchObject({ resolution: 'origin-unavailable', hashCurrent: false })
    expect(service().draft(workspace, draft.id)).toMatchObject({ resolution: 'origin-unavailable' })
    await expect(service().adoptDraft(workspace, draft.id)).rejects.toThrow(/original workspace.*recorded/i)
    expect(readFileSync(path, 'utf8')).toBe(skill('release-notes'))
  })

  it.each([true, false])('uses the exact legacy review origin and refuses mixed evidence without it (reviewId=%s)', async keepsReviewId => {
    const other = join(root, 'other-project')
    write(join(root, 'project', '.dsh', 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const path = join(other, '.dsh', 'skills', 'release-notes', 'SKILL.md')
    write(path, skill('release-notes'))
    const store = service()
    const input = review()
    await store.recordReview(workspace, { ...input, trajectory: { ...input.trajectory, workspace } })
    await store.recordReview(other, { ...input, trajectory: { ...input.trajectory, workspace: other } })
    const ledger = store.store.ledger()
    const [latest, earlier] = ledger.suggestions
    latest!.evidence.push(...earlier!.evidence)
    delete latest!.origin
    if (!keepsReviewId) delete latest!.reviewId
    store.store.saveLedger(ledger)
    const view = service().suggestion(workspace, latest!.id)
    if (keepsReviewId) expect(view.skill?.path).toBe(path)
    else expect(view.resolution).toBe('origin-unavailable')
  })

  it('keeps a manual redraft on the original file from another workspace', async () => {
    const path = join(root, 'project', '.dsh', 'skills', 'release-notes', 'SKILL.md')
    const other = join(root, 'other-project')
    write(path, skill('release-notes', 'Original.'))
    write(join(other, '.dsh', 'skills', 'release-notes', 'SKILL.md'), skill('release-notes', 'Other.'))
    const store = service()
    const input = { skillName: 'release-notes', content: skill('release-notes', 'First draft.'), notes: '', changes: [], guidance: [] }
    const first = await store.recordDraft(workspace, input)
    expect(store.evidencePack(other, { draftId: first.id }).skill?.path).toBe(path)
    const second = await store.recordDraft(other, { ...input, draftId: first.id, content: skill('release-notes', 'Second draft.') })
    expect(store.draft(undefined, second.id).base?.path).toBe(path)
    expect(store.draft(undefined, first.id).draft.status).toBe('discarded')
  })

  it.each([null, { path: 'relative/SKILL.md', workspace: '/project' }, { path: '/project/SKILL.md', workspace: 'relative' }])('rejects damaged persisted origin %j without reading the selected copy', async origin => {
    const path = join(root, 'project', '.dsh', 'skills', 'release-notes', 'SKILL.md')
    write(path, skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const suggestion = store.suggestions()[0]!
    const ledger = store.store.ledger()
    Object.assign(ledger.suggestions[0]!, { origin })
    store.store.saveLedger(ledger)
    expect(store.suggestion(workspace, suggestion.id).resolution).toBe('origin-unavailable')
    expect(() => store.evidencePack(workspace, { suggestionId: suggestion.id })).toThrow(/original workspace.*recorded/i)
    expect(readFileSync(path, 'utf8')).toBe(skill('release-notes'))
  })

  it('adopts an update draft under the base hash and records an evolution version', async () => {
    const path = join(home, 'skills', 'release-notes', 'SKILL.md')
    write(path, skill('release-notes'))
    const store = service()
    const { trajectoryId } = await store.recordReview(workspace, review())
    const suggestion = store.suggestions()[0]!
    await store.suggestionStatus({ id: suggestion.id, status: 'drafting' })
    const pack = store.evidencePack(workspace, { suggestionId: suggestion.id })
    expect(pack.excerpts[0]).toMatchObject({ trajectoryId, sessionTitle: 'Release notes' })
    expect(pack.excerpts[0]!.steps.map(step => step.index)).toEqual([2, 3, 4, 5])
    expect(pack.skill?.content).toBe(skill('release-notes'))
    await expect(store.recordDraft(workspace, { suggestionId: suggestion.id, skillName: 'release-notes', content: '# no frontmatter', notes: '', changes: [], guidance: [] })).rejects.toThrow(/would not load/)
    const next = skill('release-notes', 'Use release-notes; group by component.')
    const draft = await store.recordDraft(workspace, { suggestionId: suggestion.id, skillName: 'release-notes', content: next, notes: 'Groups by component.', changes: ['Group by component'], guidance: [] })
    expect(store.suggestion(workspace, suggestion.id)).toMatchObject({ suggestion: { status: 'review', draftId: draft.id }, hashCurrent: true })
    expect(store.draft(workspace, draft.id).base?.content).toBe(skill('release-notes'))
    const adopted = await store.adoptDraft(workspace, draft.id)
    expect(readFileSync(path, 'utf8')).toBe(next)
    expect(adopted.version).toMatchObject({ reason: 'evolution', draftId: draft.id, suggestionId: suggestion.id })
    expect(store.suggestions()[0]!.status).toBe('adopted')
    expect(store.versions('user-dsh:release-notes').map(version => version.reason)).toEqual(['evolution', 'original'])
  })

  it('refuses a stale update draft and creates a new skill from a create draft', async () => {
    const path = join(home, 'skills', 'release-notes', 'SKILL.md')
    write(path, skill('release-notes'))
    const store = service()
    const draft = await store.recordDraft(workspace, { skillName: 'release-notes', content: skill('release-notes', 'v2'), notes: '', changes: [], guidance: [] })
    write(path, skill('release-notes', 'edited by hand'))
    await expect(store.adoptDraft(workspace, draft.id)).rejects.toThrow(/changed since it was read/)
    const created = await store.recordDraft(workspace, { skillName: 'weekly-report', content: skill('weekly-report'), notes: 'New', changes: [], guidance: [], targetRoot: 'user-agents' })
    expect(created).toMatchObject({ action: 'create', targetRoot: 'user-agents' })
    const result = await store.adoptDraft(workspace, created.id)
    expect(result.skill.key).toBe('user-agents:weekly-report')
    expect(readdirSync(join(agents, 'skills'))).toEqual(['weekly-report'])
  })

  it.each([
    { targetRoot: 'project-dsh', root: undefined },
    { targetRoot: 'project-agents', root: undefined },
    { targetRoot: 'user-dsh', root: 'project-dsh' },
    { targetRoot: 'user-dsh', root: 'project-agents' },
  ] as const)('does not recreate a removed project at adoption: %j', async choice => {
    const store = service()
    const draft = await store.recordDraft(workspace, {
      skillName: 'weekly-report', content: skill('weekly-report'), notes: 'New', changes: [], guidance: [], targetRoot: choice.targetRoot,
    })
    const project = join(root, 'project')
    rmSync(project, { recursive: true })
    await expect(store.adoptDraft(workspace, draft.id, choice.root === undefined ? {} : { root: choice.root })).rejects.toThrow(/project.*unavailable/i)
    expect(existsSync(project)).toBe(false)
    expect(store.draft(workspace, draft.id).draft.status).toBe('ready')
    // A deliberate user-root override remains available after that refusal.
    const adopted = await store.adoptDraft(workspace, draft.id, { root: 'user-agents' })
    expect(adopted.skill.key).toBe('user-agents:weekly-report')
    expect(readFileSync(join(agents, 'skills', 'weekly-report', 'SKILL.md'), 'utf8')).toBe(skill('weekly-report'))
    expect(existsSync(project)).toBe(false)
  })

  it('scores a run from its case results', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const proposed = store.cases('release-notes')[0]!
    await store.saveCase({ ...proposed, enabled: true })
    const second = await store.saveCase({ skillName: 'release-notes', title: 'Breaking first', prompt: 'Notes with a breaking change', checks: [{ text: 'Breaking change first', must: false }] })
    expect(second.checks[0]!.must).toBe(true)
    const cases = store.cases('release-notes')
    const { target } = store.targetContent(workspace, 'release-notes', { kind: 'current' })
    const run = await store.startRun({ skillName: 'release-notes', target, caseIds: cases.map(entry => entry.id) })
    expect(run.progress).toEqual({ done: 0, total: 2 })
    await store.progressRun({ id: run.id, result: { caseId: cases[0]!.id, title: cases[0]!.title, verdict: 'pass', score: 1, checks: [], steps: ['a'], answer: 'ok' } })
    await store.progressRun({ id: run.id, result: { caseId: cases[1]!.id, title: cases[1]!.title, verdict: 'fail', score: 0.5, checks: [], steps: [], answer: 'no' } })
    const finished = await store.finishRun({ id: run.id, status: 'completed' })
    expect(finished).toMatchObject({ status: 'completed', passRate: 0.5, score: 0.75, progress: { done: 2, total: 2 } })
    expect(store.catalogView(workspace).stats['release-notes']).toMatchObject({ open: 1, cases: 2, lastPassRate: 0.5, lastScore: 0.75 })
  })

  it('flags a regression only when the live version scores below its own last backtest', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const [entry] = store.cases('release-notes')
    const draft = await store.recordDraft(workspace, { skillName: 'release-notes', content: skill('release-notes', 'Use release-notes, grouped.'), notes: 'Grouped.', changes: [], guidance: [] })
    const backtest = async (target: Parameters<SkillsService['startRun']>[0]['target'], score: number) => {
      now = new Date(now.getTime() + 1000)
      const run = await store.startRun({ skillName: 'release-notes', target, caseIds: [entry!.id] })
      await store.progressRun({ id: run.id, result: { caseId: entry!.id, title: entry!.title, verdict: score === 1 ? 'pass' : 'fail', score, checks: [], steps: [], answer: '' } })
      await store.finishRun({ id: run.id, status: 'completed' })
    }
    const { target: current } = store.targetContent(workspace, 'release-notes', { kind: 'current' })
    const regressions = () => store.overview(workspace).attention.filter(item => item.kind === 'regression').map(item => item.title)
    await backtest(current, 0.8)
    await backtest({ kind: 'draft', hash: 'h', draftId: draft.id }, 1)
    await backtest(current, 0.75)
    // A draft scoring higher than the live version is not a regression of the live version.
    expect(regressions()).toEqual([])
    await backtest(current, 0.5)
    expect(regressions()).toEqual(['75 → 50'])
  })
})

describe('model picks', () => {
  it('keeps the current draft linked when an older draft is deleted', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const suggestion = store.suggestions()[0]!
    const input = { suggestionId: suggestion.id, skillName: 'release-notes', content: skill('release-notes', 'Grouped.'), notes: '', changes: [], guidance: [] }
    const old = await store.recordDraft(workspace, input)
    const current = await store.recordDraft(workspace, input)

    await store.deleteDraft(old.id)
    expect(store.suggestion(workspace, suggestion.id).suggestion).toMatchObject({ status: 'review', draftId: current.id })
    expect(store.draft(workspace, current.id).draft.status).toBe('ready')

    await store.deleteDraft(current.id)
    const waiting = store.suggestion(workspace, suggestion.id).suggestion
    expect(waiting.status).toBe('pending')
    expect(waiting).not.toHaveProperty('draftId')
  })

  it('stores a global draft pick, a per-suggestion pick and a per-skill backtest pick, and clears each', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const suggestion = store.suggestions()[0]!
    expect(store.draftPreferences()).toEqual({ suggestionModels: {}, skillRunModels: {} })
    const route = { provider: 'buddy', model: 'deepseek-v4.1-flash' }
    expect(await store.setDraftPreference({ model: route })).toMatchObject({ model: route })
    expect(await store.setDraftPreference({ suggestionId: suggestion.id, model: route })).toMatchObject({ suggestionModels: { [suggestion.id]: route } })
    expect(await store.setDraftPreference({ slot: 'run', model: route })).toMatchObject({ runModel: route })
    expect(await store.setDraftPreference({ slot: 'run', skillName: 'release-notes', model: route })).toMatchObject({ skillRunModels: { 'release-notes': route } })
    // The picks survive a fresh service over the same directory: they are stored, not held in memory.
    expect(service().draftPreferences()).toMatchObject({ model: route, runModel: route, suggestionModels: { [suggestion.id]: route }, skillRunModels: { 'release-notes': route } })
    expect(await store.setDraftPreference({ model: null })).not.toHaveProperty('model')
    expect(await store.setDraftPreference({ suggestionId: suggestion.id, model: null })).toMatchObject({ suggestionModels: {} })
    expect(await store.setDraftPreference({ slot: 'run', model: null })).not.toHaveProperty('runModel')
    expect(await store.setDraftPreference({ slot: 'run', skillName: 'release-notes', model: null })).toMatchObject({ skillRunModels: {} })
    // A picker change is not ledger work: the revision an open page holds stays valid.
    expect(store.draftPreferences()).toEqual({ suggestionModels: {}, skillRunModels: {} })
  })

  it('deletes a suggestion with its draft and its pick, and refuses one a write still holds', async () => {
    // A write claimed now is not an orphan of the previous Host: the clock has to
    // sit after this process started, as it does in a real run.
    now = new Date()
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const suggestion = store.suggestions()[0]!
    const route = { provider: 'trae', model: 'deepseek-v4.1-flash' }
    await store.setDraftPreference({ suggestionId: suggestion.id, model: route })
    await store.suggestionStatus({ id: suggestion.id, status: 'drafting' })
    await expect(store.deleteSuggestion(suggestion.id)).rejects.toThrow(/a draft is being written/)
    await store.suggestionStatus({ id: suggestion.id, status: 'pending' })
    const draft = await store.recordDraft(workspace, { suggestionId: suggestion.id, skillName: 'release-notes', content: skill('release-notes', 'Grouped.'), notes: '', changes: [], guidance: [] })
    expect(await store.deleteSuggestion(suggestion.id)).toEqual({ deleted: suggestion.id })
    expect(store.suggestions().map(entry => entry.id)).toEqual([])
    expect(() => store.draft(workspace, draft.id)).toThrow()
    expect(store.draftPreferences().suggestionModels).toEqual({})
  })

  it('deletes processed suggestions across adopted, dismissed, expired, and invalidated states while preserving adopted skills and versions (#768)', async () => {
    const releasePath = join(home, 'skills', 'release-notes', 'SKILL.md')
    const lintPath = join(home, 'skills', 'changelog-lint', 'SKILL.md')
    write(releasePath, skill('release-notes'))
    write(lintPath, skill('changelog-lint'))
    const store = service()
    const input = review()
    input.suggestions = [
      { ...input.suggestions[0]!, skillName: 'release-notes', action: 'update' },
      { ...input.suggestions[0]!, skillName: 'dismissed-skill', action: 'create' },
      { ...input.suggestions[0]!, skillName: 'expired-skill', action: 'create' },
      { ...input.suggestions[0]!, skillName: 'changelog-lint', action: 'update' },
    ]
    await store.recordReview(workspace, input)
    const byName = new Map(store.suggestions().map(entry => [entry.skillName, entry.id]))
    const adoptedContent = skill('release-notes', 'Grouped by component.')
    const draft = await store.recordDraft(workspace, {
      suggestionId: byName.get('release-notes')!,
      skillName: 'release-notes',
      content: adoptedContent,
      notes: 'Adopted update.',
      changes: ['Grouped'],
      guidance: [],
    })
    await store.adoptDraft(workspace, draft.id)
    await store.dismissSuggestion(byName.get('dismissed-skill')!)
    const lintHash = store.skill(workspace, 'user-dsh:changelog-lint').hash
    await store.deleteSkill(workspace, { key: 'user-dsh:changelog-lint', expectedHash: lintHash })
    const ledgerPath = join(data, 'skills', 'ledger.json')
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as LedgerFile
    ledger.suggestions.find(entry => entry.id === byName.get('expired-skill'))!.expiresAt = '2001-01-01T00:00:00.000Z'
    writeFileSync(ledgerPath, JSON.stringify(ledger))

    expect(new Set(store.suggestions().map(entry => entry.status))).toEqual(new Set(['adopted', 'dismissed', 'expired', 'invalidated']))
    const versionsBefore = store.versions('user-dsh:release-notes')
    const casesBefore = store.cases()
    for (const id of byName.values()) {
      expect(await store.deleteSuggestion(id)).toEqual({ deleted: id })
    }
    expect(store.suggestions()).toEqual([])
    expect(store.drafts()).toEqual([])
    expect(readFileSync(releasePath, 'utf8')).toBe(adoptedContent)
    expect(store.versions('user-dsh:release-notes')).toEqual(versionsBefore)
    expect(store.cases()).toEqual(casesBefore)
    expect(store.trajectories().every(entry => entry.suggestionIds.length === 0)).toBe(true)
  })

  it('removes deleted suggestion links and counts from every review and trajectory without deleting evidence', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    const input = review()
    input.suggestions.push({ ...input.suggestions[0]!, skillName: 'release-checks', action: 'create' })
    await store.recordReview(workspace, input)
    await store.recordReview(workspace, input)
    const [removed, kept] = store.suggestions()
    expect(removed).toBeDefined()
    expect(kept).toBeDefined()
    const before = store.trajectories().map(entry => store.trajectory(entry.id))
    const cases = store.cases()
    for (const id of [removed!.id, kept!.id]) {
      await store.deleteSuggestion(id)
      const ids = id === removed!.id ? [kept!.id] : []
      // Check persisted index cleanup as well as the public read paths.
      const ledger = JSON.parse(readFileSync(join(data, 'skills', 'ledger.json'), 'utf8')) as LedgerFile
      for (const review of [...ledger.reviews, ...store.reviews()]) {
        expect(review.suggestions).toBe(ids.length)
        expect(review.suggestionIds).toEqual(ids.length === 0 ? undefined : ids)
      }
      expect(ledger.trajectories.map(entry => entry.suggestionIds)).toEqual([ids, ids])
      for (const [index, entry] of store.trajectories().entries()) {
        expect(entry.suggestionIds).toEqual(ids)
        const detail = store.trajectory(entry.id)
        expect(detail.suggestionIds).toEqual(ids)
        expect(detail.annotations.every(annotation => (annotation.suggestionIds ?? []).every(link => ids.includes(link)))).toBe(true)
        expect(detail.steps).toEqual(before[index]!.steps)
        expect(detail.annotations.map(({ suggestionIds: _, ...annotation }) => annotation)).toEqual(before[index]!.annotations.map(({ suggestionIds: _, ...annotation }) => annotation))
      }
      expect(store.cases()).toEqual(cases)
    }
  })

  it('filters legacy dangling links on read without changing the revision or writing files', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    const result = await store.recordReview(workspace, review())
    const live = result.suggestionIds[0]!
    const trajectoryId = result.trajectoryId!
    const ledgerPath = join(data, 'skills', 'ledger.json')
    const trajectoryPath = join(data, 'skills', 'trajectories', result.trajectoryId + '.json')
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as LedgerFile
    ledger.reviews[0]!.suggestionIds = [live, 'deleted-legacy']
    ledger.reviews[0]!.suggestions = 2
    ledger.trajectories[0]!.suggestionIds = [live, 'deleted-legacy']
    const trajectory = store.trajectory(trajectoryId)
    trajectory.suggestionIds = [live, 'deleted-legacy']
    trajectory.annotations[0]!.suggestionIds = ['deleted-legacy']
    writeFileSync(ledgerPath, JSON.stringify(ledger))
    writeFileSync(trajectoryPath, JSON.stringify(trajectory))
    const originalLedger = readFileSync(ledgerPath, 'utf8')
    const originalTrajectory = readFileSync(trajectoryPath, 'utf8')
    const revision = store.revision(workspace)
    expect(store.reviews()[0]).toMatchObject({ suggestions: 1, suggestionIds: [live] })
    expect(store.trajectories()[0]!.suggestionIds).toEqual([live])
    expect(store.suggestion(workspace, live).trajectories[0]!.suggestionIds).toEqual([live])
    expect(store.trajectory(trajectoryId).suggestionIds).toEqual([live])
    expect(store.trajectory(trajectoryId).annotations[0]!.suggestionIds).toBeUndefined()
    expect(store.evidencePack(workspace, { suggestionId: live }).excerpts[0]!.annotations[0]!.suggestionIds).toBeUndefined()
    expect(store.revision(workspace)).toBe(revision)
    expect(readFileSync(ledgerPath, 'utf8')).toBe(originalLedger)
    expect(readFileSync(trajectoryPath, 'utf8')).toBe(originalTrajectory)
    // The next ordinary locked write persists the normalized index.
    await store.pinTrajectory(trajectoryId, true)
    const saved = JSON.parse(readFileSync(ledgerPath, 'utf8')) as LedgerFile
    expect(saved.reviews[0]).toMatchObject({ suggestions: 1, suggestionIds: [live] })
    expect(saved.trajectories[0]!.suggestionIds).toEqual([live])
  })

  it('preserves evidence-only review counts and legacy reviews with no suggestion links', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const input = review()
    input.suggestions[0]!.confidence = 0.75
    await store.recordReview(workspace, input)
    expect(store.reviews()[0]).toMatchObject({ suggestions: 0, suggestionIds: [store.suggestions()[0]!.id] })
    const ledgerPath = join(data, 'skills', 'ledger.json')
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as LedgerFile
    delete ledger.reviews[1]!.suggestionIds
    writeFileSync(ledgerPath, JSON.stringify(ledger))
    expect(store.reviews()[1]).toMatchObject({ suggestions: 1 })
    await store.deleteSuggestion(store.suggestions()[0]!.id)
    expect(store.reviews().map(entry => entry.suggestions)).toEqual([0, 1])
  })

  it('puts a suggestion whose draft write died with the previous Host back to pending', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    const suggestion = store.suggestions()[0]!
    await store.suggestionStatus({ id: suggestion.id, status: 'drafting' })
    // The write was claimed before this Host started, so nothing is writing it now.
    const ledger = JSON.parse(readFileSync(join(data, 'skills', 'ledger.json'), 'utf8')) as { suggestions: Array<{ id: string; updatedAt: string }> }
    ledger.suggestions.find(entry => entry.id === suggestion.id)!.updatedAt = '2001-01-01T00:00:00.000Z'
    writeFileSync(join(data, 'skills', 'ledger.json'), JSON.stringify(ledger))
    expect(store.suggestions(['drafting'])).toHaveLength(0)
    expect(store.suggestion(workspace, suggestion.id).suggestion).toMatchObject({ status: 'pending', lastError: /the host restarted while this draft was being written/u })
    // And it is a suggestion the page can act on again: dismiss works where it refused before.
    await store.dismissSuggestion(suggestion.id)
    expect(store.suggestion(workspace, suggestion.id).suggestion.status).toBe('dismissed')
  })
})


describe('draft and backtest recovery', () => {
  it('reports a changed original before adoption and regenerates from its current hash', async () => {
    const path = join(home, 'skills', 'release-notes', 'SKILL.md')
    write(path, skill('release-notes'))
    const store = service()
    const input = { skillName: 'release-notes', content: skill('release-notes', 'Candidate.'), notes: '', changes: [], guidance: [] }
    const draft = await store.recordDraft(workspace, input)
    write(path, skill('release-notes', 'New current file.'))
    expect(store.draft(workspace, draft.id).conflict).toBe('base-changed')
    await expect(store.adoptDraft(workspace, draft.id)).rejects.toThrow('changed since it was read')
    await store.updateDraft({ id: draft.id, content: input.content })
    expect(store.draft(workspace, draft.id).conflict).toBe('base-changed')
    const current = store.evidencePack(workspace, { draftId: draft.id }).skill!
    await expect(store.recordDraft(workspace, { ...input, draftId: draft.id, expectedBaseHash: draft.baseHash! })).rejects.toThrow('changed while')
    const next = await store.recordDraft(workspace, { ...input, draftId: draft.id, expectedBaseHash: current.hash })
    expect(store.draft(workspace, next.id).conflict).toBeUndefined()
    await store.adoptDraft(workspace, next.id)
    expect(readFileSync(path, 'utf8')).toBe(input.content)
  })

  it('shows a newly existing target and converts a regenerated creation into an update', async () => {
    const store = service()
    const input = { skillName: 'release-notes', content: skill('release-notes'), notes: '', changes: [], guidance: [] }
    const draft = await store.recordDraft(workspace, input)
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes', 'Installed elsewhere.'))
    expect(store.draft(workspace, draft.id).conflict).toBe('target-exists')
    await expect(store.recordDraft(workspace, { ...input, expectedBaseHash: null })).rejects.toThrow('changed while')
    const pack = store.evidencePack(workspace, { draftId: draft.id })
    const next = await store.recordDraft(workspace, { ...input, draftId: draft.id, expectedBaseHash: pack.skill!.hash })
    expect(next.action).toBe('update')
    expect(next.baseHash).toBe(pack.skill!.hash)
  })

  it('persists stale runs, preserves recent runs, and rejects late progress and settlement', async () => {
    const store = service()
    const entry = await store.saveCase({ skillName: 'release-notes', title: 'Case', prompt: 'Test', enabled: true, checks: [{ text: 'Pass', must: true }] })
    const old = await store.startRun({ skillName: 'release-notes', target: { kind: 'none' }, caseIds: [entry.id] })
    now = new Date(now.getTime() + 46 * 60_000)
    const fresh = await store.startRun({ skillName: 'release-notes', target: { kind: 'none' }, caseIds: [entry.id] })
    expect(await store.reclaimStaleRuns()).toEqual({ reclaimed: 1 })
    expect(service().store.evals().runs.find(run => run.id === old.id)).toMatchObject({ status: 'interrupted', finishedAt: now.toISOString() })
    expect(store.run(fresh.id).status).toBe('running')
    expect((await store.finishRun({ id: old.id, status: 'completed' })).status).toBe('interrupted')
    await expect(store.progressRun({ id: old.id, result: { caseId: entry.id, title: 'Case', verdict: 'pass', score: 1, checks: [], steps: [], answer: '' } })).rejects.toThrow('not running')
    expect(await store.reclaimStaleRuns()).toEqual({ reclaimed: 0 })
  })

  it('updates revision on eval mutations without rewriting ledger.json and reads ledger once in trajectories()', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    await store.recordReview(workspace, review())
    await store.recordReview(workspace, review({ trajectory: { ...review().trajectory, sessionId: 'session-2', stats: { ...review().trajectory.stats, skills: [] } } }))
    const ledgerGenerationBefore = store.store.ledger().generation
    let rev = store.revision(workspace)

    const saved = await store.saveCase({ skillName: 'release-notes', title: 'Fast check', prompt: 'Run check', checks: [{ text: 'Checks', must: true }] })
    expect(store.revision(workspace)).not.toBe(rev)
    rev = store.revision(workspace)

    const run = await store.startRun({ skillName: 'release-notes', target: { kind: 'none' }, caseIds: [saved.id] })
    expect(store.revision(workspace)).not.toBe(rev)
    rev = store.revision(workspace)

    await store.progressRun({ id: run.id, result: { caseId: saved.id, title: saved.title, verdict: 'pass', score: 1, checks: [], steps: [], answer: 'ok' } })
    expect(store.revision(workspace)).not.toBe(rev)
    rev = store.revision(workspace)

    await store.finishRun({ id: run.id, status: 'completed' })
    expect(store.revision(workspace)).not.toBe(rev)
    expect(store.store.ledger().generation).toBe(ledgerGenerationBefore)

    const spy = vi.spyOn(store.store, 'ledger')
    expect(store.trajectories({ skill: 'release-notes' })).toHaveLength(2)
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })
})

describe('Source-owned automatic adoption', () => {
  async function measured(reserve = false) {
    now = new Date()
    const store = service()
    const path = join(home, 'skills', 'release-notes', 'SKILL.md')
    const original = skill('release-notes')
    write(path, original)
    const record = await store.recordReview(workspace, review())
    const suggestion = store.suggestions()[0]!
    const reservation = reserve ? await store.reserveAutomatic(workspace, suggestion.id, 2, 'UTC') : undefined
    const draft = await store.recordDraft(workspace, { suggestionId: suggestion.id, skillName: 'release-notes', content: original + '\n2. Group by component.\n', notes: '', changes: [], guidance: [] })
    const confirmed = await store.saveCase({ ...store.cases('release-notes')[0]!, enabled: true })
    const cases = [confirmed]
    const casesHash = sha256(skillCaseSignature(cases))
    const model = { provider: 'test', model: 'test-model', reasoningEffort: 'high' }
    const run = async (target: RunTarget) => {
      const current = await store.startRun({ skillName: draft.skillName, target: store.targetContent(workspace, draft.skillName, target).target, caseIds: cases.map(entry => entry.id), model, expectedCasesHash: casesHash })
      for (const entry of cases) await store.progressRun({ id: current.id, result: { caseId: entry.id, title: entry.title, verdict: 'pass', score: 1, fullyGraded: true, checks: entry.checks.map(check => ({ checkId: check.id, pass: true, note: 'measured' })), steps: ['Read changelog'], answer: 'Grouped notes' } })
      return store.finishRun({ id: current.id, status: 'completed' })
    }
    const baseline = await run({ kind: 'current', draftId: draft.id })
    const candidate = await run({ kind: 'draft', draftId: draft.id })
    const automatic = { ...(reservation?.allowed === true ? { reservationId: reservation.reservationId } : {}), draftHash: sha256(draft.content), baselineRunId: baseline.id, draftRunId: candidate.id, casesHash, attempt: 1 }
    return { store, path, original, record, suggestion, draft, cases, baseline, candidate, automatic }
  }

  it('returns only newly created suggestions for automatic admission', async () => {
    const state = await measured()
    expect(state.record.createdSuggestionIds).toEqual([state.suggestion.id])
    const next = await state.store.recordReview(workspace, review())
    expect(next.createdSuggestionIds).toEqual([])
    expect(next.suggestionIds).toContain(state.suggestion.id)
  })

  it('requires the original reservation at commit without charging again', async () => {
    const state = await measured(true)
    expect(state.automatic.reservationId).toBeTruthy()
    await expect(state.store.adoptDraft(workspace, state.draft.id, { automatic: { ...state.automatic, reservationId: 'wrong-reservation' } })).rejects.toThrow('reservation')
    expect(readFileSync(state.path, 'utf8')).toBe(state.original)
    await state.store.adoptDraft(workspace, state.draft.id, { automatic: state.automatic })
    expect(state.store.store.autoAdoptionBudget()).toHaveLength(1)
    expect(readFileSync(state.path, 'utf8')).toBe(state.draft.content)
  })

  it('adopts through the existing version path and records both scores in the review log', async () => {
    const state = await measured()
    await state.store.adoptDraft(workspace, state.draft.id, { automatic: state.automatic })
    expect(readFileSync(state.path, 'utf8')).toBe(state.draft.content)
    expect(state.store.versions('user-dsh:release-notes')).toHaveLength(2)
    expect(state.store.suggestions()[0]?.autoAdoption?.at(-1)).toMatchObject({ stage: 'adopted', baselineScore: 1, draftScore: 1 })
  })

  it.each(['draft', 'case', 'file', 'missing-result', 'missing-grade', 'run-model', 'run-effort', 'wrong-target', 'partial-run', 'failed-check'] as const)('keeps the skill unchanged if %s changes before adoption', async kind => {
    const state = await measured()
    if (kind === 'draft') await state.store.updateDraft({ id: state.draft.id, content: state.draft.content + '\n3. A human edit.\n' })
    if (kind === 'case') { const entry = state.cases[0]!; await state.store.saveCase({ ...entry, prompt: entry.prompt + ' A new requirement.' }) }
    if (kind === 'file') write(state.path, state.original + '\n3. A human file edit.\n')
    if (!['draft', 'case', 'file'].includes(kind)) {
      const evals = state.store.store.evals()
      const candidate = evals.runs.find(run => run.id === state.candidate.id)!
      if (kind === 'missing-result') candidate.results = []
      if (kind === 'missing-grade') delete candidate.results[0]!.fullyGraded
      if (kind === 'run-model') candidate.model!.model = 'different'
      if (kind === 'run-effort') candidate.model!.reasoningEffort = 'low'
      if (kind === 'wrong-target') candidate.target = { kind: 'current', hash: state.automatic.draftHash }
      if (kind === 'partial-run') candidate.status = 'running'
      if (kind === 'failed-check') { candidate.results[0]!.checks[0]!.pass = false; candidate.results[0]!.score = 1 / 3; candidate.results[0]!.verdict = 'fail' }
      state.store.store.saveEvals(evals)
    }
    const before = readFileSync(state.path, 'utf8')
    await expect(state.store.adoptDraft(workspace, state.draft.id, { automatic: state.automatic })).rejects.toThrow(/changed|hash|modified|manual review/)
    expect(readFileSync(state.path, 'utf8')).toBe(before)
    expect(state.store.suggestions()[0]?.status).toBe('review')
  })

  it('honors cancellation after waiting for the Source write lock', async () => {
    const state = await measured()
    let unlock!: () => void
    let entered!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    const lock = withMemoryStorageLock(state.store.store.directory, async () => {
      entered()
      await new Promise<void>(resolve => { unlock = resolve })
    })
    await ready
    const controller = new AbortController()
    const adoption = state.store.adoptDraft(workspace, state.draft.id, { automatic: state.automatic, signal: controller.signal })
    controller.abort(new Error('automatic adoption disabled'))
    unlock()
    await expect(adoption).rejects.toThrow('automatic adoption disabled')
    await lock
    expect(readFileSync(state.path, 'utf8')).toBe(state.original)
  })

  it('marks abandoned automatic activity paused after restart without resuming adoption', async () => {
    const state = await measured()
    const ledger = state.store.store.ledger()
    ledger.suggestions[0]!.autoAdoption = [{ at: '2000-01-01T00:00:00.000Z', stage: 'backtesting', attempt: 1 }]
    state.store.store.saveLedger(ledger)
    await service().reclaimOrphanDrafts()
    const recovered = service().suggestions()[0]!
    expect(recovered.status).toBe('review')
    expect(recovered.autoAdoption?.at(-1)).toMatchObject({ stage: 'paused', reason: 'interrupted' })
    expect(readFileSync(state.path, 'utf8')).toBe(state.original)
  })

  it('does not overwrite a manually edited draft when an automatic rewrite returns late', async () => {
    const state = await measured()
    const expectedDraft = { id: state.draft.id, hash: sha256(state.draft.content) }
    await state.store.suggestionStatus({ id: state.suggestion.id, status: 'drafting', expectedDraft })
    await state.store.updateDraft({ id: state.draft.id, content: state.draft.content + '\n3. Human instruction.\n' })
    await expect(state.store.recordDraft(workspace, { suggestionId: state.suggestion.id, draftId: state.draft.id, skillName: state.draft.skillName, content: state.draft.content + '\n4. Late automatic rewrite.\n', notes: '', changes: [], guidance: [], expectedDraft })).rejects.toThrow('changed')
    expect(state.store.draft(workspace, state.draft.id).draft.content).toContain('Human instruction')
  })
})

describe('cancelled writes waiting for the Skills Source lock', () => {
  it.each(['suggestion', 'draft', 'start', 'progress', 'finish'] as const)('does not publish a late %s after cancellation', async operation => {
    now = new Date()
    const store = service()
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const record = await store.recordReview(workspace, review())
    const entry = store.cases('release-notes')[0]!
    const run = await store.startRun({ skillName: 'release-notes', target: { kind: 'none' }, caseIds: [entry.id] })
    const beforeLedger = store.store.ledger()
    const beforeEvals = store.store.evals()
    let entered!: () => void
    let unlock!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    const lock = withMemoryStorageLock(store.store.directory, async () => {
      entered()
      await new Promise<void>(resolve => { unlock = resolve })
    })
    await ready
    const controller = new AbortController()
    const signal = controller.signal
    const pending = operation === 'suggestion' ? store.suggestionStatus({ id: record.suggestionIds[0]!, status: 'drafting', signal })
      : operation === 'draft' ? store.recordDraft(workspace, { suggestionId: record.suggestionIds[0]!, skillName: 'release-notes', content: skill('release-notes', 'Late draft'), notes: '', changes: [], guidance: [], signal })
      : operation === 'start' ? store.startRun({ skillName: 'release-notes', target: { kind: 'none' }, caseIds: [entry.id], signal })
      : operation === 'progress' ? store.progressRun({ id: run.id, result: { caseId: entry.id, title: entry.title, verdict: 'pass', score: 1, checks: [], steps: [], answer: 'Late result' }, signal })
      : store.finishRun({ id: run.id, status: 'completed', signal })
    controller.abort(new Error('task cancelled before its write lock'))
    unlock()
    await expect(pending).rejects.toThrow('task cancelled before its write lock')
    await lock
    expect(store.store.ledger()).toEqual(beforeLedger)
    expect(store.store.evals()).toEqual(beforeEvals)
  })
})


describe('persistent automatic candidate quota', () => {
  async function candidates(count = 3) {
    const store = service()
    const result = await store.recordReview(workspace, review({ suggestions: Array.from({ length: count }, (_, index) => ({
      action: 'create' as const, skillName: `quota-candidate-${index}`, summary: 'Reusable fixture.', confidence: 0.9, signals: [], steps: [1, 4],
    })) }))
    return { store, ids: result.suggestionIds }
  }

  it('admits at most the daily limit under concurrent service instances and after restart', async () => {
    const { ids } = await candidates()
    const results = await Promise.all(ids.map(id => service().reserveAutomatic(workspace, id, 2, 'Asia/Shanghai')))
    expect(results.filter(result => result.allowed)).toHaveLength(2)
    expect(results.filter(result => !result.allowed)).toEqual([expect.objectContaining({ allowed: false, reason: 'daily-limit', used: 2 })])
    const blocked = ids[results.findIndex(result => !result.allowed)]!
    await expect(service().reserveAutomatic(workspace, blocked, 2, 'Pacific/Kiritimati')).resolves.toMatchObject({ allowed: false, reason: 'daily-limit' })
    expect(service().suggestions().every(suggestion => suggestion.status === 'pending')).toBe(true)
  })

  it('persists deduplication after deleting a suggestion and permits a different target', async () => {
    const { store, ids } = await candidates(1)
    const first = store.suggestions()[0]!
    await expect(store.reserveAutomatic(workspace, ids[0]!, 5, 'UTC')).resolves.toMatchObject({ allowed: true })
    const ledger = store.store.ledger()
    ledger.suggestions = [{ ...first, id: 'another-id' }]
    store.store.saveLedger(ledger)
    await expect(service().reserveAutomatic(workspace, 'another-id', 5, 'UTC')).resolves.toMatchObject({ allowed: false, reason: 'duplicate-skill' })
    ledger.suggestions = [{ ...first, id: 'project-id', targetRoot: 'project-dsh' }]
    store.store.saveLedger(ledger)
    await expect(service().reserveAutomatic(workspace, 'project-id', 5, 'UTC')).resolves.toMatchObject({ allowed: true, used: 2 })
  })

  it('rolls over at midnight in the configured zone, without refunding cancelled candidates', async () => {
    now = new Date('2026-10-21T15:59:59Z')
    const { store, ids } = await candidates(2)
    await expect(store.reserveAutomatic(workspace, ids[0]!, 1, 'Asia/Shanghai')).resolves.toMatchObject({ allowed: true, date: '2026-10-21' })
    await store.recordAutoAdoption(ids[0]!, { stage: 'paused', attempt: 0, reason: 'disabled' })
    await expect(store.reserveAutomatic(workspace, ids[1]!, 1, 'Asia/Shanghai')).resolves.toMatchObject({ allowed: false, reason: 'daily-limit' })
    now = new Date('2026-10-21T16:00:00Z')
    await expect(service().reserveAutomatic(workspace, ids[1]!, 1, 'Asia/Shanghai')).resolves.toMatchObject({ allowed: true, used: 1, date: '2026-10-22' })
  })

  it('accounts for retained automatic work on upgrade and keeps the quota separate from the suggestion history', async () => {
    const { store, ids } = await candidates(3)
    for (const id of ids.slice(0, 2)) await store.recordAutoAdoption(id, { stage: 'queued', attempt: 0 })
    await expect(store.reserveAutomatic(workspace, ids[2]!, 2, 'UTC')).resolves.toMatchObject({ allowed: false, reason: 'daily-limit', used: 2 })
    const ledger = store.store.ledger()
    ledger.suggestions = ledger.suggestions.filter(suggestion => suggestion.id === ids[2])
    ledger.reviews = []
    store.store.saveLedger(ledger)
    await expect(service().reserveAutomatic(workspace, ids[2]!, 2, 'UTC')).resolves.toMatchObject({ allowed: false, reason: 'daily-limit', used: 2 })
  })

  it('fails closed for corrupt budgets or invalid settings but keeps manual suggestions readable', async () => {
    const { store, ids } = await candidates(1)
    await expect(store.reserveAutomatic(workspace, ids[0]!, 0, 'UTC')).resolves.toMatchObject({ allowed: false, reason: 'daily-limit', used: 0 })
    await expect(store.reserveAutomatic(workspace, ids[0]!, 1, 'invalid/timezone')).rejects.toThrow('IANA')
    await expect(store.reserveAutomatic(workspace, ids[0]!, -1, 'UTC')).rejects.toThrow('0..100')
    write(join(data, 'skills', 'auto-adoption-budget.json'), '{"version":9,"entries":[]}')
    await expect(store.reserveAutomatic(workspace, ids[0]!, 2, 'UTC')).rejects.toThrow('unreadable')
    expect(store.suggestions()).toHaveLength(1)
  })
})

describe('linked skills are read-only', () => {
  it.each(['bundle', 'document', 'flat', 'root'] as const)('reads a linked %s but rejects editing, review suggestions and update drafts', async layout => {
    const original = skill('release-notes')
    const upstream = join(root, 'upstream', 'release-notes')
    const upstreamFile = join(upstream, 'SKILL.md')
    write(upstreamFile, original)
    const skillsRoot = join(home, 'skills')
    const entry = join(skillsRoot, 'release-notes')
    const directoryLink = process.platform === 'win32' ? 'junction' : 'dir'
    mkdirSync(home, { recursive: true })
    if (layout === 'root') symlinkSync(join(root, 'upstream'), skillsRoot, directoryLink)
    else {
      mkdirSync(skillsRoot, { recursive: true })
      if (layout === 'bundle') symlinkSync(upstream, entry, directoryLink)
      else if (layout === 'flat') symlinkSync(upstreamFile, entry + '.md', 'file')
      else { mkdirSync(entry); symlinkSync(upstreamFile, join(entry, 'SKILL.md'), 'file') }
    }
    const store = service()
    const loaded = store.catalog(undefined).skills[0]!
    expect(loaded).toMatchObject({ name: 'release-notes', readOnly: true })
    expect(store.evidencePack(undefined, { skill: loaded.name }).skill?.content).toBe(original)
    const recorded = await store.recordReview(undefined, review())
    expect(recorded.skipped).toContainEqual({ skillName: loaded.name, action: 'update', reason: 'linked_skill' })
    expect(store.store.ledger().suggestions).toEqual([])
    const changed = skill(loaded.name, 'Changed')
    await expect(store.recordDraft(undefined, { skillName: loaded.name, content: changed, notes: '', changes: [], guidance: [] })).rejects.toThrow('Linked skills are read-only')
    await expect(store.saveSkill(undefined, { key: loaded.key, expectedHash: loaded.hash, content: changed })).rejects.toThrow('Linked skills are read-only')
    await expect(store.setInvocation(undefined, { key: loaded.key, expectedHash: loaded.hash, modelInvocable: false, userInvocable: false })).rejects.toThrow('Linked skills are read-only')
    if (layout === 'root') {
      await expect(store.createSkill(undefined, { name: 'new-skill', description: 'New' })).rejects.toThrow('Linked skill roots are read-only')
      expect(existsSync(join(root, 'upstream', 'new-skill'))).toBe(false)
    }
    expect(readFileSync(upstreamFile, 'utf8')).toBe(original)

    const enabled = service(true)
    expect(enabled.catalog(undefined).skills[0]).toMatchObject({ linked: true })
    expect(enabled.catalog(undefined).skills[0]?.readOnly).toBeUndefined()
    const saved = await enabled.saveSkill(undefined, { key: loaded.key, expectedHash: loaded.hash, content: changed })
    expect(readFileSync(upstreamFile, 'utf8')).toBe(changed)
    await expect(enabled.saveSkill(undefined, { key: loaded.key, expectedHash: loaded.hash, content: original })).rejects.toThrow('changed since it was read')
    const toggled = await enabled.setInvocation(undefined, { key: saved.key, expectedHash: saved.hash, modelInvocable: false, userInvocable: true })
    expect(readFileSync(upstreamFile, 'utf8')).toContain('disable-model-invocation: true')
    const version = enabled.store.ledger().versions.find(version => version.hash === loaded.hash)!
    const restored = await enabled.restoreVersion(undefined, { key: saved.key, expectedHash: toggled.hash, versionId: version.id })
    expect(readFileSync(upstreamFile, 'utf8')).toBe(original)
    const draft = await enabled.recordDraft(undefined, { skillName: loaded.name, content: changed, notes: '', changes: [], guidance: [] })
    await expect(service().adoptDraft(undefined, draft.id)).rejects.toThrow('Linked skills are read-only')
    expect(readFileSync(upstreamFile, 'utf8')).toBe(original)
    await enabled.adoptDraft(undefined, draft.id)
    expect(readFileSync(upstreamFile, 'utf8')).toBe(changed)
    const link = layout === 'root' ? skillsRoot : layout === 'flat' ? entry + '.md' : layout === 'document' ? join(entry, 'SKILL.md') : entry
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(restored.hash).toBe(loaded.hash)
    const admitted = await enabled.recordReview(undefined, review())
    expect(admitted.skipped.some(item => item.reason === 'linked_skill')).toBe(false)
    if (layout === 'root') await expect(enabled.createSkill(undefined, { name: 'new-skill', description: 'New' })).rejects.toThrow('Linked skill roots are read-only')
  })

  it('rejects an existing draft after its unchanged target becomes a linked directory', async () => {
    const file = join(home, 'skills', 'release-notes', 'SKILL.md')
    const original = skill('release-notes')
    write(file, original)
    const store = service()
    const draft = await store.recordDraft(undefined, { skillName: 'release-notes', content: skill('release-notes', 'Changed'), notes: '', changes: [], guidance: [] })
    const revision = store.revision(undefined)
    const upstream = join(root, 'upstream')
    renameSync(join(file, '..'), upstream)
    symlinkSync(upstream, join(file, '..'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(store.revision(undefined)).not.toBe(revision)
    await expect(store.adoptDraft(undefined, draft.id)).rejects.toThrow('Linked skills are read-only')
    expect(store.store.ledger().drafts[0]?.status).toBe('ready')
    expect(readFileSync(join(upstream, 'SKILL.md'), 'utf8')).toBe(original)
  })
})

describe('reproducible suggestion triage', () => {
  const trajectories = Array.from({ length: 3 }, (_, index) => ({ id: `window-${index}`, sessionId: `session-${index}` })) as TrajectorySummary[]
  function suggestion(windows: number, steps: number, confidence = 0.9): SkillSuggestion {
    return { confidence, signals: ['tool-failure'], evidence: Array.from({ length: windows }, (_, index) => ({ trajectoryId: `window-${index}`, steps: Array.from({ length: steps }, (_, i) => i + 1) })) } as SkillSuggestion
  }

  it('recognizes repeated procedure evidence without trusting model signal labels', () => {
    const input = suggestion(3, 7)
    expect(triageSuggestion(input, trajectories)).toEqual({ version: 1, classification: 'durable', windows: 3, sessions: 3, steps: 21, confidence: 0.9 })
    expect(triageSuggestion({ ...input, signals: ['success'] }, trajectories)).toEqual(triageSuggestion(input, trajectories))
    expect(triageSuggestion(suggestion(3, 7, 0.79), trajectories).classification).toBe('uncertain')
  })

  it('folds short single-window evidence, keeping boundary and unknown cases visible', () => {
    expect(triageSuggestion(suggestion(1, 19), trajectories).classification).toBe('one-off')
    expect(triageSuggestion(suggestion(1, 20), trajectories).classification).toBe('uncertain')
    expect(triageSuggestion(suggestion(2, 20), trajectories).classification).toBe('uncertain')
    expect(triageSuggestion(suggestion(0, 0), trajectories).classification).toBe('uncertain')
    expect(triageSuggestion(suggestion(3, 7), []).classification).toBe('uncertain')
  })

  it('does not multiply repeated references or confuse windows with distinct sessions', () => {
    const input = suggestion(1, 4)
    input.evidence.push(input.evidence[0]!, input.evidence[0]!, { trajectoryId: 'missing', steps: [1, 2] })
    expect(triageSuggestion(input, trajectories)).toMatchObject({ windows: 1, sessions: 1, steps: 4, classification: 'one-off' })
    expect(triageSuggestion(suggestion(3, 7), trajectories.map(trajectory => ({ ...trajectory, sessionId: 'same-session' })))).toMatchObject({ windows: 3, sessions: 1, steps: 21 })
    expect(triageSuggestion(input, trajectories)).toEqual(triageSuggestion(input, [...trajectories].reverse()))
  })
})

describe('the Trash', () => {
  it('lists a removed skill with where it came from, then restores it', async () => {
    const skills = service()
    const created = await skills.createSkill(workspace, { name: 'release-notes', description: 'Use release-notes.' })
    await skills.deleteSkill(workspace, { key: created.key, expectedHash: created.hash })
    expect(skills.overview(workspace).counts.trash).toBe(1)
    const [entry] = skills.trashItems()
    expect(entry).toMatchObject({ name: 'release-notes', kind: 'bundle', root: 'user-dsh', key: created.key })
    expect(entry!.bytes).toBeGreaterThan(0)
    const restored = await skills.restoreTrash(workspace, { id: entry!.id })
    expect(restored.key).toBe(created.key)
    expect(skills.trashItems()).toEqual([])
    expect(skills.catalogView(workspace).skills.map(item => item.key)).toContain(created.key)
  })

  it('deletes an entry for good only from the Trash', async () => {
    const skills = service()
    const created = await skills.createSkill(workspace, { name: 'scratch', description: 'Use scratch.' })
    await skills.deleteSkill(workspace, { key: created.key, expectedHash: created.hash })
    const [entry] = skills.trashItems()
    await skills.purgeTrash({ id: entry!.id })
    expect(skills.trashItems()).toEqual([])
    expect(skills.overview(workspace).counts.trash).toBe(0)
    expect(existsSync(join(data, 'skills', 'trash', entry!.id))).toBe(false)
  })

  it('refuses to restore a name the root took back meanwhile', async () => {
    const skills = service()
    const created = await skills.createSkill(workspace, { name: 'twice', description: 'Use twice.' })
    await skills.deleteSkill(workspace, { key: created.key, expectedHash: created.hash })
    await skills.createSkill(workspace, { name: 'twice', description: 'Use twice.' })
    const [entry] = skills.trashItems()
    await expect(skills.restoreTrash(workspace, { id: entry!.id })).rejects.toThrow(/already exists/u)
    expect(skills.trashItems()).toHaveLength(1)
  })

  it('still lists an entry removed before entries carried a record', () => {
    const legacy = join(data, 'skills', 'trash', '2026-10-20T09-30-00-000Z-old-skill')
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, 'SKILL.md'), '---\nname: old-skill\ndescription: Use old-skill.\n---\n\n# old-skill\n')
    const [entry] = service().trashItems()
    expect(entry).toMatchObject({ name: 'old-skill', kind: 'bundle', trashedAt: '2026-10-20T09:30:00.000Z' })
    expect(entry!.bytes).toBeGreaterThan(0)
  })

  it('names what it cannot find', async () => {
    await expect(service().purgeTrash({ id: 'nope' })).rejects.toThrow('trash entry not found: nope')
  })

  it('empties everything at once and says how much went', async () => {
    const skills = service()
    for (const name of ['one', 'two']) {
      const created = await skills.createSkill(workspace, { name, description: `Use ${name}.` })
      await skills.deleteSkill(workspace, { key: created.key, expectedHash: created.hash })
    }
    expect(skills.trashItems()).toHaveLength(2)
    await expect(skills.emptyTrash()).resolves.toEqual({ purged: 2 })
    expect(skills.trashItems()).toEqual([])
    expect(skills.overview(workspace).counts.trash).toBe(0)
  })

  it('restores to the original project and original bundle path after switching workspaces', async () => {
    const skills = service()
    const created = await skills.createSkill(workspace, { name: 'project-rules', description: 'For this project only.', root: 'project-dsh' })
    const original = join(root, 'project', '.dsh', 'skills', 'custom-folder')
    renameSync(join(root, 'project', '.dsh', 'skills', 'project-rules'), original)
    await skills.deleteSkill(workspace, { key: created.key, expectedHash: created.hash })
    const other = join(root, 'other-project')
    mkdirSync(join(other, '.git'), { recursive: true })
    const entry = skills.trashItems()[0]!
    expect(entry).toMatchObject({ workspace: join(root, 'project'), originalPath: original })
    expect(skills.previewTrashRestore(other, { id: entry.id })).toMatchObject({ path: original, needsRoot: false })
    await expect(skills.restoreTrash(other, { id: entry.id })).resolves.toMatchObject({ path: original })
    expect(existsSync(join(original, 'SKILL.md'))).toBe(true)
    expect(existsSync(join(other, '.dsh', 'skills', 'project-rules'))).toBe(false)
  })

  it('requires a chosen root for legacy files and project records without a recorded project', async () => {
    const skills = service()
    const id = '2026-10-20T09-30-00-000Z-old-skill.md'
    const trash = join(data, 'skills', 'trash')
    mkdirSync(trash, { recursive: true })
    writeFileSync(join(trash, id), '---\nname: old-skill\ndescription: Old skill.\n---\nBody\n')
    writeFileSync(join(trash, id + '.json'), '{damaged optional metadata')
    expect(skills.previewTrashRestore(workspace, { id }).needsRoot).toBe(true)
    await expect(skills.restoreTrash(workspace, { id })).rejects.toThrow('choose a root')
    writeFileSync(join(trash, id + '.json'), JSON.stringify({ name: 'old-skill', kind: 'file', root: 'project-dsh' }))
    await expect(skills.restoreTrash(workspace, { id })).rejects.toThrow('choose a root')
    const restored = await skills.restoreTrash(workspace, { id, root: 'user-agents' })
    expect(restored.path).toBe(join(agents, 'skills', 'old-skill.md'))
  })

  it('detects conflicts across layouts and allows renaming without losing bundle resources', async () => {
    const skills = service()
    const created = await skills.createSkill(workspace, { name: 'notes', description: 'Saved bundle.' })
    writeFileSync(join(home, 'skills', 'notes', 'template.txt'), 'retained resource')
    await skills.deleteSkill(workspace, { key: created.key, expectedHash: created.hash })
    writeFileSync(join(home, 'skills', 'notes.md'), '---\nname: notes\ndescription: Current flat file.\n---\nCurrent\n')
    const entry = skills.trashItems()[0]!
    expect(skills.previewTrashRestore(workspace, { id: entry.id }).conflict).toBeDefined()
    await expect(skills.restoreTrash(workspace, { id: entry.id })).rejects.toThrow('already exists')
    const restored = await skills.restoreTrash(workspace, { id: entry.id, name: 'notes-recovered' })
    expect(skills.skill(workspace, restored.key).name).toBe('notes-recovered')
    expect(readFileSync(join(restored.path, 'template.txt'), 'utf8')).toBe('retained resource')
    expect(readFileSync(join(home, 'skills', 'notes.md'), 'utf8')).toContain('Current flat file.')
    expect(skills.versions(restored.key)[0]?.reason).toBe('restore')
  })

  it('requires the current hash for replacement and retains the replaced skill in the Trash', async () => {
    const skills = service()
    const old = await skills.createSkill(workspace, { name: 'replace-me', description: 'Original.' })
    await skills.deleteSkill(workspace, { key: old.key, expectedHash: old.hash })
    const entry = skills.trashItems()[0]!
    const current = await skills.createSkill(workspace, { name: 'replace-me', description: 'Current.' })
    await expect(skills.restoreTrash(workspace, { id: entry.id, replace: true, expectedHash: old.hash })).rejects.toThrow('confirm replacement')
    expect(skills.skill(workspace, current.key).description).toBe('Current.')
    await skills.restoreTrash(workspace, { id: entry.id, replace: true, expectedHash: current.hash })
    expect(skills.skill(workspace, old.key).description).toBe('Original.')
    const displaced = skills.trashItems()
    expect(displaced).toHaveLength(1)
    expect(displaced[0]!.id).not.toBe(entry.id)
    expect(skills.store.trashContent(displaced[0]!)).toContain('Current.')
  })

  it('refuses tampered original paths and leaves the recoverable entry intact', async () => {
    const skills = service()
    const created = await skills.createSkill(workspace, { name: 'safe', description: 'Safe.' })
    await skills.deleteSkill(workspace, { key: created.key, expectedHash: created.hash })
    const entry = skills.trashItems()[0]!
    const record = join(data, 'skills', 'trash', entry.id + '.json')
    writeFileSync(record, JSON.stringify({ ...entry, originalPath: join(root, 'outside', 'safe') }))
    await expect(skills.restoreTrash(workspace, { id: entry.id })).rejects.toThrow('root has changed')
    expect(skills.trashItems()).toHaveLength(1)
    expect(existsSync(join(root, 'outside'))).toBe(false)
    await expect(skills.purgeTrash({ id: '../outside' })).rejects.toThrow('not found')
  })

  it.runIf(process.platform !== 'win32')('does not follow links while sizing or purging, or overwrite a dangling target', async () => {
    const skills = service()
    const created = await skills.createSkill(workspace, { name: 'linked', description: 'Linked.' })
    symlinkSync('.', join(home, 'skills', 'linked', 'cycle'))
    await skills.deleteSkill(workspace, { key: created.key, expectedHash: created.hash })
    const entry = skills.trashItems()[0]!
    expect(entry.bytes).toBeGreaterThan(0)
    symlinkSync(join(root, 'missing'), join(home, 'skills', 'linked'))
    await expect(skills.restoreTrash(workspace, { id: entry.id })).rejects.toThrow('another file')
    const before = skills.revision(workspace)
    await skills.purgeTrash({ id: entry.id })
    expect(skills.revision(workspace)).not.toBe(before)
  })

  it.runIf(process.platform !== 'win32')('restores a relative directory link without changing its target or requiring it to resolve inside the Trash', async () => {
    const skills = service()
    const created = await skills.createSkill(workspace, { name: 'shared', description: 'Linked bundle.' })
    const path = join(home, 'skills', 'shared')
    renameSync(path, join(home, 'shared-bundle'))
    symlinkSync('../shared-bundle', path)
    await skills.deleteSkill(workspace, { key: created.key, expectedHash: created.hash })
    const entry = skills.trashItems()[0]!
    await skills.restoreTrash(workspace, { id: entry.id })
    expect(lstatSync(path).isSymbolicLink()).toBe(true)
    expect(readlinkSync(path)).toBe('../shared-bundle')
    expect(skills.skill(workspace, created.key).description).toBe('Linked bundle.')
    expect(skills.versions(created.key)[0]?.reason).toBe('restore')
    expect(skills.trashItems()).toEqual([])
  })
})


describe('configured creation roots (#658)', () => {
  const configured = () => new SkillsService(data, { dshHome: home, agentsHome: agents, skillRoots: { create: ['project-agents', 'user-agents'], default: 'project-agents' } } as never, () => now)

  it('applies the configured default without narrowing discovery or explicit destinations', async () => {
    const skills = configured()
    expect(skills.catalogView(workspace)).toMatchObject({ creation: { roots: ['project-agents', 'user-agents'], default: 'project-agents' } })
    expect(skills.catalogView(workspace).roots).toHaveLength(4)
    const created = await skills.createSkill(workspace, { name: 'agents-default', description: 'Synthetic workflow' })
    expect(created.root).toBe('project-agents')
    expect(created.path).toBe(join(root, 'project', '.agents', 'skills', 'agents-default', 'SKILL.md'))
    expect((await skills.createSkill(workspace, { name: 'explicit-root', description: 'Synthetic', root: 'user-dsh' })).root).toBe('user-dsh')
    expect((await service().createSkill(workspace, { name: 'legacy-default', description: 'Synthetic' })).root).toBe('user-dsh')
  })

  it('falls back to the corresponding user root without a workspace, including project-only choices', async () => {
    for (const create of [['project-agents', 'user-agents'], ['project-agents']]) {
      const skills = new SkillsService(data, { dshHome: home, agentsHome: agents, skillRoots: { create, default: 'project-agents' } } as never)
      expect(skills.catalogView(undefined)).toMatchObject({ creation: { roots: ['user-agents'], default: 'user-agents' } })
    }
    expect((await configured().createSkill(undefined, { name: 'global-fallback', description: 'Synthetic' })).root).toBe('user-agents')
    await expect(configured().createSkill(undefined, { name: 'explicit-missing', description: 'Synthetic', root: 'project-agents' })).rejects.toThrow()
  })

  it('pins the selected draft destination across configuration changes and preserves update origins', async () => {
    const skills = configured()
    const draft = await skills.recordDraft(workspace, { skillName: 'agents-draft', content: skill('agents-draft'), notes: '', changes: [], guidance: [] })
    expect(draft.targetRoot).toBe('project-agents')
    const adopted = await service().adoptDraft(workspace, draft.id)
    expect(adopted.skill.root).toBe('project-agents')
    const update = await service().recordDraft(workspace, { skillName: 'agents-draft', content: skill('agents-draft', 'Changed'), notes: '', changes: [], guidance: [] })
    const updated = await configured().adoptDraft(workspace, update.id, { root: 'user-dsh' })
    expect(updated.skill.root).toBe('project-agents')
  })

  it.each([
    { create: [], default: 'user-dsh' }, { create: ['unknown'], default: 'unknown' },
    { create: ['user-agents'], default: 'project-agents' }, { create: ['user-dsh', 'user-dsh'], default: 'user-dsh' },
  ])('rejects invalid configuration before any file write: %j', skillRoots => {
    expect(() => new SkillsService(data, { skillRoots } as never)).toThrow(/skillRoots/)
  })
})

describe('custom skill root (#753)', () => {
  it('scans customRoot at priority between project and user, writes create and draft-adopt there, and deduplicates symlinked copies by realpath', async () => {
    const customDir = join(root, 'skills-ssot')
    mkdirSync(customDir, { recursive: true })
    const skills = new SkillsService(data, {
      dshHome: home,
      agentsHome: agents,
      skillRoots: { customRoot: customDir, create: ['custom', 'user-dsh'], default: 'custom' },
    } as never, () => now)

    const created = await skills.createSkill(workspace, { name: 'shared-guide', description: 'Shared SSOT workflow.' })
    expect(created.root).toBe('custom')
    expect(created.key).toBe('custom:shared-guide')
    expect(created.path).toBe(join(customDir, 'shared-guide', 'SKILL.md'))

    // Symlink the same physical directory into user-dsh: catalog must deduplicate by realpath and keep custom.
    mkdirSync(join(home, 'skills'), { recursive: true })
    symlinkSync(join(customDir, 'shared-guide'), join(home, 'skills', 'shared-guide'), process.platform === 'win32' ? 'junction' : 'dir')
    const deduped = skills.catalog(workspace)
    expect(deduped.skills.filter(entry => entry.name === 'shared-guide')).toHaveLength(1)
    expect(deduped.skills.find(entry => entry.name === 'shared-guide')).toMatchObject({ key: 'custom:shared-guide', root: 'custom' })

    // Project root (rank 100) still shadows custom root (rank 300) when distinct physical files exist.
    write(join(root, 'project', '.dsh', 'skills', 'shared-guide', 'SKILL.md'), skill('shared-guide', 'Project override'))
    const shadowed = skills.catalog(workspace).skills.filter(entry => entry.name === 'shared-guide')
    expect(shadowed.find(entry => entry.root === 'project-dsh')?.shadowedBy).toBeUndefined()
    expect(shadowed.find(entry => entry.root === 'custom')?.shadowedBy).toBe('project-dsh:shared-guide')

    // Draft creation and adoption default to custom.
    const draft = await skills.recordDraft(workspace, { skillName: 'evolved-custom', content: skill('evolved-custom'), notes: '', changes: [], guidance: [] })
    expect(draft.targetRoot).toBe('custom')
    const adopted = await skills.adoptDraft(workspace, draft.id)
    expect(adopted.skill.root).toBe('custom')
    expect(adopted.skill.path).toBe(join(customDir, 'evolved-custom', 'SKILL.md'))
  })

  it('retains both built-in skill keys when custom roots are disabled', () => {
    const physical = join(home, 'skills', 'local-guide')
    write(join(physical, 'SKILL.md'), skill('local-guide'))
    const projectSkills = join(root, 'project', '.dsh', 'skills')
    mkdirSync(projectSkills, { recursive: true })
    symlinkSync(physical, join(projectSkills, 'local-guide'), process.platform === 'win32' ? 'junction' : 'dir')
    const entries = service().catalog(workspace).skills
    expect(entries.map(entry => entry.key)).toEqual(['project-dsh:local-guide', 'user-dsh:local-guide'])
    expect(entries[1]?.shadowedBy).toBe('project-dsh:local-guide')
  })

  it('keeps symlinked customRoot read-only and creates non-destructive customLinks on new custom skills', async () => {
    const physical = join(root, 'real-ssot')
    const linkedCustom = join(root, 'linked-ssot')
    mkdirSync(physical, { recursive: true })
    symlinkSync(physical, linkedCustom, process.platform === 'win32' ? 'junction' : 'dir')
    const linkedService = new SkillsService(data, {
      dshHome: home,
      agentsHome: agents,
      skillRoots: { customRoot: linkedCustom, create: ['custom'], default: 'custom' },
    } as never, () => now)
    expect(linkedService.catalog(workspace).roots.find(entry => entry.kind === 'custom')?.readOnly).toBe(true)
    await expect(linkedService.createSkill(workspace, { name: 'blocked', description: 'Nope' })).rejects.toThrow(/read-only/)

    const synced = new SkillsService(data, {
      dshHome: home,
      agentsHome: agents,
      skillRoots: { customRoot: physical, customLinks: ['project-dsh', 'user-dsh', 'user-agents'], create: ['custom'], default: 'custom' },
    } as never, () => now)
    // Pre-create a conflicting skill in user-agents so customLinks must not overwrite it.
    write(join(agents, 'skills', 'linked-flow', 'SKILL.md'), skill('linked-flow', 'Keep existing'))
    const created = await synced.createSkill(workspace, { name: 'linked-flow', description: 'Primary custom copy' })
    expect(created.root).toBe('custom')
    expect(lstatSync(join(root, 'project', '.dsh', 'skills', 'linked-flow')).isSymbolicLink()).toBe(true)
    expect(lstatSync(join(home, 'skills', 'linked-flow')).isSymbolicLink()).toBe(true)
    const updated = await synced.saveSkill(workspace, { key: created.key, expectedHash: created.hash, content: skill('linked-flow', 'Updated custom copy') })
    expect(updated.key).toBe('custom:linked-flow')
    expect(readFileSync(join(physical, 'linked-flow', 'SKILL.md'), 'utf8')).toContain('Updated custom copy')
    expect(lstatSync(join(agents, 'skills', 'linked-flow')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(agents, 'skills', 'linked-flow', 'SKILL.md'), 'utf8')).toContain('Keep existing')
  })

  it.each([
    { create: ['custom'], default: 'custom' },
    { customRoot: 'relative/skills', create: ['custom'], default: 'custom' },
    { customLinks: ['user-dsh'], create: ['user-dsh'], default: 'user-dsh' },
    { customRoot: '/tmp/skills', customLinks: ['custom'], create: ['custom'], default: 'custom' },
    { customRoot: '/tmp/skills', customLinks: ['user-dsh', 'user-dsh'], create: ['custom'], default: 'custom' },
  ])('rejects invalid custom skillRoots configuration: %j', skillRoots => {
    expect(() => new SkillsService(data, { skillRoots } as never)).toThrow(/skillRoots/)
  })
})

describe('bundle supporting files (#654)', () => {
  it('inspects, drafts, tests, adopts, and rolls back supporting files alongside SKILL.md', async () => {
    const skills = service()
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), `${skill('release-notes')}\nVerbose table.\nSee [guide](references/guide.md).\n`)
    write(join(home, 'skills', 'release-notes', 'references', 'guide.md'), '# Guide\n\nOld rule.\n')
    write(join(home, 'skills', 'release-notes', 'references', 'obsolete.md'), 'Remove me.\n')

    const key = 'user-dsh:release-notes'
    const doc = skills.skill(workspace, key)
    expect(doc.resourceFiles?.map(f => f.path)).toEqual(['references/guide.md', 'references/obsolete.md'])
    const beforeRev = skills.revision(workspace)
    write(join(home, 'skills', 'release-notes', 'references', 'guide.md'), '# Guide\n\nOld rule updated on disk.\n')
    expect(skills.revision(workspace)).not.toBe(beforeRev)
    write(join(home, 'skills', 'release-notes', 'references', 'guide.md'), '# Guide\n\nOld rule.\n')

    const draft = await skills.recordDraft(workspace, {
      skillName: 'release-notes',
      content: `${skill('release-notes')}\nFollow [guide](references/guide.md) and [checklist](references/checklist.md).\n`,
      notes: 'Extracted checklist and updated guide.',
      changes: ['Shrank SKILL.md', 'Added references/checklist.md', 'Deleted obsolete.md'],
      guidance: [],
      files: [
        { path: 'references/guide.md', action: 'upsert', content: '# Guide\n\nUpdated rule.\n' },
        { path: 'references/checklist.md', action: 'upsert', content: '# Checklist\n\n- Check CHANGELOG.\n' },
        { path: 'references/obsolete.md', action: 'delete' },
      ],
    })
    expect(draft.files).toHaveLength(3)
    const view = skills.draft(workspace, draft.id)
    expect(view.conflict).toBeUndefined()
    expect(view.baseFileContents?.['references/guide.md']).toBe('# Guide\n\nOld rule.\n')
    expect(view.baseFileContents?.['references/obsolete.md']).toBe('Remove me.\n')

    const resolved = skills.targetContent(workspace, 'release-notes', { kind: 'draft', draftId: draft.id })
    expect(resolved.resources).toEqual([
      { path: 'references/checklist.md', content: '# Checklist\n\n- Check CHANGELOG.\n' },
      { path: 'references/guide.md', content: '# Guide\n\nUpdated rule.\n' },
    ])
    expect(resolved.target).toMatchObject({ kind: 'draft', hash: sha256(skillDraftSignature(draft)) })

    const adopted = await skills.adoptDraft(workspace, draft.id)
    expect(adopted.skill.hash).toBe(sha256(draft.content))
    expect(readFileSync(join(home, 'skills', 'release-notes', 'references', 'guide.md'), 'utf8')).toBe('# Guide\n\nUpdated rule.\n')
    expect(readFileSync(join(home, 'skills', 'release-notes', 'references', 'checklist.md'), 'utf8')).toContain('CHANGELOG')
    expect(existsSync(join(home, 'skills', 'release-notes', 'references', 'obsolete.md'))).toBe(false)

    const original = skills.versions(key).find(version => version.reason === 'original')!
    const restored = await skills.restoreVersion(workspace, { key, versionId: original.id, expectedHash: adopted.skill.hash })
    expect(restored.hash).toBe(sha256(`${skill('release-notes')}\nVerbose table.\nSee [guide](references/guide.md).\n`))
    expect(readFileSync(join(home, 'skills', 'release-notes', 'references', 'guide.md'), 'utf8')).toBe('# Guide\n\nOld rule.\n')
    expect(readFileSync(join(home, 'skills', 'release-notes', 'references', 'obsolete.md'), 'utf8')).toBe('Remove me.\n')
    expect(existsSync(join(home, 'skills', 'release-notes', 'references', 'checklist.md'))).toBe(false)
  })

  it('guards flat skills, broken references, traversal paths, and concurrent base-file edits', async () => {
    const skills = service()
    write(join(home, 'skills', 'flat-skill.md'), `${skill('flat-skill')}\nLegacy [missing](references/preexisting.md).\n`)
    write(join(home, 'skills', 'bundle-skill', 'SKILL.md'), skill('bundle-skill'))
    write(join(home, 'skills', 'bundle-skill', 'references', 'spec.md'), '# Spec v1\n')

    // Pre-existing broken reference on untouched line remains tolerated; adding files to flat skill is rejected.
    const flatOk = await skills.recordDraft(workspace, {
      skillName: 'flat-skill',
      content: `${skill('flat-skill', 'Updated')}\nLegacy [missing](references/preexisting.md).\n`,
      notes: '', changes: [], guidance: [],
    })
    expect(flatOk.action).toBe('update')
    await expect(skills.recordDraft(workspace, {
      skillName: 'flat-skill',
      content: skill('flat-skill'), notes: '', changes: [], guidance: [],
      files: [{ path: 'references/new.md', action: 'upsert', content: 'hi' }],
    })).rejects.toThrow('single .md file')

    await expect(skills.recordDraft(workspace, {
      skillName: 'bundle-skill',
      content: `${skill('bundle-skill')}\nRead [missing](references/missing.md).\n`,
      notes: '', changes: [], guidance: [],
    })).rejects.toThrow('references/missing.md')
    await expect(skills.recordDraft(workspace, {
      skillName: 'bundle-skill',
      content: skill('bundle-skill'), notes: '', changes: [], guidance: [],
      files: [{ path: '../escape.md', action: 'upsert', content: 'nope' }],
    })).rejects.toThrow('invalid segment')

    const conflictDraft = await skills.recordDraft(workspace, {
      skillName: 'bundle-skill',
      content: skill('bundle-skill', 'With ref'),
      notes: '', changes: [], guidance: [],
      files: [{ path: 'references/spec.md', action: 'upsert', content: '# Spec v2\n' }],
    })
    write(join(home, 'skills', 'bundle-skill', 'references', 'spec.md'), '# Spec edited externally\n')
    expect(skills.draft(workspace, conflictDraft.id).conflict).toBe('base-changed')
    await expect(skills.adoptDraft(workspace, conflictDraft.id)).rejects.toThrow('changed since it was read')
  })

  it('includes drafted supporting files in automatic adoption draftHash verification and supports create bundles', async () => {
    const skills = service()
    const entry = await skills.saveCase({ skillName: 'deploy-flow', title: 'Deploy', prompt: 'Deploy safely', checks: [{ text: 'Reads checklist', must: true }] })
    const createdDraft = await skills.recordDraft(workspace, {
      skillName: 'deploy-flow',
      content: `${skill('deploy-flow')}\nSee [checklist](references/checklist.md).\n`,
      notes: 'New bundle skill.', changes: ['Created SKILL.md and references/checklist.md'], guidance: [],
      files: [{ path: 'references/checklist.md', action: 'upsert', content: '# Deploy Checklist\n' }],
    })
    const adopted = await skills.adoptDraft(workspace, createdDraft.id)
    expect(adopted.skill.layout).toBe('bundle')
    expect(readFileSync(join(home, 'skills', 'deploy-flow', 'references', 'checklist.md'), 'utf8')).toBe('# Deploy Checklist\n')
    expect(skillDraftSignature({ content: 'a' })).toBe('a')
    expect(entry.skillName).toBe('deploy-flow')
  })
})

describe('skill scope boundaries, evolution opt-out, and unconfirmed review evals (#803)', () => {
  it('parses disable-evolution, scope, and out-of-scope frontmatter fields safely', () => {
    write(join(home, 'skills', 'writing-discipline', 'SKILL.md'), [
      '---',
      'name: writing-discipline',
      'description: Keep reports concise and direct.',
      'disable-evolution: true',
      'scope:',
      '  - Writing style and clarity',
      '  - Number reporting rules',
      'out-of-scope: Software UI layouts, ports, and file paths',
      '---',
      '',
      '# Writing discipline',
      '',
    ].join('\n'))
    write(join(home, 'skills', 'bad-evolution', 'SKILL.md'), '---\nname: bad-evolution\ndescription: Broken.\ndisable-evolution: maybe\n---\n\nBody.\n')
    const catalog = service().catalog(workspace)
    const discipline = catalog.skills.find(entry => entry.name === 'writing-discipline')
    expect(discipline).toMatchObject({
      evolutionDisabled: true,
      scope: ['Writing style and clarity', 'Number reporting rules'],
      outOfScope: ['Software UI layouts, ports, and file paths'],
    })
    expect(catalog.problems).toContainEqual(expect.objectContaining({ reason: expect.stringContaining('disable-evolution') }))
  })

  it('skips update suggestions and eval cases for skills with disable-evolution: true', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), '---\nname: release-notes\ndescription: Frozen workflow.\ndisable-evolution: true\n---\n\n1. Read CHANGELOG.md\n')
    const store = service()
    const result = await store.recordReview(workspace, review())
    expect(result).toMatchObject({ inserted: 0, updated: 0, casesAdded: 0, suggestionIds: [] })
    expect(result.skipped).toEqual([
      { skillName: 'release-notes', action: 'update', reason: 'evolution_disabled' },
      { skillName: 'release-notes', reason: 'evolution_disabled' },
    ])
    expect(store.suggestions()).toEqual([])
    expect(store.cases('release-notes')).toEqual([])
  })

  it('saves review-generated eval cases disabled for existing skills and enabled for new skills', async () => {
    write(join(home, 'skills', 'release-notes', 'SKILL.md'), skill('release-notes'))
    const store = service()
    const base = review()
    const result = await store.recordReview(workspace, review({
      suggestions: [
        base.suggestions[0]!,
        { ...base.suggestions[0]!, skillName: 'fresh-playbook', action: 'create' },
      ],
      cases: [
        base.cases[0]!,
        { ...base.cases[0]!, skillName: 'fresh-playbook', title: 'Fresh workflow check' },
      ],
    }))
    expect(result).toMatchObject({ inserted: 2, casesAdded: 2 })
    expect(store.cases('release-notes')[0]).toMatchObject({ title: 'Group by component', enabled: false })
    expect(store.cases('fresh-playbook')[0]).toMatchObject({ title: 'Fresh workflow check', enabled: true })
  })
})

describe('skill consolidation: rename and merge (#709)', () => {
  const reviewFor = (skillName: string, sessionId = `session-${skillName}`, caseTitle = `Check ${skillName}`) => review({
    review: { at: now.toISOString(), sessionId, sessionTitle: `Session ${skillName}`, trigger: 'automatic', durationMs: 1200, outcome: 'suggested', summary: `Improve ${skillName}.` },
    trajectory: {
      sessionId, sessionTitle: `Session ${skillName}`, startedAt: now.toISOString(), endedAt: now.toISOString(),
      stats: { turns: 2, userCharacters: 300, toolCalls: 2, toolFailures: 1, uniqueTools: 2, skills: [skillName] },
      steps: [
        { index: 1, turn: 1, kind: 'user', text: `Run ${skillName}` },
        { index: 2, turn: 1, kind: 'skill', text: skillName, skill: { name: skillName, by: 'model' } },
        { index: 3, turn: 1, kind: 'tool', text: 'failed', tool: { name: 'bash', ok: false, input: 'test', error: 'err' } },
        { index: 4, turn: 2, kind: 'user', text: `Always follow ${skillName} checklist` },
      ],
      annotations: [],
    },
    annotations: [{ step: 4, signal: 'correction', note: `Missing rule in ${skillName}` }],
    suggestions: [{ skillName, action: 'update', summary: `Refine ${skillName}`, rationale: 'User correction.', confidence: 0.85, signals: ['correction'], steps: [3, 4] }],
    cases: [{ skillName, title: caseTitle, prompt: `Execute ${skillName} with exact rules`, checks: [{ text: `Applies ${skillName} rule`, must: true }], steps: [1, 4] }],
  })

  it('previews and atomically renames a local bundle skill with full ledger, eval, version-directory, and alias migration (#709)', async () => {
    const skills = service()
    const created = await skills.createSkill(workspace, { name: 'notes-draft', description: 'Draft release notes.' })
    write(join(home, 'skills', 'notes-draft', 'references', 'format.md'), '# Format rules\n')
    const edited = await skills.saveSkill(workspace, {
      key: created.key,
      content: `${skill('notes-draft', 'Draft release notes.')}\nSee [format](references/format.md).\n`,
      expectedHash: created.hash,
    })
    await skills.recordReview(workspace, reviewFor('notes-draft'))
    const [suggestion] = skills.suggestions(['pending'])
    const draft = await skills.recordDraft(workspace, {
      suggestionId: suggestion!.id,
      skillName: 'notes-draft',
      content: `${skill('notes-draft', 'Draft release notes.')}\nGroup entries by module.\n`,
      notes: 'Group by module.',
      changes: ['Added grouping'],
      guidance: [],
    })
    const evalCase = await skills.saveCase({
      skillName: 'notes-draft',
      title: 'Manual check',
      prompt: 'Draft notes',
      checks: [{ text: 'Groups by module', must: true }],
    })
    const run = await skills.startRun({
      skillName: 'notes-draft',
      target: { kind: 'current', skillKey: edited.key, hash: edited.hash },
      caseIds: [evalCase.id],
    })
    await skills.finishRun({ id: run.id, status: 'completed' })
    await skills.setDraftPreference({ slot: 'run', skillName: 'notes-draft', model: { provider: 'deepseek', model: 'deepseek-chat' } })

    const preview = skills.previewRenameSkill(workspace, { key: edited.key, newName: 'release-notes' })
    expect(preview).toMatchObject({
      fromKey: 'user-dsh:notes-draft',
      toKey: 'user-dsh:release-notes',
      fromName: 'notes-draft',
      toName: 'release-notes',
      affected: {
        versions: 2,
        suggestions: 1,
        drafts: 1,
        cases: 2,
        runs: 1,
        installs: 0,
        preferences: 1,
      },
    })
    expect(preview.versionDirectory.from).not.toBe(preview.versionDirectory.to)
    // Dry-run preview must not mutate disk or ledger.
    expect(existsSync(join(home, 'skills', 'notes-draft', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(home, 'skills', 'release-notes', 'SKILL.md'))).toBe(false)

    const renamed = await skills.renameSkill(workspace, { key: edited.key, newName: 'release-notes', expectedHash: edited.hash })
    expect(renamed.skill.key).toBe('user-dsh:release-notes')
    expect(renamed.skill.name).toBe('release-notes')
    expect(existsSync(join(home, 'skills', 'notes-draft'))).toBe(false)
    expect(readFileSync(join(home, 'skills', 'release-notes', 'references', 'format.md'), 'utf8')).toBe('# Format rules\n')
    expect(readFileSync(join(home, 'skills', 'release-notes', 'SKILL.md'), 'utf8')).toContain('name: release-notes')

    // All historical versions remain readable under the new key & hashed directory, plus the rename version entry.
    const versions = skills.versions('user-dsh:release-notes')
    expect(versions).toHaveLength(3)
    expect(versions[0]!.reason).toBe('rename')
    for (const version of versions) {
      expect(skills.version('user-dsh:release-notes', version.id).content.length).toBeGreaterThan(0)
    }
    expect(skills.versions('user-dsh:notes-draft')).toEqual([])

    // Suggestions, ready drafts (including rewritten frontmatter name), eval cases, runs, preferences, and aliases migrated.
    const migratedSuggestion = skills.suggestion(workspace, suggestion!.id)
    expect(migratedSuggestion.suggestion.skillName).toBe('release-notes')
    expect(migratedSuggestion.suggestion.skillKey).toBe('user-dsh:release-notes')
    expect(migratedSuggestion.resolution).toBe('available')
    expect(migratedSuggestion.hashCurrent).toBe(true)
    const migratedDraft = skills.draft(workspace, draft.id)
    expect(migratedDraft.draft.skillName).toBe('release-notes')
    expect(migratedDraft.draft.baseKey).toBe('user-dsh:release-notes')
    expect(migratedDraft.conflict).toBeUndefined()
    await expect(skills.adoptDraft(workspace, draft.id)).resolves.toMatchObject({ skill: { key: 'user-dsh:release-notes' } })
    expect(skills.cases('release-notes')).toHaveLength(2)
    expect(skills.cases('notes-draft')).toHaveLength(2) // alias resolves old name
    expect(skills.runs('release-notes')).toHaveLength(1)
    expect(skills.runs('release-notes')[0]!.target.skillKey).toBe('user-dsh:release-notes')
    expect(skills.draftPreferences().skillRunModels['release-notes']).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(skills.draftPreferences().skillRunModels['notes-draft']).toBeUndefined()
    expect(skills.aliases()).toEqual({ 'notes-draft': 'release-notes' })
  })

  it('renames flat single-.md skills and rejects linked skills, stale hashes, conflicts, and busy skills (#709)', async () => {
    const skills = service()
    write(join(home, 'skills', 'flat-old.md'), skill('flat-old', 'Flat skill.'))
    const flat = skills.skill(workspace, 'user-dsh:flat-old')
    await expect(skills.renameSkill(workspace, { key: flat.key, newName: 'flat-new', expectedHash: 'stale' })).rejects.toThrow('changed since it was read')
    await expect(skills.renameSkill(workspace, { key: flat.key, newName: 'flat-old', expectedHash: flat.hash })).rejects.toThrow('same name')
    await expect(skills.renameSkill(workspace, { key: flat.key, newName: 'Bad_Name', expectedHash: flat.hash })).rejects.toThrow('lowercase')

    const existing = await skills.createSkill(workspace, { name: 'taken-name', description: 'Taken.' })
    await expect(skills.renameSkill(workspace, { key: flat.key, newName: existing.name, expectedHash: flat.hash })).rejects.toThrow('already exists')

    const flatRenamed = await skills.renameSkill(workspace, { key: flat.key, newName: 'flat-new', expectedHash: flat.hash })
    expect(flatRenamed.skill.layout).toBe('flat')
    expect(flatRenamed.skill.path).toBe(join(home, 'skills', 'flat-new.md'))
    expect(existsSync(join(home, 'skills', 'flat-old.md'))).toBe(false)

    // Active running backtest blocks rename until finished.
    const evalCase = await skills.saveCase({ skillName: 'flat-new', title: 'Check', prompt: 'Run', checks: [{ text: 'ok', must: true }] })
    const running = await skills.startRun({ skillName: 'flat-new', target: { kind: 'current', skillKey: flatRenamed.skill.key }, caseIds: [evalCase.id] })
    await expect(skills.renameSkill(workspace, { key: flatRenamed.skill.key, newName: 'flat-later', expectedHash: flatRenamed.skill.hash })).rejects.toThrow('backtest')
    await skills.finishRun({ id: running.id, status: 'completed' })

    if (process.platform !== 'win32') {
      write(join(root, 'external', 'ext-skill', 'SKILL.md'), skill('ext-skill', 'External.'))
      symlinkSync(join(root, 'external', 'ext-skill'), join(home, 'skills', 'ext-skill'))
      const linked = skills.skill(workspace, 'user-dsh:ext-skill')
      await expect(skills.renameSkill(workspace, { key: linked.key, newName: 'ext-renamed', expectedHash: linked.hash })).rejects.toThrow('Linked')
    }
  })

  it('previews and merges local skills into a survivor, consolidating suggestions, deduplicating cases, trashing absorbed skills with merged-into alias, and rejecting market skills (#709)', async () => {
    const skills = service()
    const survivor = await skills.createSkill(workspace, { name: 'release-workflow', description: 'Release workflow guide.' })
    const absorbedA = await skills.createSkill(workspace, { name: 'release-checklist', description: 'Release checklist steps.' })
    write(join(home, 'skills', 'release-hotfix.md'), skill('release-hotfix', 'Release hotfix steps.'))
    const absorbedB = skills.skill(workspace, 'user-dsh:release-hotfix')

    await skills.saveCase({ skillName: 'release-workflow', title: 'Shared check', prompt: 'Draft release notes for v2', checks: [{ text: 'Includes date', must: true }] })
    await skills.saveCase({ skillName: 'release-checklist', title: 'Shared check', prompt: 'Draft release notes for v2', checks: [{ text: 'Includes date', must: true }] })
    const uniqueCase = await skills.saveCase({ skillName: 'release-checklist', title: 'Tag check', prompt: 'Verify git tags before publishing', checks: [{ text: 'Verifies tags', must: true }] })
    const run = await skills.startRun({ skillName: 'release-checklist', target: { kind: 'current', skillKey: absorbedA.key, hash: absorbedA.hash }, caseIds: [uniqueCase.id] })
    await skills.finishRun({ id: run.id, status: 'completed' })

    await skills.recordReview(workspace, reviewFor('release-workflow', 'session-wf', 'Workflow format check'))
    await skills.recordReview(workspace, reviewFor('release-checklist', 'session-cl', 'Checklist order check'))

    const preview = skills.previewMergeSkills(workspace, {
      targetKey: survivor.key,
      sourceKeys: [absorbedA.key, absorbedB.key],
    })
    expect(preview).toMatchObject({
      targetKey: survivor.key,
      targetName: 'release-workflow',
      affected: {
        versions: 1,
        suggestions: 1,
        mergedSuggestions: 1,
        cases: 2,
        deduplicatedCases: 1,
        runs: 1,
      },
    })
    expect(preview.sources.map(entry => entry.key)).toEqual([absorbedA.key, absorbedB.key])

    const mergedContent = `${skill('release-workflow', 'Unified release workflow.')}\n# Unified Release Workflow\n\nIncludes checklist and hotfix rules.\n`
    const result = await skills.mergeSkills(workspace, {
      targetKey: survivor.key,
      sourceKeys: [absorbedA.key, absorbedB.key],
      expectedHashes: {
        [survivor.key]: survivor.hash,
        [absorbedA.key]: absorbedA.hash,
        [absorbedB.key]: absorbedB.hash,
      },
      content: mergedContent,
    })
    expect(result.skill.key).toBe(survivor.key)
    expect(readFileSync(result.skill.path, 'utf8')).toBe(mergedContent)
    expect(result.trashed.map(item => item.name)).toEqual(['release-checklist', 'release-hotfix'])
    expect(existsSync(join(home, 'skills', 'release-checklist'))).toBe(false)
    expect(existsSync(join(home, 'skills', 'release-hotfix.md'))).toBe(false)

    // Absorbed entries live in Trash with mergedInto metadata and are recoverable.
    const trash = skills.trashItems()
    expect(trash.filter(item => item.mergedInto === 'release-workflow').map(item => item.name).sort()).toEqual(['release-checklist', 'release-hotfix'])

    // Aliases resolve old absorbed names to survivor.
    expect(skills.aliases()).toEqual({
      'release-checklist': 'release-workflow',
      'release-hotfix': 'release-workflow',
    })
    // Cases were merged and deduplicated (original 1 + review 1 + unique 1 = 3, plus review case from checklist deduplicated or migrated).
    const survivorCases = skills.cases('release-workflow')
    expect(survivorCases.some(entry => entry.title === 'Tag check')).toBe(true)
    expect(survivorCases.filter(entry => entry.title === 'Shared check')).toHaveLength(1)
    expect(skills.cases('release-checklist')).toEqual(survivorCases)
    expect(skills.runs('release-workflow')).toHaveLength(1)

    // Survivor versions include migrated source versions plus the merge version entry.
    const versions = skills.versions(survivor.key)
    expect(versions[0]!.reason).toBe('merge')
    expect(versions.length).toBeGreaterThanOrEqual(3)
    for (const version of versions) {
      expect(skills.version(survivor.key, version.id).content.length).toBeGreaterThan(0)
    }

    // Open suggestion on survivor absorbed evidence from release-checklist without creating duplicate open update suggestions.
    const open = skills.suggestions(['pending', 'review'])
    expect(open.filter(item => item.skillKey === survivor.key)).toHaveLength(1)
    expect(open.find(item => item.skillKey === survivor.key)!.evidence.length).toBeGreaterThanOrEqual(2)

    // Market-installed skills must be rejected from merge.
    const marketLedger = skills.store.ledger()
    const installed = await skills.createSkill(workspace, { name: 'market-owned', description: 'Market skill.' })
    marketLedger.installs.push({
      skillKey: installed.key,
      registryId: 'official',
      name: 'market-owned',
      source: { type: 'github', repo: 'example/skills', path: 'market-owned' },
      hash: installed.hash,
      files: 1,
      installedAt: now.toISOString(),
    })
    skills.store.saveLedger(marketLedger)
    await expect(skills.mergeSkills(workspace, {
      targetKey: result.skill.key,
      sourceKeys: [installed.key],
      expectedHashes: { [result.skill.key]: result.skill.hash, [installed.key]: installed.hash },
    })).rejects.toThrow('Market-installed')
  })

  it('keeps discovery links intact when a custom skill would move during consolidation', async () => {
    const skills = new SkillsService(data, {
      dshHome: home, agentsHome: agents,
      skillRoots: { customRoot: join(root, 'shared-skills'), customLinks: ['user-dsh'], create: ['custom'], default: 'custom' },
    }, () => now)
    const linked = await skills.createSkill(workspace, { name: 'daily-flow', description: 'Daily.' })
    const target = await skills.createSkill(workspace, { name: 'all-flows', description: 'All.' })
    expect(() => skills.previewRenameSkill(workspace, { key: linked.key, newName: 'new-flow' })).toThrow('discovery link')
    await expect(skills.mergeSkills(workspace, {
      targetKey: target.key, sourceKeys: [linked.key], expectedHashes: { [target.key]: target.hash, [linked.key]: linked.hash },
    })).rejects.toThrow('discovery link')
    expect(readFileSync(join(home, 'skills', 'daily-flow', 'SKILL.md'), 'utf8')).toContain('Daily.')
  })

  it('keeps a backtest linked to its own archived version when two roots have identical version ids', async () => {
    const skills = service()
    const target = await skills.createSkill(workspace, { name: 'common-flow', description: 'Steps.' })
    const source = await skills.createSkill(workspace, { name: 'common-flow', description: 'Steps.', root: 'user-agents' })
    const version = skills.versions(source.key)[0]!
    expect(version.id).toBe(skills.versions(target.key)[0]!.id)
    const entry = await skills.saveCase({ skillName: source.name, title: 'Check', prompt: 'Run', checks: [{ text: 'Pass', must: true }] })
    const run = await skills.startRun({ skillName: source.name, target: { kind: 'version', skillKey: source.key, versionId: version.id }, caseIds: [entry.id] })
    await skills.finishRun({ id: run.id, status: 'completed' })
    await skills.mergeSkills(workspace, { targetKey: target.key, sourceKeys: [source.key], expectedHashes: { [target.key]: target.hash, [source.key]: source.hash } })
    const migrated = skills.runs(target.name)[0]!.target
    expect(migrated.skillKey).toBe(target.key)
    expect(migrated.versionId).not.toBe(version.id)
    expect(skills.version(target.key, migrated.versionId!).version.note).toBe(source.name)
  })

  it('restores archived content under the current name after rename and merge without rewriting history', async () => {
    const skills = service()
    const source = await skills.createSkill(workspace, { name: 'old-flow', description: 'Archived steps.' })
    const original = skills.versions(source.key)[0]!
    const { skill: renamed } = await skills.renameSkill(workspace, { key: source.key, newName: 'new-flow', expectedHash: source.hash })
    const restored = await skills.restoreVersion(workspace, { key: renamed.key, versionId: original.id, expectedHash: renamed.hash })
    expect(readFileSync(restored.path, 'utf8')).toContain('name: new-flow')
    const target = await skills.createSkill(workspace, { name: 'main-flow', description: 'Main steps.' })
    const { skill: merged } = await skills.mergeSkills(workspace, {
      targetKey: target.key, sourceKeys: [restored.key], expectedHashes: { [target.key]: target.hash, [restored.key]: restored.hash },
    })
    const restoredAgain = await skills.restoreVersion(workspace, { key: target.key, versionId: original.id, expectedHash: merged.hash })
    expect(readFileSync(restoredAgain.path, 'utf8')).toContain('name: main-flow')
    expect(readFileSync(restoredAgain.path, 'utf8')).toContain('Archived steps.')
    expect(skills.version(target.key, original.id).content).toContain('name: old-flow')
    const ids = skills.versions(target.key).map(version => version.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('keeps independent checks with the same prompt and cases referenced by past runs', async () => {
    const skills = service()
    const target = await skills.createSkill(workspace, { name: 'main-notes', description: 'Main.' })
    const source = await skills.createSkill(workspace, { name: 'extra-notes', description: 'Additional.' })
    const shared = { title: 'Release', prompt: 'Prepare notes', checks: [{ text: 'Has date', must: true }] }
    await skills.saveCase({ skillName: target.name, ...shared })
    const used = await skills.saveCase({ skillName: source.name, ...shared })
    await skills.saveCase({ skillName: source.name, ...shared, checks: [{ text: 'Has version', must: true }] })
    const run = await skills.startRun({ skillName: source.name, target: { kind: 'current', skillKey: source.key }, caseIds: [used.id] })
    await skills.finishRun({ id: run.id, status: 'completed' })
    await skills.mergeSkills(workspace, { targetKey: target.key, sourceKeys: [source.key], expectedHashes: { [target.key]: target.hash, [source.key]: source.hash } })
    expect(skills.cases(target.name)).toHaveLength(3)
    expect(skills.cases(target.name).map(entry => entry.id)).toContain(used.id)
    expect(skills.runs(target.name)[0]!.caseIds).toEqual([used.id])
  })

  it('refuses a merge that would drop cases over the limit before modifying either skill', async () => {
    const skills = service()
    const target = await skills.createSkill(workspace, { name: 'full-skill', description: 'Full.' })
    const source = await skills.createSkill(workspace, { name: 'more-cases', description: 'More.' })
    const checks = [{ text: 'Has date', must: true }]
    for (let i = 0; i < 40; i++) await skills.saveCase({ skillName: target.name, title: 'Date', prompt: `Draft ${i}`, checks })
    const extra = await skills.saveCase({ skillName: source.name, title: 'More', prompt: 'Review notes', checks })
    const input = { targetKey: target.key, sourceKeys: [source.key], expectedHashes: { [target.key]: target.hash, [source.key]: source.hash } }
    expect(() => skills.previewMergeSkills(workspace, input)).toThrow('40 cases')
    await expect(skills.mergeSkills(workspace, input)).rejects.toThrow('40 cases')
    expect(skills.cases(target.name)).toHaveLength(40)
    expect(skills.cases(source.name)).toEqual([extra])
    expect(existsSync(source.path)).toBe(true)
    expect(skills.trashItems()).toEqual([])
  })

  it('retains versions and backtests across a merge even when their combined history exceeds ordinary limits', async () => {
    const skills = service()
    const target = await skills.createSkill(workspace, { name: 'flow-target', description: 'Target.' })
    let source = await skills.createSkill(workspace, { name: 'flow-source', description: 'Source.' })
    for (let i = 1; i < 30; i++) {
      source = await skills.saveSkill(workspace, { key: source.key, expectedHash: source.hash, content: skill(source.name, `Version ${i}.`) })
    }
    const old = skills.versions(source.key)
    const history = skills.store.evals()
    for (const item of [source, target]) {
      for (let i = 0; i < 11; i++) history.runs.push({
        id: `${item.name}-${i}`, skillName: item.name, target: { kind: 'current', skillKey: item.key }, status: 'completed',
        caseIds: [], results: [], progress: { done: 0, total: 0 }, startedAt: now.toISOString(),
      })
    }
    skills.store.saveEvals(history)
    await skills.mergeSkills(workspace, { targetKey: target.key, sourceKeys: [source.key], expectedHashes: { [target.key]: target.hash, [source.key]: source.hash } })
    expect(skills.runs(target.name)).toHaveLength(22)
    expect(skills.versions(target.key)).toHaveLength(old.length + 2)
    for (const entry of old) expect(sha256(skills.version(target.key, entry.id).content)).toBe(entry.hash)
  })

  it('rolls back filesystem and version directories cleanly if ledger persistence fails during rename (#709)', async () => {
    const skills = service()
    const created = await skills.createSkill(workspace, { name: 'rollback-me', description: 'Original skill.' })
    const originalContent = readFileSync(created.path, 'utf8')
    const saveSpy = vi.spyOn(skills.store, 'saveLedger').mockImplementationOnce(() => {
      throw new Error('simulated disk full')
    })
    await expect(skills.renameSkill(workspace, { key: created.key, newName: 'rollback-target', expectedHash: created.hash })).rejects.toThrow('simulated disk full')
    saveSpy.mockRestore()

    expect(existsSync(join(home, 'skills', 'rollback-me', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(home, 'skills', 'rollback-target'))).toBe(false)
    expect(readFileSync(join(home, 'skills', 'rollback-me', 'SKILL.md'), 'utf8')).toBe(originalContent)
    const versions = skills.versions('user-dsh:rollback-me')
    expect(versions).toHaveLength(1)
    expect(skills.version('user-dsh:rollback-me', versions[0]!.id).content).toBe(originalContent)
  })

  it('rolls back trashed skills, survivor content, and version files if ledger persistence fails during merge (#709)', async () => {
    const skills = service()
    const survivor = await skills.createSkill(workspace, { name: 'merge-survivor', description: 'Survivor.' })
    const absorbed = await skills.createSkill(workspace, { name: 'merge-absorbed', description: 'Absorbed.' })
    const survivorOriginal = readFileSync(survivor.path, 'utf8')
    const absorbedOriginal = readFileSync(absorbed.path, 'utf8')
    const saveSpy = vi.spyOn(skills.store, 'saveLedger').mockImplementationOnce(() => {
      throw new Error('simulated merge disk full')
    })
    await expect(skills.mergeSkills(workspace, {
      targetKey: survivor.key,
      sourceKeys: [absorbed.key],
      expectedHashes: { [survivor.key]: survivor.hash, [absorbed.key]: absorbed.hash },
      content: `${skill('merge-survivor', 'Updated survivor.')}\nMerged body.\n`,
    })).rejects.toThrow('simulated merge disk full')
    saveSpy.mockRestore()

    expect(readFileSync(survivor.path, 'utf8')).toBe(survivorOriginal)
    expect(existsSync(absorbed.path)).toBe(true)
    expect(readFileSync(absorbed.path, 'utf8')).toBe(absorbedOriginal)
    expect(skills.trashItems()).toEqual([])
    expect(skills.versions(absorbed.key)).toHaveLength(1)
    expect(skills.version(absorbed.key, skills.versions(absorbed.key)[0]!.id).content).toBe(absorbedOriginal)
  })
})

describe('skill draft frontmatter repair (#859)', () => {
  it('repairs unquoted frontmatter scalars in recordDraft and round-trips exact values', async () => {
    const skills = service()
    const raw = [
      '---',
      'name: example',
      'description: Audit: a DSH plugin with #1 priority.',
      'whenToUse: Use when you need to audit: a plugin or skill #draft.',
      '---',
      '',
      '# Example',
      '',
      '1. Inspect the plugin.',
      '',
    ].join('\n')
    const draft = await skills.recordDraft(workspace, {
      skillName: 'example',
      content: raw,
      notes: 'Normalized frontmatter.',
      changes: ['Add example workflow'],
      guidance: [],
    })
    expect(draft.status).toBe('ready')
    const parsed = parseSkill(draft.content)
    expect('skill' in parsed).toBe(true)
    if ('skill' in parsed) {
      expect(parsed.skill.name).toBe('example')
      expect(parsed.skill.description).toBe('Audit: a DSH plugin with #1 priority.')
      expect(parsed.skill.whenToUse).toBe('Use when you need to audit: a plugin or skill #draft.')
    }
    const adopted = await skills.adoptDraft(workspace, draft.id)
    expect(adopted.skill.description).toBe('Audit: a DSH plugin with #1 priority.')
    expect(adopted.skill.whenToUse).toBe('Use when you need to audit: a plugin or skill #draft.')
  })

  it('keeps comments on valid metadata separate from the prose being repaired', () => {
    const raw = [
      '---',
      'name: example # stable id',
      'description: "Audit: check #1" # preserve this note',
      "whenToUse: 'Run: a check' # trigger",
      'disable-evolution: "true" # keep opt-out',
      "scope: [don't deploy, check] # list",
      '---',
      'Body',
    ].join('\n')
    expect(repairSkillFrontmatter(raw)).toBe(raw)
    const draft = raw.replace('"Audit: check #1" # preserve this note', 'Audit: check #1')
    expect(parseSkill(repairSkillFrontmatter(draft))).toMatchObject({
      skill: { name: 'example', description: 'Audit: check #1', whenToUse: 'Run: a check', evolutionDisabled: true, scope: ["don't deploy", 'check'] },
    })
  })

  it('quotes YAML-significant scalars while preserving valid YAML forms, literals, continuations, and CRLF', () => {
    const validPreserved = [
      '---',
      'name: preserve-me',
      'description: "Already: double-quoted #1"',
      "whenToUse: 'It''s: already single-quoted #2'",
      'disable-model-invocation: true',
      'user-invocable: false',
      'disable-evolution: true # keep opt-out',
      'version: 2',
      'scope:',
      '  - Audit: DSH plugins',
      'out-of-scope: [unrelated-ui, network-ops]',
      'notes: |',
      '  Line one: keep verbatim',
      '  Line two #keep',
      'summary: First line',
      '  second line continuation',
      '---',
      '',
      'Body: untouched #1',
      '',
    ].join('\r\n')
    expect(repairSkillFrontmatter(validPreserved)).toBe(validPreserved)
    const parsedPreserved = parseSkill(validPreserved)
    expect('skill' in parsedPreserved).toBe(true)

    const needsRepair = [
      '---',
      'name: repair-edge',
      'description: [Step 1] Audit "draft": check #1 [v2]',
      'whenToUse: `pnpm test` for @scope/pkg:',
      '---',
      '',
      'Body',
      '',
    ].join('\n')
    const repaired = repairSkillFrontmatter(needsRepair)
    expect(repairSkillFrontmatter(repaired)).toBe(repaired)
    const parsedRepaired = parseSkill(repaired)
    expect('skill' in parsedRepaired).toBe(true)
    if ('skill' in parsedRepaired) {
      expect(parsedRepaired.skill.description).toBe('[Step 1] Audit "draft": check #1 [v2]')
      expect(parsedRepaired.skill.whenToUse).toBe('`pnpm test` for @scope/pkg:')
    }

    expect(repairSkillFrontmatter('# no frontmatter\n')).toBe('# no frontmatter\n')
  })
})
