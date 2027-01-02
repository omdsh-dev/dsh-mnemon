import { useCallback, useEffect, useRef, useState } from 'react'
import type { StatusView } from '../host/protocol.ts'
import type { MnemonClient } from './api.ts'
import { useMountedRef } from './async-guard.ts'
import { message } from './page-kit.tsx'
import { configEqual } from './view-store.ts'

interface WorkspaceStatusState {
  contextKey: string
  value: StatusView | null
  loading: boolean
  needsFullStatus: boolean
  error: string | null
}

const requiresDeepStatus = (summary: StatusView): boolean =>
  summary.memoryBodies?.some(body => body.statusLoading === true) === true
  || (summary.commandFound === true && summary.version === undefined)

export function useWorkspaceStatus(client: MnemonClient, viewContextKey: string, active = true): {
  status: StatusView | null
  statusLoading: boolean
  statusError: string | null
  loadStatus: (includeFull?: boolean | (() => boolean)) => Promise<void>
  ensureFullStatus: () => void
} {
  const [statusState, setStatusState] = useState<WorkspaceStatusState>(() => ({
    contextKey: viewContextKey, value: null, loading: true, needsFullStatus: false, error: null,
  }))
  const currentStatusState: WorkspaceStatusState = statusState.contextKey === viewContextKey
    ? statusState
    : { contextKey: viewContextKey, value: null, loading: true, needsFullStatus: false, error: null }
  const statusRequest = useRef(0)
  const current = useRef({ client, viewContextKey, active })
  current.current = { client, viewContextKey, active }
  const stateRef = useRef(currentStatusState)
  stateRef.current = currentStatusState
  const mounted = useMountedRef()

  useEffect(() => () => { statusRequest.current += 1 }, [])

  useEffect(() => {
    if (active) return
    statusRequest.current += 1
    setStatusState(previous => previous.contextKey !== viewContextKey || !previous.loading || previous.value === null
      ? previous
      : { ...previous, loading: false, needsFullStatus: previous.needsFullStatus || requiresDeepStatus(previous.value) })
  }, [active, viewContextKey])

  const commitStatus = useCallback((next: StatusView | null, loading: boolean, needsFullStatus: boolean, error: string | null = null): void => {
    setStatusState(previous => {
      const prior = previous.contextKey === viewContextKey ? previous.value : null
      const value = next === null ? null : (prior !== null && configEqual(prior, next) ? prior : next)
      if (
        previous.contextKey === viewContextKey
        && previous.value === value
        && previous.loading === loading
        && previous.needsFullStatus === needsFullStatus
        && previous.error === error
      ) return previous
      return { contextKey: viewContextKey, value, loading, needsFullStatus, error }
    })
  }, [viewContextKey])

  const canRun = useCallback(() =>
    mounted.current && current.current.active && current.current.client === client && current.current.viewContextKey === viewContextKey,
  [client, mounted, viewContextKey])

  const loadStatus = useCallback(async (includeFull: boolean | (() => boolean) = true) => {
    if (!canRun()) return
    const request = ++statusRequest.current
    const isCurrent = (): boolean => request === statusRequest.current && canRun()
    setStatusState(prev => prev.contextKey === viewContextKey && prev.loading && !prev.needsFullStatus && prev.error === null
      ? prev
      : { contextKey: viewContextKey, value: prev.contextKey === viewContextKey ? prev.value : null, loading: true, needsFullStatus: false, error: null })
    try {
      const summary = await client.statusSummary()
      if (!isCurrent()) return
      const needsDeep = requiresDeepStatus(summary)
      if (!needsDeep || !(typeof includeFull === 'function' ? includeFull() : includeFull)) {
        commitStatus(summary, false, needsDeep)
        return
      }
      commitStatus(summary, true, false)
      try {
        const next = await client.status()
        if (isCurrent()) commitStatus(next, false, false)
      } catch (reason) {
        if (isCurrent()) commitStatus(summary, false, false, message(reason))
      }
    } catch (reason) {
      if (isCurrent()) commitStatus(null, false, false, message(reason))
    }
  }, [canRun, client, commitStatus, viewContextKey])

  const ensureFullStatus = useCallback(() => {
    const snapshot = stateRef.current
    if (!canRun() || !snapshot.needsFullStatus || snapshot.loading) return
    const request = ++statusRequest.current
    const isCurrent = (): boolean => request === statusRequest.current && canRun()
    const summary = snapshot.value
    commitStatus(summary, true, false)
    void client.status().then(
      next => { if (isCurrent()) commitStatus(next, false, false) },
      reason => { if (isCurrent()) commitStatus(summary, false, false, message(reason)) },
    )
  }, [canRun, client, commitStatus])

  return {
    status: currentStatusState.value,
    statusLoading: currentStatusState.loading,
    statusError: currentStatusState.error,
    loadStatus,
    ensureFullStatus,
  }
}
