import { useId, type ComponentProps, type JSX } from 'react'
import { Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { RUNTIME_MEMORY_LIMIT_MAX_BYTES, RUNTIME_MEMORY_LIMITS } from 'dsh-mnemon-source-runtime/contracts'
import {
  DEFAULT_IDLE_REVIEW,
  DEFAULT_IDLE_REVIEW_MS,
  DEFAULT_RUNTIME_CAPTURE_MODE,
  DEFAULT_RUNTIME_MAINTENANCE_MAX_TOKENS,
  DOCUMENTS_DEFAULT_LIMIT_BYTES,
  DOCUMENTS_MAX_LIMIT_BYTES,
  MAX_IDLE_REVIEW_MS,
  MAX_RUNTIME_CAPTURE_INSTRUCTIONS,
  MIN_IDLE_REVIEW_MS,
  RUNTIME_CAPTURE_MODES,
  type ClientConnectionHandle,
  type ClientSettingsScope,
  type Config,
  type ResolvedIdleReviewConfig,
  type RuntimeCaptureConfig,
  type SettingsOperation,
  type SkillsConfig,
} from '../host/protocol.ts'
import { installMemoryComponentFallbackUI, installMemoryComponentUI, type MemoryComponentSettingsProps, type MemoryComponentUIContext } from './component-ui.tsx'
import { Callout } from './feedback.tsx'
import type { MnemonTranslate } from './locales.ts'
import { MemorySpacesSettings } from './memory-spaces-client.ts'
import css from './MnemonSettingsCard.module.css'
import type { MnemonDirectoryPicker } from './picker.ts'
import { AdvancedSection, SelectRow, SettingRow, ToggleRow } from './settings-controls.tsx'
import { PanelActions, stagedInputKeyDown, useLive, useScope, useStaged, WriteFailure } from './settings-panel.tsx'
import { SKILLS_PACKAGE, SkillsSettings } from './skills-settings.tsx'
import { TaskAgentModelRows, useTaskAgentModel } from './task-agent-model.tsx'
import { Heading } from './heading-level.tsx'

export const RUNTIME_PACKAGE = 'dsh-mnemon-source-runtime'
export const DOCUMENTS_PACKAGE = 'dsh-mnemon-source-documents'
export const MEMORY_SPACES_PACKAGE = 'dsh-mnemon-source-memory-spaces'
export const THREE_TIER_PACKAGE = 'dsh-mnemon-strategy-default-three-tier'

export interface ShippedSettingsServices {
  scope: ClientSettingsScope<Config>
  skillsScope?: ClientSettingsScope<SkillsConfig>
  connection?: ClientConnectionHandle
  directoryPicker?: MnemonDirectoryPicker
  t: MnemonTranslate
}

export function installShippedComponentSettings(ctx: MemoryComponentUIContext & { locale?: ComponentProps<typeof MemorySpacesSettings>['locale'] }, services: ShippedSettingsServices): () => void {
  const { locale } = ctx
  const disposers = [
    installMemoryComponentUI(ctx, { packageName: RUNTIME_PACKAGE, settings: page => <RuntimeSettings {...services} page={page} /> }),
    installMemoryComponentUI(ctx, { packageName: DOCUMENTS_PACKAGE, settings: page => <DocumentsSettings {...services} page={page} /> }),
    installMemoryComponentFallbackUI(ctx, { packageName: MEMORY_SPACES_PACKAGE, settings: page => <MemorySpacesSettings {...page} {...(locale === undefined ? {} : { locale })} /> }),
    installMemoryComponentUI(ctx, { packageName: THREE_TIER_PACKAGE, settings: page => <ThreeTierSettings {...services} page={page} /> }),
    ...(services.skillsScope === undefined ? [] : [installMemoryComponentUI(ctx, {
      packageName: SKILLS_PACKAGE,
      settings: page => <SkillsSettings scope={services.skillsScope!} page={page} connection={services.connection} directoryPicker={services.directoryPicker} t={services.t} />,
    })]),
  ]
  return () => { for (const dispose of disposers.reverse()) dispose() }
}

const RUNTIME_LIMITS = ['userLimitBytes', 'memoryLimitBytes'] as const
type RuntimeLimits = Record<typeof RUNTIME_LIMITS[number], string>

function runtimeLimitValue(text: string): number | undefined {
  if (text.trim() === '') return undefined
  const value = Number(text)
  return Number.isInteger(value) && value >= 1 && value <= RUNTIME_MEMORY_LIMIT_MAX_BYTES ? value : undefined
}

const RUNTIME_MAINTENANCE_MIN_TOKENS = 128
const RUNTIME_MAINTENANCE_MAX_TOKENS = 131_072

function runtimeMaintenanceTokens(text: string): number | undefined {
  if (text.trim() === '') return undefined
  const value = Number(text)
  return Number.isInteger(value) && value >= RUNTIME_MAINTENANCE_MIN_TOKENS && value <= RUNTIME_MAINTENANCE_MAX_TOKENS ? value : undefined
}

function documentsLimitValue(text: string): number | undefined {
  if (text.trim() === '') return undefined
  const value = Number(text)
  return Number.isInteger(value) && value >= 1 && value <= DOCUMENTS_MAX_LIMIT_BYTES ? value : undefined
}

function formatByteEquivalent(bytes: number | undefined): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return null
  const formatUnit = (value: number, unit: string): string => {
    const rounded = Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/u, '')
    return `${rounded} ${unit}`
  }
  if (bytes >= 1024 * 1024) return formatUnit(bytes / (1024 * 1024), 'MiB')
  if (bytes >= 1024) return formatUnit(bytes / 1024, 'KiB')
  return `${bytes} B`
}

function formatTokenBadge(tokens: number | undefined): string | undefined {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return undefined
  if (tokens >= 1024 && tokens % 1024 === 0) return `${tokens / 1024}K tok`
  return `${tokens} tok`
}

function RuntimeCaptureSettings({ scope, saved, disabled, t }: Pick<ShippedSettingsServices, 'scope' | 't'> & {
  saved: RuntimeCaptureConfig | undefined
  disabled: boolean
}): JSX.Element {
  const id = useId()
  const savedMode = saved?.mode ?? DEFAULT_RUNTIME_CAPTURE_MODE
  const capture = useStaged({ mode: savedMode, instructions: saved?.instructions ?? '' }, async draft => {
    const instructions = draft.mode === 'custom' ? draft.instructions.trim() : saved?.instructions
    const value = { mode: draft.mode, ...(instructions ? { instructions } : {}) }
    await scope.mutate([{ op: 'set', path: ['runtimeMemory', 'capture'], value }])
  })
  const { mode, instructions } = capture.draft
  const empty = mode === 'custom' && !instructions.trim()
  const invalid = empty && instructions.length > 0 ? t('config.runtimeCaptureRequired') : null
  const locked = disabled || capture.saving
  return <section className={css.panelSection} data-settings-section="capture" aria-labelledby={id}>
    <div className={css.panelHeading}>
      <Heading id={id}>{t('config.runtimeCaptureTitle')}</Heading>
      <p>{t('config.runtimeCaptureHint')}</p>
    </div>
    <div className={css.inlineChoices} role="radiogroup" aria-labelledby={id} aria-describedby={`${id}-detail`}>
      {RUNTIME_CAPTURE_MODES.map(value => <label key={value}>
        <input type="radio" name={id} value={value} checked={mode === value} disabled={locked} onChange={() => capture.edit({ mode: value })} />
        <span>{t(`config.runtimeCapture.${value}`)}</span>
      </label>)}
    </div>
    <p className={css.panelNote} id={`${id}-detail`}>{t(`config.runtimeCapture.${mode}Hint`)}</p>
    {mode === 'custom' && <>
      <div className={css.captureLabel}>
        <label htmlFor={`${id}-instructions`}>{t('config.runtimeCaptureInstructions')}</label>
        <span id={`${id}-count`}>{instructions.length} / {MAX_RUNTIME_CAPTURE_INSTRUCTIONS}</span>
      </div>
      <textarea className={css.workspacePaths} id={`${id}-instructions`} rows={3} disabled={locked} maxLength={MAX_RUNTIME_CAPTURE_INSTRUCTIONS}
        aria-describedby={`${id}-detail ${id}-count`} aria-invalid={invalid !== null} placeholder={t('config.runtimeCaptureExample')}
        value={instructions} onChange={event => capture.edit({ instructions: event.target.value })}
        onKeyDown={stagedInputKeyDown(capture, { canApply: !disabled && !empty && invalid === null && (mode === 'custom' || mode !== savedMode), multiline: true })} />
    </>}
    <PanelActions dirty={capture.dirty && (mode === 'custom' || mode !== savedMode)} saving={capture.saving} applied={capture.applied} failed={capture.failed}
      disabled={disabled || empty} t={t} invalid={invalid} onDiscard={capture.discard} onApply={() => { void capture.apply() }} />
  </section>
}

export function RuntimeSettings(props: ShippedSettingsServices & { page: MemoryComponentSettingsProps }): JSX.Element {
  const { scope, page, t } = props
  const baseId = useId()
  const snapshot = useScope(scope)
  const saved: 'storage' | 'global' = snapshot.value?.runtimeUserScope === 'global' ? 'global' : 'storage'
  const profile = useLive(saved, async value => { await scope.mutate([{ op: 'set', path: ['runtimeUserScope'], value }]) })
  const disabled = !page.writable || snapshot.status === 'loading' || !snapshot.writable
  const configured = snapshot.value?.runtimeMemory
  const compact = useLive(configured?.compactGuidance === true, async value => {
    await scope.mutate([{ op: 'set', path: ['runtimeMemory', 'compactGuidance'], value }])
  })
  const deferred = useLive(configured?.deferLowPriority === true, async value => {
    await scope.mutate([{ op: 'set', path: ['runtimeMemory', 'deferLowPriority'], value }])
  })
  const bm25 = useLive(configured?.bm25Recall === true, async value => {
    await scope.mutate([{ op: 'set', path: ['runtimeMemory', 'bm25Recall'], value }])
  })
  const prefetch = useLive(configured?.contentPrefetch === true, async value => {
    await scope.mutate([{ op: 'set', path: ['runtimeMemory', 'contentPrefetch'], value }])
  })
  const indexPush = useLive(configured?.indexPush === true, async value => {
    await scope.mutate([{ op: 'set', path: ['runtimeMemory', 'indexPush'], value }])
  })
  const inheritance = useLive(configured?.inheritToSubagents === true, async value => {
    await scope.mutate([{ op: 'set', path: ['runtimeMemory', 'inheritToSubagents'], value }])
  })
  const savedSnapshotRefresh: 'on-change' | 'session-start' = configured?.snapshotRefresh === 'session-start' ? 'session-start' : 'on-change'
  const snapshotRefresh = useLive(savedSnapshotRefresh, async value => {
    await scope.mutate([{ op: 'set', path: ['runtimeMemory', 'snapshotRefresh'], value }])
  })
  const savedLimits: RuntimeLimits = {
    userLimitBytes: String(configured?.userLimitBytes ?? RUNTIME_MEMORY_LIMITS.user),
    memoryLimitBytes: String(configured?.memoryLimitBytes ?? RUNTIME_MEMORY_LIMITS.memory),
  }
  const limits = useStaged(savedLimits, async draft => {
    const changed = RUNTIME_LIMITS.filter(key => runtimeLimitValue(draft[key]) !== runtimeLimitValue(savedLimits[key]))
    if (changed.length > 0) await scope.mutate(changed.map(key => ({
      op: 'set', path: ['runtimeMemory', key], value: runtimeLimitValue(draft[key])!,
    })))
  })
  const savedMaintenance = String(configured?.maintenanceMaxTokens ?? DEFAULT_RUNTIME_MAINTENANCE_MAX_TOKENS)
  const maintenance = useStaged({ maintenanceMaxTokens: savedMaintenance }, async draft => {
    const next = runtimeMaintenanceTokens(draft.maintenanceMaxTokens)
    if (next !== undefined && next !== runtimeMaintenanceTokens(savedMaintenance)) {
      await scope.mutate([{ op: 'set', path: ['runtimeMemory', 'maintenanceMaxTokens'], value: next }])
    }
  })
  const invalid = RUNTIME_LIMITS.find(key => runtimeLimitValue(limits.draft[key]) === undefined)
  const maintenanceValue = runtimeMaintenanceTokens(maintenance.draft.maintenanceMaxTokens)
  const invalidMaintenance = maintenanceValue === undefined
  return <>
    <section className={css.panelSection} aria-labelledby={`${baseId}-scope-heading`}>
      <div className={css.panelHeading}>
        <Heading id={`${baseId}-scope-heading`}>{t('config.runtimeSectionScope')}</Heading>
      </div>
      <div className={css.rows}>
        <div data-settings-section="user-scope">
          <SelectRow id="mnemon-runtime-user-scope" label={t('config.runtimeUserScopeTitle')} value={profile.value} disabled={disabled} onChange={profile.set} options={[
            { value: 'storage', label: t('config.runtimeUserScopeStorage'), detail: t('config.runtimeUserScopeStorageHint') },
            { value: 'global', label: t('config.runtimeUserScopeGlobal'), detail: t('config.runtimeUserScopeGlobalHint') },
          ]} />
        </div>
        <div data-settings-section="snapshot-refresh">
          <SelectRow id="mnemon-runtime-snapshot-refresh" label={t('config.runtimeSnapshotRefreshTitle')} value={snapshotRefresh.value} disabled={disabled} onChange={snapshotRefresh.set} options={[
            { value: 'on-change', label: t('config.runtimeSnapshotRefreshOnChange'), detail: t('config.runtimeSnapshotRefreshOnChangeHint') },
            { value: 'session-start', label: t('config.runtimeSnapshotRefreshSessionStart'), detail: t('config.runtimeSnapshotRefreshSessionStartHint') },
          ]} />
        </div>
        <div data-settings-section="inheritance">
          <ToggleRow id="mnemon-runtime-inherit-subagents" label={t('config.runtimeInheritance')}
            hint={t('config.runtimeInheritanceHint')} checked={inheritance.value} disabled={disabled} onChange={inheritance.set} />
        </div>
        <div data-settings-section="deferred-runtime">
          <ToggleRow id="mnemon-runtime-compact-guidance" label={t('config.runtimeCompactGuidance')}
            hint={t('config.runtimeCompactGuidanceHint')} checked={compact.value} disabled={disabled} onChange={compact.set} />
          <ToggleRow id="mnemon-runtime-defer-low" label={t('config.runtimeDeferred')}
            hint={t('config.runtimeDeferredHint')} checked={deferred.value} disabled={disabled} onChange={deferred.set} />
          <ToggleRow id="mnemon-runtime-bm25" label={t('config.runtimeBm25RecallLabel')} ariaLabel={t('config.runtimeBm25Recall')}
            badge={<Tag tone="info">{t('board.experimental')}</Tag>}
            hint={t('config.runtimeBm25RecallHint')} checked={bm25.value} disabled={disabled} onChange={bm25.set} />
          <ToggleRow id="mnemon-runtime-index-push" label={t('config.runtimeIndexPushLabel')} ariaLabel={t('config.runtimeIndexPush')}
            badge={<Tag tone="info">{t('board.experimental')}</Tag>}
            hint={t('config.runtimeIndexPushHint')} checked={indexPush.value} disabled={disabled} onChange={indexPush.set} />
          <ToggleRow id="mnemon-runtime-content-prefetch" label={t('config.runtimeContentPrefetch')}
            badge={<Tag tone="info">{t('board.experimental')}</Tag>}
            hint={t('config.runtimeContentPrefetchHint')} checked={prefetch.value} disabled={disabled} onChange={prefetch.set} />
        </div>
      </div>
      <WriteFailure error={profile.failed ?? snapshotRefresh.failed ?? inheritance.failed ?? compact.failed ?? deferred.failed ?? bm25.failed ?? indexPush.failed ?? prefetch.failed} t={t} />
    </section>
    <RuntimeCaptureSettings scope={scope} saved={configured?.capture} disabled={disabled} t={t} />
    <section className={css.panelSection} data-settings-section="limits" aria-labelledby="mnemon-runtime-limits">
      <div className={css.panelHeading}>
        <Heading id="mnemon-runtime-limits">{t('config.runtimeLimitsTitle')}</Heading>
        <p id="mnemon-runtime-limits-hint">{t('config.runtimeLimitsHint', { user: RUNTIME_MEMORY_LIMITS.user / 1024, memory: RUNTIME_MEMORY_LIMITS.memory / 1024 })}</p>
      </div>
      <div className={css.rows}>
        {RUNTIME_LIMITS.map(key => {
          const parsed = runtimeLimitValue(limits.draft[key])
          const equiv = formatByteEquivalent(parsed)
          return <SettingRow key={key} htmlFor={`${baseId}-${key}`} title={t(`config.runtime.${key}`)}>
            {equiv !== null && <span className={css.inputEquiv} aria-hidden="true">{equiv}</span>}
            <input id={`${baseId}-${key}`} className={css.numberInput} type="number" min="1" max={RUNTIME_MEMORY_LIMIT_MAX_BYTES} step="1" inputMode="numeric"
              value={limits.draft[key]} disabled={disabled || limits.saving} aria-describedby="mnemon-runtime-limits-hint"
              aria-invalid={parsed === undefined}
              onChange={event => limits.edit({ [key]: event.target.value })}
              onKeyDown={stagedInputKeyDown(limits, { canApply: !disabled && invalid === undefined })} />
          </SettingRow>
        })}
      </div>
      <PanelActions dirty={limits.dirty} saving={limits.saving} applied={limits.applied} failed={limits.failed} disabled={disabled} t={t}
        note={t('config.runtimeLimitsApply')}
        invalid={invalid === undefined ? null : t('config.runtimeLimitInvalid', { field: t(`config.runtime.${invalid}`), max: RUNTIME_MEMORY_LIMIT_MAX_BYTES })}
        onDiscard={limits.discard} onApply={() => { void limits.apply() }} />
      <AdvancedSection title={t('config.runtimeAdvanced')} hint={t('config.runtimeMaintenanceHint', { defaultTokens: DEFAULT_RUNTIME_MAINTENANCE_MAX_TOKENS })}
        badge={formatTokenBadge(maintenanceValue)} section="maintenance" activeSection={page.section}>
        <div className={css.rows}>
          <SettingRow htmlFor={`${baseId}-maintenance`} title={t('config.runtime.maintenanceMaxTokens')}>
            <span className={css.unitInput}>
              <input id={`${baseId}-maintenance`} type="number" min={RUNTIME_MAINTENANCE_MIN_TOKENS} max={RUNTIME_MAINTENANCE_MAX_TOKENS} step="1" inputMode="numeric"
                value={maintenance.draft.maintenanceMaxTokens} disabled={disabled || maintenance.saving}
                aria-invalid={invalidMaintenance}
                onChange={event => maintenance.edit({ maintenanceMaxTokens: event.target.value })}
                onKeyDown={stagedInputKeyDown(maintenance, { canApply: !disabled && !invalidMaintenance })} />
              <span className={css.unitSuffix} aria-hidden="true">tok</span>
            </span>
          </SettingRow>
        </div>
        <PanelActions dirty={maintenance.dirty} saving={maintenance.saving} applied={maintenance.applied} failed={maintenance.failed} disabled={disabled} t={t}
          invalid={invalidMaintenance ? t('config.runtimeMaintenanceInvalid', {
            field: t('config.runtime.maintenanceMaxTokens'),
            min: RUNTIME_MAINTENANCE_MIN_TOKENS,
            max: RUNTIME_MAINTENANCE_MAX_TOKENS,
          }) : null}
          onDiscard={maintenance.discard} onApply={() => { void maintenance.apply() }} />
      </AdvancedSection>
    </section>
  </>
}

export function DocumentsSettings(props: ShippedSettingsServices & { page: MemoryComponentSettingsProps }): JSX.Element {
  const { scope, page, t } = props
  const baseId = useId()
  const snapshot = useScope(scope)
  const disabled = !page.writable || snapshot.status === 'loading' || !snapshot.writable
  const savedScope: 'storage' | 'global' = snapshot.value?.documentsScope === 'global' ? 'global' : 'storage'
  const documentsScope = useLive(savedScope, async value => {
    await scope.mutate([{ op: 'set', path: ['documentsScope'], value }])
  })
  const configured = snapshot.value?.documents
  const savedLimit = String(configured?.limitBytes ?? DOCUMENTS_DEFAULT_LIMIT_BYTES)
  const capacity = useStaged({ limitBytes: savedLimit }, async draft => {
    const next = documentsLimitValue(draft.limitBytes)
    if (next !== undefined && next !== documentsLimitValue(savedLimit)) {
      await scope.mutate([{ op: 'set', path: ['documents'], value: { ...configured, limitBytes: next } }])
    }
  })
  const parsedLimit = documentsLimitValue(capacity.draft.limitBytes)
  const invalid = parsedLimit === undefined
  const equiv = formatByteEquivalent(parsedLimit)
  return <section className={css.panelSection} aria-label={page.component.label}>
    <div className={css.rows}>
      <div data-settings-section="documents-scope">
        <SelectRow id="mnemon-documents-modal-scope" label={t('config.documentsScopeTitle')} value={documentsScope.value} disabled={disabled} onChange={documentsScope.set} options={[
          { value: 'storage', label: t('config.componentScopeStorage'), detail: t('config.documentsScopeStorageHint') },
          { value: 'global', label: t('config.componentScopeGlobal'), detail: t('config.documentsScopeGlobalHint') },
        ]} />
        <div className={css.rowDetail}><p className={css.panelNote}>{t('config.componentScopeSwitchHint')}</p></div>
      </div>
      <div data-settings-section="capacity">
        <SettingRow htmlFor={`${baseId}-limit`} title={t('config.documents.limitBytes')} hint={<span id={`${baseId}-limit-hint`}>{t('config.documentsLimitsHint', {
          defaultMiB: DOCUMENTS_DEFAULT_LIMIT_BYTES / (1024 * 1024),
          maxMiB: DOCUMENTS_MAX_LIMIT_BYTES / (1024 * 1024),
        })}</span>}>
          {equiv !== null && <span className={css.inputEquiv} aria-hidden="true">{equiv}</span>}
          <input id={`${baseId}-limit`} className={css.numberInput} type="number" min="1" max={DOCUMENTS_MAX_LIMIT_BYTES} step="1" inputMode="numeric"
            value={capacity.draft.limitBytes} disabled={disabled || capacity.saving} aria-describedby={`${baseId}-limit-hint`}
            aria-invalid={invalid}
            onChange={event => capacity.edit({ limitBytes: event.target.value })}
            onKeyDown={stagedInputKeyDown(capacity, { canApply: !disabled && !invalid })} />
        </SettingRow>
      </div>
    </div>
    <WriteFailure error={documentsScope.failed} t={t} />
    <PanelActions dirty={capacity.dirty} saving={capacity.saving} applied={capacity.applied} failed={capacity.failed} disabled={disabled} t={t}
      note={t('config.documentsLimitsApply')}
      invalid={invalid ? t('config.documentsLimitInvalid', { field: t('config.documents.limitBytes'), max: DOCUMENTS_MAX_LIMIT_BYTES }) : null}
      onDiscard={capacity.discard} onApply={() => { void capacity.apply() }} />
  </section>
}

type ReviewChoice = Pick<ResolvedIdleReviewConfig, 'enabled' | 'silent' | 'cleanupSessions' | 'runtimeMemory' | 'persistWatermark' | 'provider' | 'fallback' | 'agentTeams'>
type ReviewLimits = Pick<ResolvedIdleReviewConfig, 'minIntervalMs' | 'maxPerSession' | 'maxConcurrent' | 'globalMaxPerHour' | 'globalMaxPerDay' | 'maxContextChars' | 'maxTokens' | 'maxSteps' | 'timeoutMs'>
type ReviewLimitKey = 'idleReviewMs' | keyof ReviewLimits
type ReviewLimitValues = ReviewLimits & { idleReviewMs: number }

const REVIEW_LIMIT_KEYS: ReadonlyArray<keyof ReviewLimits> = ['minIntervalMs', 'maxPerSession', 'maxConcurrent', 'globalMaxPerHour', 'globalMaxPerDay', 'maxContextChars', 'maxTokens', 'maxSteps', 'timeoutMs']
const LIMITS: ReadonlyArray<{ key: ReviewLimitKey; min: number; max: number; scale: number; unit: string }> = [
  { key: 'idleReviewMs', min: MIN_IDLE_REVIEW_MS, max: MAX_IDLE_REVIEW_MS, scale: 1_000, unit: 's' },
  { key: 'minIntervalMs', min: 5_000, max: 86_400_000, scale: 1_000, unit: 's' },
  { key: 'maxPerSession', min: 0, max: 200, scale: 1, unit: 'x' },
  { key: 'maxConcurrent', min: 0, max: 20, scale: 1, unit: 'x' },
  { key: 'globalMaxPerHour', min: 0, max: 200, scale: 1, unit: '/h' },
  { key: 'globalMaxPerDay', min: 0, max: 2_000, scale: 1, unit: '/d' },
  { key: 'maxContextChars', min: 1_000, max: 1_000_000, scale: 1, unit: 'ch' },
  { key: 'maxTokens', min: 128, max: 131_072, scale: 1, unit: 'tok' },
  { key: 'maxSteps', min: 1, max: 100, scale: 1, unit: 'x' },
  { key: 'timeoutMs', min: 5_000, max: 3_600_000, scale: 1_000, unit: 's' },
]

function reviewOf(value: Config | undefined): ResolvedIdleReviewConfig {
  return { ...DEFAULT_IDLE_REVIEW, ...value?.idleReview }
}

function idleReviewMsOf(value: Config | undefined): number {
  return typeof value?.idleReviewMs === 'number' ? value.idleReviewMs : DEFAULT_IDLE_REVIEW_MS
}

const choiceOf = (review: ResolvedIdleReviewConfig): ReviewChoice => ({ enabled: review.enabled, silent: review.silent, cleanupSessions: review.cleanupSessions, runtimeMemory: review.runtimeMemory, persistWatermark: review.persistWatermark, provider: review.provider, fallback: review.fallback, agentTeams: review.agentTeams })
const limitsOf = (review: ResolvedIdleReviewConfig, idleReviewMs: number): Record<ReviewLimitKey, string> => {
  const values: ReviewLimitValues = {
    idleReviewMs,
    minIntervalMs: review.minIntervalMs,
    maxPerSession: review.maxPerSession,
    maxConcurrent: review.maxConcurrent,
    globalMaxPerHour: review.globalMaxPerHour,
    globalMaxPerDay: review.globalMaxPerDay,
    maxContextChars: review.maxContextChars,
    maxTokens: review.maxTokens,
    maxSteps: review.maxSteps,
    timeoutMs: review.timeoutMs,
  }
  return Object.fromEntries(LIMITS.map(limit => [limit.key, String(values[limit.key] / limit.scale)])) as Record<ReviewLimitKey, string>
}

function limitValue(limit: typeof LIMITS[number], text: string): number | undefined {
  if (text.trim() === '') return undefined
  const value = Math.round(Number(text) * limit.scale)
  return Number.isInteger(value) && value >= limit.min && value <= limit.max ? value : undefined
}

function reviewWrite<T extends Partial<ResolvedIdleReviewConfig>>(configured: Config['idleReview'], next: T, before: T): SettingsOperation[] {
  const changed = (Object.keys(next) as Array<keyof T & string>).filter(key => next[key] !== before[key])
  if (changed.length === 0) return []
  return [{ op: 'set', path: ['idleReview'], value: { ...configured, ...Object.fromEntries(changed.map(key => [key, next[key]])) } }]
}

export function ThreeTierSettings(props: ShippedSettingsServices & { page: MemoryComponentSettingsProps }): JSX.Element {
  const { scope, connection, page, t } = props
  const snapshot = useScope(scope)
  const savedReview = reviewOf(snapshot.value)
  const savedIdleReviewMs = idleReviewMsOf(snapshot.value)
  const taskAgent = useTaskAgentModel({ scope, connection, sessionId: page.sessionId, workspaceId: page.workspace?.id })
  const configured = snapshot.value?.idleReview
  const choice = useLive(choiceOf(savedReview), async next => {
    const operations = reviewWrite(configured, next, choiceOf(savedReview))
    if (operations.length > 0) await scope.mutate(operations)
  })
  const limits = useStaged(limitsOf(savedReview, savedIdleReviewMs), async draft => {
    const next = Object.fromEntries(LIMITS.map(limit => [limit.key, limitValue(limit, draft[limit.key])!])) as ReviewLimitValues
    const nextReview = Object.fromEntries(REVIEW_LIMIT_KEYS.map(key => [key, next[key]])) as ReviewLimits
    const beforeReview = Object.fromEntries(REVIEW_LIMIT_KEYS.map(key => [key, savedReview[key]])) as ReviewLimits
    const operations: SettingsOperation[] = [
      ...(next.idleReviewMs === savedIdleReviewMs ? [] : [{ op: 'set' as const, path: ['idleReviewMs'], value: next.idleReviewMs }]),
      ...reviewWrite(configured, nextReview, beforeReview),
    ]
    if (operations.length > 0) await scope.mutate(operations)
  })
  const disabled = !page.writable || snapshot.status === 'loading' || !snapshot.writable
  return <section className={css.panelSection} aria-labelledby="mnemon-three-tier-background">
    <div className={css.panelHeading}>
      <Heading id="mnemon-three-tier-background">{t('config.backgroundTitle')}</Heading>
      <p>{t('config.backgroundDescription')}</p>
      {taskAgent.catalog.state === 'loading' && <span className={css.miniSpinner} aria-hidden="true" />}
    </div>
    {!page.component.enabled && <Callout tone="idle" title={t('threeTier.offNote')} />}
    <div className={css.rows}>
      <TaskAgentModelRows mode={taskAgent.choosing ? 'fixed' : taskAgent.route.mode} route={taskAgent.route} settled={taskAgent.settled} choosing={taskAgent.choosing}
        catalog={taskAgent.catalog.value} state={taskAgent.catalog.state} error={taskAgent.catalog.error} retry={taskAgent.retry}
        disabled={disabled} onMode={taskAgent.setMode} onRoute={taskAgent.setRoute} t={t} />
      <IdleReviewRows supportsCleanup={taskAgent.catalog.value?.supportsReviewCleanup === true} choice={choice.value} limits={limits} disabled={disabled} activeSection={page.section} onChoice={next => choice.set({ ...choice.value, ...next })} t={t} />
    </div>
    <WriteFailure error={taskAgent.failed ?? choice.failed} t={t} />
  </section>
}

function IdleReviewRows(props: {
  supportsCleanup: boolean
  choice: ReviewChoice
  limits: ReturnType<typeof useStaged<Record<ReviewLimitKey, string>>>
  disabled: boolean
  activeSection?: string | undefined
  onChoice: (next: Partial<ReviewChoice>) => void
  t: MnemonTranslate
}): JSX.Element {
  const { choice, limits, t } = props
  const baseId = useId()
  const invalid = LIMITS.find(limit => limitValue(limit, limits.draft[limit.key]) === undefined)
  const globalBadgeParts = [
    Number(limits.draft.maxConcurrent) > 0 ? `${limits.draft.maxConcurrent}c` : undefined,
    Number(limits.draft.globalMaxPerHour) > 0 ? `${limits.draft.globalMaxPerHour}/h` : undefined,
    Number(limits.draft.globalMaxPerDay) > 0 ? `${limits.draft.globalMaxPerDay}/d` : undefined,
  ].filter((part): part is string => part !== undefined)
  const limitsBadge = [`${limits.draft.idleReviewMs}s`, `${limits.draft.minIntervalMs}s`, `${limits.draft.maxPerSession}x`, ...globalBadgeParts].join(' · ')
  return <>
    <ToggleRow id="mnemon-idle-review" label={t('config.reviewTitle')} ariaLabel={t('config.reviewEnabled')} hint={t('config.reviewDescription')} checked={choice.enabled} disabled={props.disabled} onChange={enabled => props.onChoice({ enabled })} />
    {props.supportsCleanup && <ToggleRow id="mnemon-review-cleanup" label={t('config.reviewCleanup')} hint={t('config.reviewCleanupHint')} checked={choice.cleanupSessions} disabled={props.disabled} onChange={cleanupSessions => props.onChoice({ cleanupSessions })} />}
    {choice.enabled && <div className={css.evolutionGroup}>
      <ToggleRow id="mnemon-review-silent" label={t('config.reviewSilent')} hint={t('config.reviewSilentHint')} checked={choice.silent} disabled={props.disabled} onChange={silent => props.onChoice({ silent })} />
      <ToggleRow id="mnemon-review-persist-watermark" label={t('config.reviewPersistWatermark')} hint={t('config.reviewPersistWatermarkHint')} checked={choice.persistWatermark} disabled={props.disabled} onChange={persistWatermark => props.onChoice({ persistWatermark })} />
      <ToggleRow id="mnemon-review-runtime-memory" label={t('config.reviewRuntimeMemory')} hint={t('config.reviewRuntimeMemoryHint')} checked={choice.runtimeMemory} disabled={props.disabled} onChange={runtimeMemory => props.onChoice({ runtimeMemory })} />
      <SelectRow id="mnemon-review-provider" label={t('config.reviewProvider')} value={choice.provider} disabled={props.disabled} onChange={provider => props.onChoice({ provider })} options={[
        { value: 'spawn', label: t('config.reviewSpawn'), detail: t('config.reviewSpawnHint') },
        { value: 'fork', label: t('config.reviewFork'), detail: t('config.reviewForkHint') },
      ]} />
      {choice.provider === 'fork' && <SelectRow id="mnemon-review-fallback" label={t('config.reviewFallback')} value={choice.fallback} disabled={props.disabled} onChange={fallback => props.onChoice({ fallback })} options={[
        { value: 'spawn', label: t('config.reviewSpawn') },
        { value: 'skip', label: t('config.reviewSkip') },
      ]} />}
      <SelectRow id="mnemon-review-teams" label={t('config.reviewAgentTeams')} value={choice.agentTeams} disabled={props.disabled} onChange={agentTeams => props.onChoice({ agentTeams })} options={[
        { value: 'pause', label: t('config.reviewTeamPause'), detail: t('config.reviewTeamPauseHint') },
        { value: 'scoped', label: t('config.reviewTeamScoped'), detail: t('config.reviewTeamScopedHint') },
      ]} />
      <AdvancedSection title={t('config.reviewLimits')} badge={limitsBadge} section="review-limits" activeSection={props.activeSection}>
        <div className={css.rows}>
          {LIMITS.map(limit => <SettingRow key={limit.key} htmlFor={`${baseId}-${limit.key}`} title={t(`config.review.${limit.key}`)}>
            <span className={css.unitInput}>
              <input id={`${baseId}-${limit.key}`} type="number" step="1" inputMode="numeric" value={limits.draft[limit.key]} disabled={props.disabled}
                aria-invalid={limitValue(limit, limits.draft[limit.key]) === undefined}
                onChange={event => limits.edit({ [limit.key]: event.target.value })}
                onKeyDown={stagedInputKeyDown(limits, { canApply: !props.disabled && invalid === undefined })} />
              <span className={css.unitSuffix} aria-hidden="true">{limit.unit}</span>
            </span>
          </SettingRow>)}
        </div>
        <PanelActions dirty={limits.dirty} saving={limits.saving} applied={limits.applied} failed={limits.failed} disabled={props.disabled} t={t}
          invalid={invalid === undefined ? null : t('config.reviewLimitInvalid', { field: t(`config.review.${invalid.key}`), min: invalid.min / invalid.scale, max: invalid.max / invalid.scale })}
          onDiscard={limits.discard} onApply={() => { void limits.apply() }} />
      </AdvancedSection>
    </div>}
  </>
}
