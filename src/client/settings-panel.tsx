import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX, type KeyboardEvent } from 'react'
import { Button, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import { useAutoTimer, useMountedRef } from './async-guard.ts'
import { handleInputKeyDown } from './ime.ts'
import type { MnemonTranslate } from './locales.ts'
import css from './MnemonSettingsCard.module.css'
import { message } from './page-kit.tsx'

const APPLIED_RESET_MS = 4_000

export function useScope<S>(scope: { getSnapshot(): S; subscribe(listener: () => void): () => void }): S {
  const subscribe = useMemo(() => scope.subscribe.bind(scope), [scope])
  const getSnapshot = useMemo(() => scope.getSnapshot.bind(scope), [scope])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useStaged<D>(value: D, write: (draft: D) => Promise<void>) {
  const [draft, setDraft] = useState(value)
  const [edited, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [applied, setApplied] = useState(false)
  const valueRef = useRef(value)
  valueRef.current = value
  const serialized = JSON.stringify(value)
  const serializedRef = useRef(serialized)
  serializedRef.current = serialized
  const draftRef = useRef(draft)
  draftRef.current = draft
  const savingRef = useRef(false)
  const editVersionRef = useRef(0)
  const mounted = useMountedRef()
  const appliedTimer = useAutoTimer()
  const dirty = edited && JSON.stringify(draft) !== serialized
  const appliedSerializedRef = useRef(serialized)
  useEffect(() => {
    if (appliedSerializedRef.current === serialized) return
    appliedSerializedRef.current = serialized
    if (!dirty) { draftRef.current = value; setDraft(value); setDirty(false) }
  }, [serialized])
  return {
    draft, dirty, saving, failed, applied,
    edit: (next: Partial<D>): void => {
      editVersionRef.current += 1; appliedTimer.clear()
      const updated = { ...draftRef.current, ...next }
      draftRef.current = updated; setDraft(updated)
      setDirty(JSON.stringify(updated) !== serializedRef.current); setFailed(null); setApplied(false)
    },
    discard: (): void => {
      editVersionRef.current += 1; appliedTimer.clear()
      draftRef.current = valueRef.current; setDraft(valueRef.current)
      setDirty(false); setFailed(null); setApplied(false)
    },
    apply: async (): Promise<void> => {
      if (savingRef.current) return
      savingRef.current = true; appliedTimer.clear()
      const submittedVersion = editVersionRef.current
      const submittedDraft = draftRef.current
      setSaving(true); setFailed(null)
      try {
        await write(submittedDraft)
        if (mounted.current && editVersionRef.current === submittedVersion) {
          draftRef.current = valueRef.current; setDraft(valueRef.current)
          setDirty(false); setApplied(true)
          appliedTimer.set(() => { if (mounted.current) setApplied(false) }, APPLIED_RESET_MS)
        }
      } catch (reason) {
        if (mounted.current && editVersionRef.current === submittedVersion) setFailed(message(reason))
      } finally {
        savingRef.current = false
        if (mounted.current) setSaving(false)
      }
    },
  }
}

export function stagedInputKeyDown(
  staged: { dirty: boolean; saving: boolean; discard: () => void; apply: () => Promise<void> },
  options: { canApply: boolean; multiline?: boolean },
) {
  return (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
    if (!staged.dirty || staged.saving) return
    handleInputKeyDown(event, {
      multiline: options.multiline,
      onEscape: () => { staged.discard() },
      ...(options.canApply ? { onEnter: () => { void staged.apply() } } : {}),
    })
  }
}

export function useLive<T>(saved: T, write: (value: T) => Promise<void>) {
  const [pending, setPending] = useState<{ value: T } | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const request = useRef(0)
  useEffect(() => () => { request.current += 1 }, [])
  return {
    value: pending === null ? saved : pending.value,
    saving: pending !== null,
    failed,
    set: (value: T): void => {
      const current = ++request.current
      setPending({ value }); setFailed(null)
      void write(value).then(
        () => { if (request.current === current) setPending(null) },
        reason => { if (request.current === current) { setPending(null); setFailed(message(reason)) } },
      )
    },
  }
}

export function WriteFailure(props: { error: string | null; t: MnemonTranslate }): JSX.Element | null {
  return props.error === null ? null : <p className={css.panelError} role="alert">{props.t('config.saveFailed', { error: props.error })}</p>
}

export function PanelActions(props: { dirty: boolean; saving: boolean; invalid: string | null; failed: string | null; applied: boolean; disabled: boolean; note?: string; t: MnemonTranslate; onDiscard: () => void; onApply: () => void }): JSX.Element | null {
  const { t } = props
  if (!props.dirty) return props.applied ? <p className={`${css.panelNote} ${css.panelSavedNote}`} role="status" aria-live="polite">{t('config.ready')}</p> : null
  const problem = props.invalid ?? (props.failed === null ? null : t('config.saveFailed', { error: props.failed }))
  return <div className={css.panelActions}>
    <span role={problem === null ? undefined : 'alert'} className={problem === null ? undefined : css.panelError}>{problem ?? props.note ?? t('config.unsaved')}</span>
    <Button variant="ghost" size="sm" disabled={props.saving} onClick={props.onDiscard}>{t('config.discard')}</Button>
    <Button variant="primary" size="sm" disabled={props.saving || props.disabled || props.invalid !== null} aria-busy={props.saving || undefined} onClick={props.onApply}>
      {props.saving ? <TextShimmer active>{t('options.applying')}</TextShimmer> : t('options.apply')}
    </Button>
  </div>
}
