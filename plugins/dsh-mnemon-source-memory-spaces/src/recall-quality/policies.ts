import type {
  EvaluatedRecallQualityCandidate,
  RecallQualityCandidate,
  RecallQualityDecision,
  RecallQualityPolicy,
  RecallQualityPolicyContext,
} from './contracts.ts'

function expandedLimit(context: RecallQualityPolicyContext): number {
  return Math.min(50, Math.max(context.requestedLimit, Math.ceil(context.requestedLimit * context.config.candidateMultiplier)))
}

function scoreDecision(
  candidate: RecallQualityCandidate,
  context: RecallQualityPolicyContext,
  lowScoreAction: RecallQualityDecision['action'],
  nonPositiveAction: RecallQualityDecision['action'],
): RecallQualityDecision {
  const score = candidate.insight.score
  if (score === undefined) return { action: 'keep', tier: 'unknown', reason: 'unscored' }
  if (!Number.isFinite(score)) return { action: 'drop', tier: 'unknown', reason: 'invalid-score' }
  if (candidate.scoreSemantics?.kind === 'provider-native') {
    return { action: 'keep', tier: 'ranked', reason: 'native-score' }
  }
  if (candidate.scoreSemantics?.kind !== 'normalized-relevance') {
    return { action: 'keep', tier: 'unknown', reason: 'unscaled-score' }
  }
  if (score <= 0) return { action: nonPositiveAction, tier: 'low', reason: 'non-positive-score', normalizedScore: 0 }
  if (score > 1) return { action: 'keep', tier: 'ranked', reason: 'out-of-range-score' }
  if (score < context.config.lowScoreThreshold) return { action: lowScoreAction, tier: 'low', reason: 'low-score', normalizedScore: score }
  if (score < context.config.highScoreThreshold) return { action: 'keep', tier: 'medium', reason: 'medium-score', normalizedScore: score }
  return { action: 'keep', tier: 'high', reason: 'high-score', normalizedScore: score }
}

function primarySelection(candidates: readonly EvaluatedRecallQualityCandidate[], context: RecallQualityPolicyContext): EvaluatedRecallQualityCandidate[] {
  const limit = context.requestedLimit
  if (limit <= 0) return []
  const selected: EvaluatedRecallQualityCandidate[] = []
  for (const candidate of candidates) {
    if (candidate.decision.action === 'keep') {
      selected.push(candidate)
      if (selected.length >= limit) break
    }
  }
  return selected
}

export const STRICT_RECALL_QUALITY_POLICY: RecallQualityPolicy = {
  id: 'strict-v1',
  candidateLimit: expandedLimit,
  evaluate: (candidate, context) => scoreDecision(candidate, context, 'drop', 'drop'),
  select(candidates, context) {
    const limit = context.requestedLimit
    if (limit <= 0) return []
    const high: EvaluatedRecallQualityCandidate[] = []
    const scored: EvaluatedRecallQualityCandidate[] = []
    const unknown: EvaluatedRecallQualityCandidate[] = []
    let medium = 0
    let ranked = 0
    for (const candidate of candidates) {
      const { decision } = candidate
      if (decision.action !== 'keep') continue
      if (decision.tier === 'high') {
        high.push(candidate)
        if (high.length >= limit) return high
      } else if (decision.tier === 'medium') {
        if (medium < context.config.maxMediumResults) {
          medium += 1
          scored.push(candidate)
        }
      } else if (decision.tier === 'ranked') {
        if (ranked < context.config.maxRankedResults) {
          ranked += 1
          scored.push(candidate)
        }
      } else if (decision.tier === 'unknown' && unknown.length < context.config.maxUnknownResults) {
        unknown.push(candidate)
      }
    }
    return [...high, ...scored, ...unknown].slice(0, limit)
  },
}

export const BALANCED_RECALL_QUALITY_POLICY: RecallQualityPolicy = {
  id: 'balanced-v1',
  candidateLimit: expandedLimit,
  evaluate: (candidate, context) => scoreDecision(candidate, context, 'keep', 'drop'),
  select(candidates, context) {
    const limit = context.requestedLimit
    if (limit <= 0) return []
    const primary: EvaluatedRecallQualityCandidate[] = []
    const low: EvaluatedRecallQualityCandidate[] = []
    for (const candidate of candidates) {
      if (candidate.decision.action !== 'keep') continue
      if (candidate.decision.tier !== 'low') {
        primary.push(candidate)
        if (primary.length >= limit) return primary
      } else if (low.length < limit) {
        low.push(candidate)
      }
    }
    return [...primary, ...low].slice(0, limit)
  },
}

export const EXHAUSTIVE_RECALL_QUALITY_POLICY: RecallQualityPolicy = {
  id: 'exhaustive-v1',
  candidateLimit: expandedLimit,
  evaluate: (candidate, context) => scoreDecision(candidate, context, 'keep', 'keep'),
  select: primarySelection,
}

export const BUILTIN_RECALL_QUALITY_POLICIES = [
  STRICT_RECALL_QUALITY_POLICY,
  BALANCED_RECALL_QUALITY_POLICY,
  EXHAUSTIVE_RECALL_QUALITY_POLICY,
] as const
