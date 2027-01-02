import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MnemonPackComponent, MnemonPackComponentSummary, MnemonSyncBackupList, MnemonSyncCredentialSource, MnemonSyncDiff, MnemonSyncPreview } from '../host/protocol.ts'
import type { MnemonClient } from './api.ts'
import { useMountedRef } from './async-guard.ts'
import { Reveal } from './feedback.tsx'
import type { MnemonTranslate } from './locales.ts'
import { MnemonDialog } from './MnemonDialog.tsx'
import css from './MnemonSettingsCard.module.css'
import { message } from './page-kit.tsx'
import { failureText, reasonOf, runtimeArchiveNotice, when } from './sync-view.ts'

const HISTORY_PAGE = 20
const SHOWN_CONFLICTS = 5

export function componentCount(t: MnemonTranslate, component: MnemonPackComponent, count: number): string {
  if (component === 'runtime') return t('config.syncCountRuntime', { count })
  if (component === 'documents') return t('config.syncCountDocuments', { count })
  return t('config.syncCountSpaces', { count })
}

function componentName(t: MnemonTranslate, component: MnemonPackComponent): string {
  if (component === 'runtime') return t('config.syncComponentRuntime')
  if (component === 'documents') return t('config.syncComponentDocuments')
  return t('config.syncComponentSpaces')
}

function clip(value: string, max: number): string {
  const text = value.replace(/\s+/gu, ' ').trim()
  return text.length <= max ? text : text.slice(0, max - 1) + '…'
}

const AUTOMATIC_MESSAGE = /^Mnemon sync \d{4}-\d{2}-\d{2}T[\d:.]+Z$/u

function summaryLine(t: MnemonTranslate, summary: readonly MnemonPackComponentSummary[]): string {
  return summary.map(entry => componentCount(t, entry.component, entry.items)).join(' · ')
}

interface SyncDialogProps {
  client: MnemonClient
  repoUrl: string
  credential: MnemonSyncCredentialSource
  t: MnemonTranslate
  onClose: () => void
}

export function SyncHistoryDialog({ client, repoUrl, credential, t, onClose }: SyncDialogProps): JSX.Element {
  const [history, setHistory] = useState<MnemonSyncBackupList | null>(null)
  const [busy, setBusy] = useState(true)
  const [failed, setFailed] = useState<string | null>(null)
  const [capped, setCapped] = useState(false)
  const historyRef = useRef<MnemonSyncBackupList | null>(null)
  historyRef.current = history
  const loadingRef = useRef(false)
  const requestRef = useRef(0)
  const mounted = useMountedRef()

  useEffect(() => () => { loadingRef.current = false; requestRef.current += 1 }, [])

  const load = useCallback(async (limit?: number): Promise<void> => {
    if (limit !== undefined && loadingRef.current) return
    const req = ++requestRef.current
    loadingRef.current = true
    if (limit === undefined) setCapped(false)
    setBusy(true); setFailed(null)
    try {
      const page = await client.syncBackups(limit)
      if (!mounted.current || requestRef.current !== req) return
      const current = historyRef.current
      if (current === null || limit === undefined) {
        historyRef.current = page; setHistory(page)
      } else {
        const held = new Set(current.commits.map(item => item.commit))
        const fresh = page.commits.filter(commit => !held.has(commit.commit))
        if (fresh.length === 0) setCapped(true)
        const merged = { ...page, commits: [...current.commits, ...fresh] }
        historyRef.current = merged; setHistory(merged)
      }
    } catch (reason) {
      if (mounted.current && requestRef.current === req) setFailed(failureText(t, reasonOf(reason), message(reason), repoUrl, credential))
    } finally {
      if (requestRef.current === req) {
        loadingRef.current = false
        if (mounted.current) setBusy(false)
      }
    }
  }, [client, credential, mounted, repoUrl, t])

  useEffect(() => { void load() }, [load])

  return <MnemonDialog title={t('config.syncHistory')} description={t('config.syncHistoryHint')} closeLabel={t('common.close')} wide
    busy={busy} contentReady={history !== null || failed !== null} onClose={onClose}>
    <div className={css.syncDialogBody}>
      {history === null && failed === null && <p className={css.syncDialogNote} role="status">{t('config.syncHistoryLoading')}</p>}
      {failed !== null && <p className={css.error} role="alert">{failed}</p>}
      {history !== null && history.commits.length === 0 && <p className={css.syncDialogNote}>{t('config.syncHistoryEmpty')}</p>}
      {history !== null && history.commits.length > 0 && <ol className={css.syncHistoryList}>
        {history.commits.map(commit => <li key={commit.commit} className={css.syncHistoryEntry}>
          <div className={css.syncHistoryHead}>
            <strong>{when(commit.pushedAt ?? commit.committedAt)}</strong>
            <span>{t('config.syncHistoryFrom', { machine: commit.machine === undefined ? t('config.syncHistoryUnknownMachine') : commit.machine.label.trim() || commit.machine.id })}</span>
            <Tag tone="quiet">{commit.commit.slice(0, 8)}</Tag>
          </div>
          {commit.components.length > 0 && <small>{summaryLine(t, commit.components)}</small>}
          {!AUTOMATIC_MESSAGE.test(commit.message) && commit.message.trim() !== '' && <small className={css.syncHistoryMessage}>{commit.message}</small>}
        </li>)}
      </ol>}
      {capped && history !== null && <p className={css.syncDialogNote}>{t('config.syncHistoryCapped', { count: history.commits.length })}</p>}
      {history?.truncated === true && !capped && <div className={css.rowActions}>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void load(history.commits.length + HISTORY_PAGE)}>
          {busy ? t('config.syncHistoryLoading') : t('config.syncHistoryMore')}</Button>
      </div>}
    </div>
  </MnemonDialog>
}

interface SyncCompareDialogProps extends SyncDialogProps {
  writable: boolean
  onSync: () => Promise<string | null>
  onChanged: () => void
}

export function SyncCompareDialog({ client, repoUrl, credential, writable, t, onClose, onSync, onChanged }: SyncCompareDialogProps): JSX.Element {
  const [preview, setPreview] = useState<MnemonSyncPreview | null>(null)
  const [difference, setDifference] = useState<MnemonSyncDiff | null>(null)
  const [busy, setBusy] = useState<'read' | 'merge' | 'revive' | 'sync' | null>('read')
  const [failed, setFailed] = useState<string | null>(null)
  const [empty, setEmpty] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [showConflicts, setShowConflicts] = useState(false)
  const busyRef = useRef<'read' | 'merge' | 'revive' | 'sync' | null>(null)
  const readReqRef = useRef(0)
  const mounted = useMountedRef()

  useEffect(() => () => { busyRef.current = null; readReqRef.current += 1 }, [])

  const read = useCallback(async (): Promise<void> => {
    const req = ++readReqRef.current
    busyRef.current = 'read'
    setBusy('read'); setFailed(null); setEmpty(false)
    try {
      const nextPreview = await client.previewSync()
      const nextDifference = await client.syncDiff()
      if (!mounted.current || readReqRef.current !== req) return
      setPreview(nextPreview); setDifference(nextDifference)
    } catch (reason) {
      if (!mounted.current || readReqRef.current !== req) return
      setPreview(null); setDifference(null)
      setEmpty(reasonOf(reason) === 'remote-empty')
      setFailed(failureText(t, reasonOf(reason), message(reason), repoUrl, credential))
    } finally {
      if (readReqRef.current === req) {
        if (busyRef.current === 'read') busyRef.current = null
        if (mounted.current) setBusy(null)
      }
    }
  }, [client, credential, mounted, repoUrl, t])

  useEffect(() => { void read() }, [read])

  const merge = async (revive: boolean): Promise<void> => {
    if (busyRef.current !== null) return
    readReqRef.current += 1
    const mode = revive ? 'revive' : 'merge'
    busyRef.current = mode; setBusy(mode); setFailed(null); setNotice(null)
    let failure: string | null = null
    try {
      const result = await client.pullSync(undefined, revive)
      const added = result.runtime?.added ?? 0
      if (mounted.current) {
        setNotice((revive ? t('config.syncCompareRevived', { count: added }) : added > 0 ? t('config.syncMergedCount', { count: added }) : t('config.syncMerged', { commit: result.commit.slice(0, 8) })) + runtimeArchiveNotice(t, result.runtime?.archived))
      }
    } catch (reason) {
      failure = failureText(t, reasonOf(reason), message(reason), repoUrl, credential)
    } finally {
      busyRef.current = null
      if (mounted.current) setBusy(null)
    }
    onChanged()
    if (!mounted.current) return
    await read()
    if (mounted.current && failure !== null) setFailed(failure)
  }

  const sync = async (): Promise<void> => {
    if (busyRef.current !== null) return
    readReqRef.current += 1; busyRef.current = 'sync'
    setBusy('sync'); setFailed(null); setNotice(null)
    const failure = await onSync()
    busyRef.current = null
    if (!mounted.current) return
    setBusy(null)
    if (failure === null) { onClose(); return }
    await read()
    if (mounted.current) setFailed(failure)
  }

  const goToReview = (): void => {
    onClose()
    const heading = document.getElementById('mnemon-review-heading')
    if (heading !== null && typeof heading.scrollIntoView === 'function') {
      const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
      heading.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' })
    }
  }

  const conflicts = difference?.conflicts ?? []
  const conflicted = new Set(conflicts.flatMap(conflict => [conflict.target + '\u0000' + conflict.local.content, conflict.target + '\u0000' + conflict.remote.content]))
  const heldBack = difference?.heldBack ?? 0
  const removals = difference?.remoteTombstones.length ?? 0
  const remoteOnly = difference === null ? 0 : Math.max(difference.remoteOnly.filter(entry => !conflicted.has(entry.target + '\u0000' + entry.content)).length - heldBack, 0)
  const localOnly = difference === null ? 0 : Math.max(difference.localOnly.filter(entry => !conflicted.has(entry.target + '\u0000' + entry.content)).length - removals, 0)
  const differs = (component: MnemonPackComponent): boolean => preview?.components.find(entry => entry.component === component)?.changed === true
  const runtimeDiffers = remoteOnly + localOnly + conflicts.length > 0
  const anything = runtimeDiffers || removals + heldBack > 0 || differs('documents') || differs('memory-spaces')
  const mergeable = remoteOnly + conflicts.length + removals > 0 || differs('documents') || differs('memory-spaces')
  const ready = preview !== null && difference !== null
  const machine = difference?.remote.machine === undefined ? t('config.syncHistoryUnknownMachine') : difference.remote.machine.label.trim() || difference.remote.machine.id

  return <MnemonDialog title={t('config.syncCompareTitle')} closeLabel={t('common.close')} wide busy={busy !== null && busy !== 'read'}
    contentReady={ready || failed !== null} onClose={onClose}
    footer={<>
      <Button variant="outline" size="sm" disabled={busy !== null || !writable || !ready || !mergeable} onClick={() => void merge(false)}>
        {busy === 'merge' ? t('config.syncMerging') : t('config.syncMergeOnly')}</Button>
      <Button variant="primary" size="sm" disabled={busy !== null || !writable || !(ready || empty)} onClick={() => void sync()}>
        {busy === 'sync' ? t('config.syncNowRunning') : t('config.syncNow')}</Button>
    </>}>
    <div className={css.syncDialogBody}>
      {busy === 'read' && !ready && <p className={css.syncDialogNote} role="status">{t('config.syncCompareLoading')}</p>}
      {failed !== null && <p className={css.error} role="alert">{failed}</p>}
      {notice !== null && <p className={css.syncSuccess} role="status">{notice}</p>}
      {ready && <>
        <p className={css.syncDialogNote}>{t('config.syncCompareRemote', { machine, time: when(difference.pushedAt ?? preview.pushedAt) })}</p>
        <ul className={css.syncCompareList}>
          <li>
            <span>{componentName(t, 'runtime')}</span>
            <small data-differs={runtimeDiffers || undefined}>{runtimeDiffers
              ? [t('config.syncCompareRuntime', { remote: remoteOnly, local: localOnly }), ...(conflicts.length > 0 ? [t('config.syncCompareConflicts', { count: conflicts.length })] : [])].join(' · ')
              : t('config.syncCompareSame')}</small>
          </li>
          {(['documents', 'memory-spaces'] as const).map(component => <li key={component}>
            <span>{componentName(t, component)}</span>
            <small data-differs={differs(component) || undefined}>{differs(component) ? t('config.syncCompareDiffers') : t('config.syncCompareSame')}</small>
          </li>)}
        </ul>
        {!anything && <p className={css.syncDialogNote}>{t('config.syncCompareAllSame')}</p>}
        {difference.truncated && <p className={css.syncDialogNote}>{t('config.syncCompareTruncated')}</p>}
        {removals > 0 && <p className={css.syncDialogNote}>{t('config.syncCompareRemovals', { count: removals })}</p>}
        {conflicts.length > 0 && <div className={css.syncCompareNote}>
          <p className={css.syncDialogNote}>{t('config.syncCompareConflictNote', { count: conflicts.length })}</p>
          <div className={css.rowActions}>
            <Button variant="ghost" size="sm" aria-expanded={showConflicts} onClick={() => setShowConflicts(value => !value)}>
              {showConflicts ? t('review.collapse') : t('config.syncCompareShowConflicts')}</Button>
            <Button variant="ghost" size="sm" onClick={goToReview}>{t('config.syncCompareGoReview')}</Button>
          </div>
          <Reveal>{showConflicts && <ul className={css.syncConflictList}>
            {conflicts.slice(0, SHOWN_CONFLICTS).map(conflict => <li key={conflict.target + '\u0000' + conflict.local.content} className={css.syncConflict}>
              <span><small>{t('config.syncDiffHere')}</small>{clip(conflict.local.content, 240)}</span>
              <span><small>{t('config.syncDiffThere')}</small>{clip(conflict.remote.content, 240)}</span>
            </li>)}
          </ul>}</Reveal>
        </div>}
        {heldBack > 0 && <div className={css.syncCompareNote}>
          <p className={css.syncDialogNote}>{t('config.syncCompareHeldBack', { count: heldBack })}</p>
          <div className={css.rowActions}>
            <Button variant="ghost" size="sm" disabled={busy !== null || !writable} onClick={() => void merge(true)}>
              {busy === 'revive' ? t('config.syncCompareReviving') : t('config.syncCompareRevive')}</Button>
          </div>
        </div>}
      </>}
    </div>
  </MnemonDialog>
}

export function SyncConfirmDialog(props: { title: string; body: string; confirm: string; busy?: boolean; error?: string | null; t: MnemonTranslate; onConfirm: () => void; onClose: () => void }): JSX.Element {
  return <MnemonDialog title={props.title} closeLabel={props.t('common.close')} busy={props.busy === true} onClose={props.onClose}
    footer={<>
      <Button variant="outline" size="sm" disabled={props.busy === true} onClick={props.onClose}>{props.t('common.cancel')}</Button>
      <Button variant="primary" size="sm" disabled={props.busy === true} onClick={props.onConfirm}>{props.confirm}</Button>
    </>}>
    <div className={css.syncDialogBody}>
      <p className={css.syncDialogNote}>{props.body}</p>
      {props.error !== undefined && props.error !== null && <p className={css.error} role="alert">{props.error}</p>}
    </div>
  </MnemonDialog>
}
