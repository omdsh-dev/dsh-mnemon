import { useCallback, useEffect, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MnemonSyncGitHubRepository } from '../host/protocol.ts'
import type { MnemonClient } from './api.ts'
import { useMountedRef } from './async-guard.ts'
import { isImeComposing } from './ime.ts'
import type { MnemonTranslate } from './locales.ts'
import { message } from './page-kit.tsx'
import css from './MnemonSettingsCard.module.css'
import { SyncConfirmDialog } from './MnemonSyncDialogs.tsx'
import { reasonOf, repositoryNameValid } from './sync-view.ts'

const SHOWN_REPOSITORIES = 50

interface RepositoryPickerProps {
  client: MnemonClient
  login: string | undefined
  current: string | undefined
  disabled: boolean
  creating: boolean
  t: MnemonTranslate
  onChoose: (repository: MnemonSyncGitHubRepository) => Promise<void>
  onCreate: (name: string) => Promise<void>
  onSignInAgain: () => void
}

export function RepositoryPicker({ client, login, current, disabled, creating, t, onChoose, onCreate, onSignInAgain }: RepositoryPickerProps): JSX.Element {
  const [repositories, setRepositories] = useState<MnemonSyncGitHubRepository[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState<{ text: string; expired: boolean } | null>(null)
  const [query, setQuery] = useState('')
  const [confirming, setConfirming] = useState<MnemonSyncGitHubRepository | null>(null)
  const requestIdRef = useRef(0)
  const mounted = useMountedRef()
  const scopeRef = useRef({ client, login })
  const searchRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLUListElement | null>(null)

  useEffect(() => () => { requestIdRef.current += 1 }, [])

  const load = useCallback(async (): Promise<void> => {
    const requestId = ++requestIdRef.current
    setLoading(true); setFailed(null)
    try {
      const next = (await client.githubRepositories()).repositories
      if (mounted.current && requestIdRef.current === requestId) setRepositories(next)
    } catch (reason) {
      if (!mounted.current || requestIdRef.current !== requestId) return
      const expired = reasonOf(reason) === 'github-unauthorized'
      setFailed({ text: expired ? t('config.syncGitHubExpiredGrant') : t('config.syncRepositoriesFailed', { error: message(reason) }), expired })
    } finally {
      if (mounted.current && requestIdRef.current === requestId) setLoading(false)
    }
  }, [client, login, mounted, t])

  useEffect(() => {
    if (scopeRef.current.client !== client || scopeRef.current.login !== login) {
      scopeRef.current = { client, login }
      setRepositories(null); setFailed(null); setQuery(''); setConfirming(null)
    }
    void load()
  }, [client, login, load])

  useEffect(() => {
    if (confirming === null || repositories === null) return
    if (!repositories.some(repo => repo.fullName === confirming.fullName && !repo.private && repo.push)) setConfirming(null)
  }, [confirming, repositories])

  const trimmed = query.trim()
  const needle = trimmed.toLowerCase()
  const matches = (repositories ?? []).filter(repo => needle === '' || repo.fullName.toLowerCase().includes(needle))
  const ownsName = (repo: MnemonSyncGitHubRepository): boolean =>
    repo.name.toLowerCase() === needle && (login === undefined || repo.owner.toLowerCase() === login.toLowerCase())
  const exact = (repositories ?? []).some(ownsName)
  const creatable = needle !== '' && !exact && repositoryNameValid(trimmed) && !trimmed.includes('/')

  const pick = (repository: MnemonSyncGitHubRepository): void => {
    if (disabled || !repository.push) return
    if (!repository.private) setConfirming(repository)
    else void onChoose(repository)
  }

  const enabledOptions = (): HTMLButtonElement[] => [...(listRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(event)) return
    if (event.key === 'Escape' && query !== '') {
      event.preventDefault(); event.stopPropagation(); setQuery(''); return
    }
    if (event.key === 'ArrowDown') {
      const first = enabledOptions()[0]
      if (first !== undefined) { event.preventDefault(); first.focus() }
      return
    }
    if (event.key !== 'Enter' || disabled || loading || repositories === null) return
    const exactRepo = matches.find(repo => repo.push && (repo.fullName.toLowerCase() === needle || ownsName(repo)))
    const target = exactRepo ?? (matches.length === 1 && !creatable && matches[0]!.push ? matches[0] : undefined)
    if (target !== undefined) { event.preventDefault(); pick(target) }
    else if (matches.length === 0 && creatable && !creating) { event.preventDefault(); void onCreate(trimmed) }
  }

  const onListKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
    if (isImeComposing(event)) return
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); searchRef.current?.focus(); return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const options = enabledOptions()
    const activeIndex = options.indexOf(document.activeElement as HTMLButtonElement)
    if (activeIndex < 0) return
    event.preventDefault()
    if (event.key === 'ArrowUp' && activeIndex === 0) searchRef.current?.focus()
    else options[Math.max(0, Math.min(event.key === 'ArrowDown' ? activeIndex + 1 : activeIndex - 1, options.length - 1))]?.focus()
  }

  return <div className={css.syncPicker}>
    <div className={css.fieldGrid}>
      <label>{t('config.syncRepositoryLabel')}
        <input ref={searchRef} type="search" value={query} aria-label={t('config.syncRepositorySearch')} placeholder={t('config.syncRepositorySearch')} disabled={disabled}
          autoComplete="off" spellCheck={false} autoCapitalize="none" autoCorrect="off" onChange={event => setQuery(event.target.value)} onKeyDown={onSearchKeyDown} />
      </label>
    </div>
    {loading && repositories === null && <p className={css.editorNote} role="status">{t('config.syncRepositoriesLoading')}</p>}
    {failed !== null && <div className={css.syncWarning} role="alert">
      <span>{failed.text}</span>
      {failed.expired
        ? <Button variant="ghost" size="sm" onClick={onSignInAgain}>{t('config.syncGitHubSignInAgain')}</Button>
        : <Button variant="ghost" size="sm" disabled={loading} onClick={() => void load()}>{t('config.syncRepositoriesRetry')}</Button>}
    </div>}
    {repositories !== null && <ul ref={listRef} className={css.syncRepositoryList} aria-label={t('config.syncRepositoryLabel')} onKeyDown={onListKeyDown}>
      {creatable && <li>
        <button type="button" className={css.syncRepositoryOption} disabled={disabled || creating} onClick={() => void onCreate(trimmed)}>
          <span>{creating ? t('config.syncRepositoryCreating') : t('config.syncRepositoryCreate', { name: (login === undefined ? '' : login + '/') + trimmed })}</span>
          <Tag tone="quiet">{t('config.syncRepositoryPrivate')}</Tag>
        </button>
      </li>}
      {matches.slice(0, SHOWN_REPOSITORIES).map(repository => <li key={repository.fullName}>
        <button type="button" className={css.syncRepositoryOption} disabled={disabled || !repository.push} aria-current={repository.url === current ? 'true' : undefined}
          onClick={() => pick(repository)}>
          <span>{repository.fullName}</span>
          {repository.url === current && <Tag tone="outline">{t('config.syncRepositoryCurrent')}</Tag>}
          {!repository.push && <Tag tone="quiet">{t('config.syncRepositoryNoPush')}</Tag>}
          <Tag tone="quiet">{repository.private ? t('config.syncRepositoryPrivate') : t('config.syncRepositoryPublic')}</Tag>
        </button>
      </li>)}
      {matches.length === 0 && !creatable && <li className={css.editorNote}>{needle === '' ? t('config.syncRepositoriesNone') : t('config.syncRepositoriesEmpty')}</li>}
      {matches.length > SHOWN_REPOSITORIES && <li className={css.editorNote}>{t('config.syncRepositoriesMore', { count: matches.length - SHOWN_REPOSITORIES })}</li>}
    </ul>}
    {needle !== '' && !creatable && !exact && !repositoryNameValid(trimmed) && !trimmed.includes('/') && <p className={css.error}>{t('config.syncRepositoryNameInvalid')}</p>}
    {confirming !== null && <SyncConfirmDialog title={t('config.syncPublicTitle')} body={t('config.syncPublicBody', { name: confirming.fullName })}
      confirm={t('config.syncPublicConfirm')} t={t} onClose={() => setConfirming(null)}
      onConfirm={() => { const repository = confirming; setConfirming(null); void onChoose(repository) }} />}
  </div>
}
