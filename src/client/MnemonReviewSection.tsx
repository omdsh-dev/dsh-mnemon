import { useEffect, useMemo, useState, type JSX } from 'react'
import { Button, Checkbox, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { type ClientConnectionHandle, type MnemonReconcileOperation, type MnemonReviewEntry, type MnemonReviewLedgerView, type MnemonReviewStatus } from '../host/protocol.ts'
import { MnemonClient } from './api.ts'
import { useBusyAction } from './async-guard.ts'
import { Reveal } from './feedback.tsx'
import { handleInputKeyDown } from './ime.ts'
import type { MnemonTranslate } from './locales.ts'
import { MnemonDialog } from './MnemonDialog.tsx'
import css from './MnemonSettingsCard.module.css'
import { message } from './page-kit.tsx'
import { SettingRow } from './settings-controls.tsx'

export interface MnemonReviewSectionProps {
  client?: MnemonClient
  connection?: ClientConnectionHandle
  sessionId?: string
  workspaceId?: string
  disabled: boolean
  onApplied?: () => void
  t: MnemonTranslate
}

export const STATUS_KEY: Record<MnemonReviewStatus, 'review.statusPending' | 'review.statusAccepted' | 'review.statusRejected'> = {
  pending: 'review.statusPending',
  accepted: 'review.statusAccepted',
  rejected: 'review.statusRejected',
}

export const STATUS_TONE: Record<MnemonReviewStatus, 'warning' | 'success' | 'quiet'> = {
  pending: 'warning',
  accepted: 'success',
  rejected: 'quiet',
}

function brief(value: string, max: number): string {
  const text = value.replace(/\s+/gu, ' ').trim()
  return text.length <= max ? text : text.slice(0, max - 1) + '…'
}

function targetName(t: MnemonTranslate, target: 'memory' | 'user'): string {
  return target === 'user' ? t('review.targetUser') : t('review.targetMemory')
}

export function operationText(t: MnemonTranslate, operation: MnemonReconcileOperation): string {
  switch (operation.kind) {
    case 'runtime-add': return t('review.opAdd', { target: targetName(t, operation.target), content: brief(operation.content, 160) })
    case 'runtime-replace': return t('review.opReplace', { target: targetName(t, operation.target), from: brief(operation.oldText, 80), to: brief(operation.content, 160) })
    case 'runtime-remove': return t('review.opRemove', { target: targetName(t, operation.target), text: brief(operation.oldText, 160) })
    case 'document-archive': return t('review.opArchive', { id: operation.documentId })
  }
}

function stamp(value: string): string {
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString()
}

export function MnemonReviewSection(props: MnemonReviewSectionProps): JSX.Element {
  const { t } = props
  const client = useMemo(
    () => props.client ?? (props.connection === undefined ? null : new MnemonClient(props.connection, props.sessionId, props.workspaceId)),
    [props.client, props.connection, props.sessionId, props.workspaceId],
  )
  const [ledger, setLedger] = useState<MnemonReviewLedgerView | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [complaint, setComplaint] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [opinions, setOpinions] = useState<Record<string, string>>({})
  const [guidance, setGuidance] = useState('')
  const [chosen, setChosen] = useState<Record<string, number[]>>({})
  const [historyOpen, setHistoryOpen] = useState(false)
  const lock = useBusyAction<string>()
  const { busy, isCurrent, reset } = lock

  useEffect(() => {
    const gen = reset()
    if (client === null) return
    client.reviewLedger()
      .then(value => { if (isCurrent(gen)) setLedger(value) })
      .catch(reason => { if (isCurrent(gen)) setFailed(message(reason)) })
  }, [client, isCurrent, reset])

  const submit = (id: string, work?: (api: MnemonClient, current: () => boolean) => Promise<unknown>): void => {
    if (client === null) return
    void lock.run(id, async current => {
      setFailed(null); setComplaint(null); setNotice(null)
      try {
        if (work !== undefined) await work(client, current)
        if (!current()) return
        const next = await client.reviewLedger()
        if (current()) setLedger(next)
      } catch (reason) {
        if (current()) setFailed(message(reason))
      }
    })
  }

  const restOf = (entry: MnemonReviewEntry): number[] => {
    const done = entry.appliedOperations
    if (done === undefined || done.length === 0) return entry.operations.map((_operation, index) => index)
    const doneSet = new Set(done)
    const remaining: number[] = []
    for (let index = 0; index < entry.operations.length; index += 1) {
      if (!doneSet.has(index)) remaining.push(index)
    }
    return remaining
  }

  const selectionOf = (entry: MnemonReviewEntry, remaining?: number[]): number[] => chosen[entry.id] ?? remaining ?? restOf(entry)

  const keep = (entry: MnemonReviewEntry, next: number[]): void => {
    setChosen(previous => ({ ...previous, [entry.id]: next.sort((left, right) => left - right) }))
  }

  const toggle = (entry: MnemonReviewEntry, index: number): void => {
    const current = selectionOf(entry)
    const selectedSet = new Set(current)
    keep(entry, selectedSet.has(index) ? current.filter(item => item !== index) : [...current, index])
  }

  const runReconcile = (): void => {
    if (props.disabled) return
    submit('reconcile', async (api, current) => {
      const result = await api.reconcile(guidance)
      if (!current()) return
      const parts = [result.action === 'planned' ? t('review.planned', { operations: result.operations }) : t('review.none')]
      if (result.guided === true) parts.push(t('review.guided'))
      if (result.remoteEntries !== undefined && result.remoteEntries > 0) parts.push(t('review.remoteEntries', { count: result.remoteEntries }))
      setNotice(parts.join(' '))
    })
  }

  const opinionOf = (id: string): string => opinions[id] ?? ''
  const setEntryOpinion = (id: string, value: string): void => setOpinions(prev => {
    if (value !== '') return { ...prev, [id]: value }
    if (!(id in prev)) return prev
    const { [id]: _removed, ...rest } = prev
    return rest
  })

  const leaveOpinion = (id: string): void => {
    const text = opinionOf(id).trim()
    if (text === '') return
    submit(id, (api, current) => api.reviewOpinion(id, text).then(() => {
      if (current()) { setEntryOpinion(id, ''); setNotice(t('review.opinionAdded')) }
    }))
  }

  const apply = (entry: MnemonReviewEntry): void => {
    const selection = selectionOf(entry)
    if (selection.length === 0) { setComplaint(t('review.noSelection')); return }
    submit(entry.id, (api, current) => api.applyReview(entry.id, selection).finally(() => props.onApplied?.()).then(result => {
      if (!current()) return
      setNotice(t('review.applied', { count: result.applied }))
      setChosen(prev => { const { [entry.id]: _removed, ...rest } = prev; return rest })
    }))
  }

  const entries = ledger?.entries ?? []
  const pending = ledger?.pending ?? 0
  const finished = (entry: MnemonReviewEntry): boolean => (entry.appliedOperations ?? []).length >= entry.operations.length
  const history: MnemonReviewEntry[] = []
  const current: MnemonReviewEntry[] = []
  for (const entry of entries) {
    if (entry.status === 'accepted' && (finished(entry) || (entry.appliedAt !== undefined && entry.appliedOperations === undefined))) {
      history.push(entry)
    } else {
      current.push(entry)
    }
  }
  const renderEntry = (entry: MnemonReviewEntry): JSX.Element => {
    const open = openId === entry.id
    const remaining = restOf(entry)
    const selection = selectionOf(entry, remaining)
    const appliedCount = entry.appliedOperations?.length ?? 0
    const appliedSet = open ? new Set(entry.appliedOperations) : undefined
    const selectedSet = open && entry.status === 'accepted' ? new Set(selection) : undefined
    return <div key={entry.id} className={css.reviewEntry} data-status={entry.status}>
      <header>
        <div className={css.reviewTitle}>
          <strong>{entry.title}</strong>
          <Tag tone={STATUS_TONE[entry.status]}>{t(STATUS_KEY[entry.status])}</Tag>
        </div>
        <div className={css.rowActions}>
          <Button variant="ghost" size="sm" onClick={() => { setOpenId(open ? null : entry.id) }}>{open ? t('review.collapse') : t('review.expand')}</Button>
          {entry.status === 'pending' && <>
            <Button variant="outline" size="sm" disabled={busy !== null}
              onClick={() => { submit(entry.id, api => api.decideReview(entry.id, 'accepted')) }}>{t('review.accept')}</Button>
            <Button variant="ghost" size="sm" disabled={busy !== null}
              onClick={() => { submit(entry.id, api => api.decideReview(entry.id, 'rejected')) }}>{t('review.reject')}</Button>
          </>}
          {entry.status === 'accepted' && <Button variant="primary" size="sm" disabled={busy !== null || props.disabled}
            onClick={() => { apply(entry) }}>
            {busy === entry.id
              ? t('review.applying')
              : selection.length > 0 && selection.length < remaining.length ? t('review.applyCount', { count: selection.length }) : t('review.apply')}</Button>}
          {entry.status !== 'pending' && <Button variant="ghost" size="sm" disabled={busy !== null}
            onClick={() => { submit(entry.id, api => api.reopenReview(entry.id)) }}>{t('review.reopen')}</Button>}
        </div>
      </header>
      <small>{t('review.meta', { count: entry.operations.length, machine: entry.machine.label, time: stamp(entry.createdAt) })}</small>
      {entry.foreignMachines.length > 0 && <small>{t('review.foreign', { machines: entry.foreignMachines.join(', ') })}</small>}
      {entry.appliedAt !== undefined && <small className={css.syncSuccess}>{t('review.appliedAt', { time: stamp(entry.appliedAt) })}</small>}
      {appliedCount > 0 && <small>{t('review.appliedCount', { count: appliedCount, total: entry.operations.length })}</small>}
      {entry.failure !== undefined && <p className={css.error} role="alert">{t('review.applyFailed', { error: entry.failure })}</p>}
      {entry.status === 'rejected' && <small>{t('review.rejectedHint')}</small>}
      <Reveal>{open && <div className={css.reviewDetails}>
        <p>{entry.summary}</p>
        {entry.status === 'accepted' && <div className={css.reviewSelection}>
          <small>{t('review.selectHint')}</small>
          <div className={css.rowActions}>
            <span className={css.reviewSelected}>{t('review.selected', { count: selection.length, total: remaining.length })}</span>
            <Button variant="ghost" size="sm" disabled={busy !== null}
              onClick={() => { keep(entry, remaining) }}>{t('review.selectAll')}</Button>
            <Button variant="ghost" size="sm" disabled={busy !== null}
              onClick={() => { keep(entry, []) }}>{t('review.selectNone')}</Button>
          </div>
        </div>}
        <ol className={css.reviewOperations}>
          {entry.operations.map((operation, index) => {
            const isApplied = appliedSet!.has(index)
            return <li key={index} data-applied={isApplied}>
              {isApplied
                ? <span>{operationText(t, operation)}</span>
                : entry.status === 'accepted'
                  ? <Checkbox
                      className={css.reviewOperationCheckbox}
                      checked={selectedSet!.has(index)}
                      disabled={busy !== null}
                      label={operationText(t, operation)}
                      onChange={() => { toggle(entry, index) }}
                    />
                  : <span>{operationText(t, operation)}</span>}
              <small>{operation.reason}</small>
            </li>
          })}
        </ol>
        <div className={css.reviewOpinions}>
          <strong>{t('review.opinions')}</strong>
          {entry.opinions.length === 0
            ? <small>{t('review.noOpinions')}</small>
            : entry.opinions.map(item => <div key={item.id}>
                <strong>{item.author === 'agent' ? t('review.authorAgent') : t('review.authorUser')}</strong>
                <span>{item.text}</span>
              </div>)}
        </div>
        <div className={css.reviewOpinionForm}>
          <input type="text" value={opinionOf(entry.id)} placeholder={t('review.opinionPlaceholder')} aria-label={t('review.opinions')}
            disabled={busy !== null} onChange={event => setEntryOpinion(entry.id, event.target.value)}
            onKeyDown={event => handleInputKeyDown(event, {
              onEscape: () => opinionOf(entry.id) !== '' ? setEntryOpinion(entry.id, '') : false,
              ...(opinionOf(entry.id).trim() !== '' && lock.busyRef.current === null ? { onEnter: () => leaveOpinion(entry.id) } : {}),
            })} />
          <Button variant="outline" size="sm" disabled={busy !== null || opinionOf(entry.id).trim() === ''} onClick={() => leaveOpinion(entry.id)}>{t('review.opinionSend')}</Button>
        </div>
      </div>}</Reveal>
    </div>
  }

  return <div className={css.syncRow} role="group" aria-labelledby="mnemon-review-heading">
    <SettingRow title={t('config.reconcileTitle')} titleId="mnemon-review-heading" hint={t('config.reconcileDescription')}>
      <div className={css.rowActions}>
        <Button variant="outline" size="sm" disabled={props.disabled || client === null || busy !== null}
          onClick={runReconcile}>{busy === 'reconcile' ? t('review.reconciling') : t('review.reconcile')}</Button>
        <Button variant="ghost" size="sm" disabled={client === null || busy !== null}
          onClick={() => submit('load')}>{t('review.refresh')}</Button>
      </div>
    </SettingRow>
    <div className={css.reviewGuidance}>
      <label htmlFor="mnemon-review-guidance">{t('review.guidanceLabel')}</label>
      <input id="mnemon-review-guidance" type="text" value={guidance} placeholder={t('review.guidancePlaceholder')}
        disabled={busy !== null} onChange={event => setGuidance(event.target.value)}
        onKeyDown={event => handleInputKeyDown(event, {
          onEscape: () => guidance !== '' ? setGuidance('') : false,
          ...(!props.disabled && client !== null && lock.busyRef.current === null ? { onEnter: runReconcile } : {}),
        })} />
      <small>{t('review.guidanceHint')}</small>
    </div>
    <div className={css.syncState} aria-live="polite">
      <span>{pending === 0 ? t('review.empty') : t('review.pending', { count: pending })}</span>
    </div>
    <Reveal>{complaint !== null && <p className={css.error} role="alert">{complaint}</p>}</Reveal>
    <Reveal>{failed !== null && <p className={css.error} role="alert">{t('review.failed', { error: failed })}</p>}</Reveal>
    <Reveal>{notice !== null && <p className={css.syncSuccess} role="status">{notice}</p>}</Reveal>
    {history.length > 0 && <div className={css.rowActions}>
      <Button variant="ghost" size="sm" onClick={() => { setHistoryOpen(true) }}>
        {t('review.history', { count: history.length })}</Button>
    </div>}
    {current.length > 0 && <div className={css.reviewList}>{current.map(renderEntry)}</div>}
    {historyOpen && <MnemonDialog title={t('review.historyTitle')} closeLabel={t('common.close')} busy={busy !== null}
      onClose={() => { setHistoryOpen(false) }}>
      <div className={css.syncDialogBody}>
        <small>{t('review.historyHint')}</small>
        {history.length === 0
          ? <small>{t('review.historyEmpty')}</small>
          : <div className={css.reviewList}>{history.map(renderEntry)}</div>}
      </div>
    </MnemonDialog>}
  </div>
}
