import { css, MnemonTooltip, sidebarCss, useT } from './presentation.ts'
import type { JSX } from 'react'
import { useState } from 'react'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Insight, MemoryProviderId, MemoryReadSource } from '../contracts.ts'
import { type MnemonKey, type MnemonTranslate, appearanceClass, SidebarModal } from 'dsh-mnemon/client'

export {
  mergeProviderDefaults,
  nativeBodyProvider,
  nativeSpaceProvider,
  providerDraftComplete,
  ProviderMemoryFields,
  providerUnavailableKey,
  readyFirst,
  readyProviderId,
  type ProviderDrafts,
} from './provider-widgets.tsx'

const CATEGORY_KEYS: Record<string, MnemonKey> = {
  decision: 'category.decision',
  preference: 'category.preference',
  fact: 'category.fact',
  insight: 'category.insight',
  context: 'category.context',
  general: 'category.general',
}

export function categoryLabel(t: MnemonTranslate, category: string): string { return CATEGORY_KEYS[category] === undefined ? category : t(CATEGORY_KEYS[category]!) }

export function insightKey(insight: Insight): string {
  return `${insight.memoryBodyId ?? 'memory'}:${insight.id}`
}

export function MemoryProviderBadge(props: { providerId: MemoryProviderId; label: string }): JSX.Element {
  return <MnemonTooltip label={props.label} side="top" onlyWhenClipped><span className={css.providerBadge} data-provider={props.providerId}>{props.label}</span></MnemonTooltip>
}

export function ReadSourcePanel(props: {
  title: string
  hint?: string
  compact?: boolean | undefined
  sources: readonly MemoryReadSource[]
  selectedBodyId?: string | undefined
  onSelect?: (memoryBodyId: string | undefined) => void
}): JSX.Element | null {
  const t = useT()
  if (props.sources.length === 0) return null
  if (props.compact === true && props.onSelect === undefined) {
    return <section className={css.readSourcesCompact} aria-label={props.title}>
      <MnemonTooltip label={props.hint} side="top" maxWidth={360}><span className={css.readSourcesCompactTitle}>{props.title}</span></MnemonTooltip>
      <div className={css.readSourcesCompactList}>
        {props.sources.map(source => {
          const modeLabel = t(`readSources.mode.${source.mode}` as MnemonKey)
          const statusLabel = t(`readSources.status.${source.status}` as MnemonKey, { count: source.itemCount })
          const edgeSuffix = source.edgeCount === undefined || source.edgeCount === 0 ? '' : ` · ${t('readSources.edges', { count: source.edgeCount })}`
          const tooltip = [source.providerLabel, modeLabel, `${statusLabel}${edgeSuffix}`, source.hint].filter(Boolean).join(' · ')
          return <MnemonTooltip key={source.memoryBodyId} label={tooltip} side="top" maxWidth={360}><article className={css.readSourcePill} data-provider={source.providerId} data-mode={source.mode} data-status={source.status}>
            <span className={css.readSourceSignal} aria-hidden="true" />
            <strong>{source.memoryBodyName}</strong>
            <MemoryProviderBadge providerId={source.providerId} label={source.providerLabel} />
            <small>{modeLabel}</small>
            <em>{statusLabel}{edgeSuffix}</em>
          </article></MnemonTooltip>
        })}
      </div>
    </section>
  }
  const content = (source: MemoryReadSource) => <>
    <span className={css.readSourceSignal} aria-hidden="true" />
    <span className={css.readSourceIdentity}><strong>{source.memoryBodyName}</strong><span className={css.readSourceMeta}><MemoryProviderBadge providerId={source.providerId} label={source.providerLabel} /><small>{t(`readSources.model.${source.providerId}` as MnemonKey)}</small></span></span>
    <span className={css.readSourceState}><em>{t(`readSources.mode.${source.mode}` as MnemonKey)}</em><small>{source.mode === 'entities' && source.status === 'ready'
      ? t(source.complete === false ? 'entities.sourcePartial' : 'entities.sourceReady', { count: source.itemCount })
      : t(`readSources.status.${source.status}` as MnemonKey, { count: source.itemCount })}{source.edgeCount === undefined || source.edgeCount === 0 ? '' : ` · ${t('readSources.edges', { count: source.edgeCount })}`}</small></span>
  </>
  return <section className={css.readSources} aria-label={props.title}>
    <header><div><strong>{props.title}</strong>{props.hint !== undefined && <p>{props.hint}</p>}</div>{props.onSelect !== undefined && <button type="button" aria-pressed={props.selectedBodyId === undefined} data-selected={props.selectedBodyId === undefined ? '' : undefined} onClick={() => props.onSelect?.(undefined)}>{t('readSources.all')}</button>}</header>
    <div>{props.sources.map(source => props.onSelect === undefined
      ? <MnemonTooltip key={source.memoryBodyId} label={source.hint} side="top" maxWidth={360}><article className={css.readSourceCard} data-provider={source.providerId} data-mode={source.mode} data-status={source.status}>{content(source)}</article></MnemonTooltip>
      : <MnemonTooltip key={source.memoryBodyId} label={source.hint} side="top" maxWidth={360}><button type="button" className={css.readSourceCard} data-provider={source.providerId} data-mode={source.mode} data-status={source.status} aria-pressed={props.selectedBodyId === source.memoryBodyId} data-selected={props.selectedBodyId === source.memoryBodyId || undefined} onClick={() => props.onSelect?.(props.selectedBodyId === source.memoryBodyId ? undefined : source.memoryBodyId)}>{content(source)}</button></MnemonTooltip>,
    )}</div>
  </section>
}

export function InsightCard(props: {
  insight: Insight
  writeEnabled: boolean
  onForget: (insight: Insight) => Promise<void>
  onRelated?: (insight: Insight) => void
  onClone?: (insight: Insight) => void
}): JSX.Element {
  const t = useT()
  const [confirming, setConfirming] = useState(false)
  const [forgetting, setForgetting] = useState(false)
  const { insight } = props
  const neutralActionClass = appearanceClass(css.ghostButton, appearanceClass(sidebarCss.itemActionButton, sidebarCss.itemEditAction))
  const forgetActionClass = appearanceClass(css.dangerButton, appearanceClass(sidebarCss.itemActionButton, sidebarCss.itemDangerAction))
  const providerLabel = insight.memoryProviderLabel ?? insight.memoryProviderId
  const supportsRelated = insight.memoryCapabilities?.related === true
  const supportsForget = insight.memoryCapabilities?.forget === true
  const meta = [
    insight.memoryBodyName,
    providerLabel,
    insight.category !== undefined ? categoryLabel(t, insight.category) : undefined,
    insight.importance !== undefined ? t('common.importance', { value: insight.importance }) : undefined,
    insight.score !== undefined ? t('common.score', { value: insight.score.toFixed(2) }) : undefined,
    insight.depth !== undefined ? t('common.hops', { count: insight.depth }) : undefined,
  ].filter((entry): entry is string => entry !== undefined)

  const forget = async () => {
    setForgetting(true)
    try {
      await props.onForget(insight)
    } finally {
      setForgetting(false)
      setConfirming(false)
    }
  }

  return (
    <>
    <article className={css.insightCard}>
      <div className={css.cardTop}>
        <div className={css.badges}>{meta.map(entry => <span key={entry} className={css.badge}>{entry}</span>)}</div>
      </div>
      <p className={css.content}>{insight.content}</p>
      {(insight.tags?.length ?? 0) > 0 && <div className={css.tags}>{insight.tags!.map(tag => <span key={tag}>#{tag}</span>)}</div>}
      {(insight.entities?.length ?? 0) > 0 && <div className={css.entities}>{insight.entities!.map(entity => <span key={entity}>{entity}</span>)}</div>}
      <div className={css.cardActions}>
        {(
          <>
            {props.onRelated !== undefined && supportsRelated && <button type="button" className={neutralActionClass} onClick={() => props.onRelated?.(insight)}>{t('card.related')}</button>}
            {props.onClone !== undefined && <button type="button" className={neutralActionClass} onClick={() => props.onClone?.(insight)}>{t('card.clone')}</button>}
            <button type="button" className={neutralActionClass} onClick={() => void writeClipboard(insight.id)}>{t('common.copyId')}</button>
            {props.writeEnabled && supportsForget && <button type="button" className={forgetActionClass} onClick={() => setConfirming(true)}>{t('card.forget')}</button>}
          </>
        )}
      </div>
    </article>
    {confirming && <SidebarModal title={t('card.confirmText')} description={`${insight.memoryBodyName ?? insight.memoryBodyId ?? ''}${insight.memoryBodyName === undefined && insight.memoryBodyId === undefined ? '' : ' · '}${insight.id}`} busy={forgetting} onClose={() => setConfirming(false)} footer={<div className={css.modalFooterActions}><button type="button" data-dialog-close data-autofocus className={css.secondaryButton} disabled={forgetting} onClick={() => setConfirming(false)}>{t('common.cancel')}</button><button type="button" className={css.dangerSolidButton} disabled={forgetting} onClick={() => void forget()}>{forgetting ? t('card.processing') : t('card.confirmForget')}</button></div>}><div className={css.bodyDeleteConfirm}><div className={css.bodyDeleteSummary}><p className={css.bodyDeleteContent}>{insight.content}</p><span>{meta.join(' · ')}</span></div></div></SidebarModal>}
    </>
  )
}
