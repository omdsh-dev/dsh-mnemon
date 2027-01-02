import { useEffect, useRef, useState, type JSX } from 'react'
import { Button, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MnemonSyncGitHubRepository, MnemonSyncGitHubStatus } from '../host/protocol.ts'
import { useBusyAction } from './async-guard.ts'
import { message } from './page-kit.tsx'
import css from './MnemonSettingsCard.module.css'
import { failureText, reasonOf } from './sync-view.ts'
import type { RepositoryEditorProps } from './sync-repository-editor.ts'
import { RepositoryPicker } from './MnemonSyncRepositoryPicker.tsx'

type GitHubBusyKey = 'start' | 'cancel' | 'signout' | 'choose' | 'create'

export function GitHubConnect(props: RepositoryEditorProps & { github: MnemonSyncGitHubStatus }): JSX.Element {
  const { client, github, disabled, cancellable, t, onGitHub, onReadGitHub, onCancel, onConnected } = props
  const [failed, setFailed] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [pollTick, setPollTick] = useState(0)
  const [pollMs, setPollMs] = useState(5_000)
  const lock = useBusyAction<GitHubBusyKey>()
  const { busy, mounted } = lock
  const flow = github.flow
  const signedIn = github.signedIn
  const flowKey = `${flow?.userCode ?? ''}\0${String(signedIn)}`
  const prevFlowRef = useRef(flowKey)

  useEffect(() => {
    if (prevFlowRef.current === flowKey) return
    prevFlowRef.current = flowKey
    setCopied(false)
  }, [flowKey])

  const act = async (
    key: GitHubBusyKey,
    task: (current: () => boolean) => Promise<void>,
    formatError: (reason: unknown) => string = message,
  ): Promise<boolean> => (await lock.run(key, async current => {
    setFailed(null)
    try {
      await task(current)
      return true
    } catch (reason) {
      if (current()) setFailed(formatError(reason))
      return false
    }
  })) === true

  const start = (): Promise<boolean> => act('start', async current => {
    setCopied(false)
    const next = await client.githubStart()
    if (!current()) return
    onGitHub(next)
    setPollMs(next.flow?.intervalMs ?? 5_000)
    setPollTick(0)
  }, reason => t('config.syncGitHubFailed', { error: message(reason) }))

  const cancel = (): Promise<boolean> => act('cancel', async current => {
    const next = await client.githubCancel()
    if (current()) onGitHub(next)
  })

  const signOut = (): Promise<boolean> => act('signout', async current => {
    const next = await client.githubSignOut()
    if (current()) onGitHub(next)
  })

  const signInAgain = async (): Promise<void> => {
    if (await signOut() && mounted.current) await start()
  }

  const copyAndOpen = async (): Promise<void> => {
    if (flow === undefined) return
    const copying = writeClipboard(flow.userCode).catch(() => false)
    const opened = window.open(flow.verificationUri, '_blank')
    if (opened !== null) opened.opener = null
    const didCopy = await copying
    if (!mounted.current) return
    setCopied(didCopy)
    if (opened === null) setFailed(t('config.syncGitHubOpenBlocked', { url: flow.verificationUri }))
  }

  useEffect(() => {
    if (flow === undefined || signedIn) return
    let active = true
    const timer = setTimeout(() => {
      void (async (): Promise<void> => {
        try {
          const answer = await client.githubPoll()
          if (!active || !mounted.current) return
          setFailed(null)
          if (answer.status === 'pending') {
            if (answer.intervalMs !== undefined) setPollMs(answer.intervalMs)
            setPollTick(current => current + 1)
            return
          }
          await onReadGitHub()
          if (!active || !mounted.current) return
          if (answer.status === 'expired') setFailed(t('config.syncGitHubExpired'))
          else if (answer.status === 'denied') setFailed(t('config.syncGitHubDenied'))
          else if (answer.status === 'error') setFailed(t('config.syncGitHubFailed', { error: answer.message ?? '' }))
        } catch (reason) {
          if (active && mounted.current) { setFailed(message(reason)); setPollTick(current => current + 1) }
        }
      })()
    }, Math.max(pollMs, 1_000))
    return () => { active = false; clearTimeout(timer) }
  }, [client, flow?.userCode, mounted, onReadGitHub, pollMs, pollTick, signedIn, t])

  const choose = async (repository: MnemonSyncGitHubRepository): Promise<void> => {
    await act('choose', async current => {
      await client.configureSync({ repoUrl: repository.url, token: null })
      if (current()) await onConnected()
    })
  }

  const create = async (name: string): Promise<void> => {
    await act('create', async current => {
      const created = await client.githubCreateRepository(name, true)
      await client.configureSync({ repoUrl: created.url, token: null })
      if (current()) await onConnected()
    }, reason => failureText(t, reasonOf(reason), message(reason), ''))
  }

  return <>
    {!signedIn && flow === undefined && <>
      <p className={css.editorNote}>{github.writable ? t('config.syncGitHubHint') : t('config.syncGitHubReadOnly')}</p>
      <div className={css.rowActions}>
        <Button variant="primary" size="sm" disabled={disabled || !github.writable || busy !== null} onClick={() => void start()}>
          {busy === 'start' ? t('config.syncGitHubStarting') : t('config.syncGitHubSignIn')}</Button>
        {cancellable && <Button variant="ghost" size="sm" disabled={busy !== null} onClick={onCancel}>{t('common.cancel')}</Button>}
      </div>
    </>}
    {!signedIn && flow !== undefined && <div className={css.syncDevice}>
      <p className={css.editorNote}>{t('config.syncGitHubCode')}</p>
      <div className={css.syncCode}>
        <code>{flow.userCode}</code>
        <Button variant="primary" size="sm" onClick={() => void copyAndOpen()}>{t('config.syncGitHubCopyOpen')}</Button>
        <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void cancel()}>{t('common.cancel')}</Button>
      </div>
      <p className={css.editorNote} role="status">{copied ? t('config.syncGitHubCopied') : t('config.syncGitHubWaiting')}</p>
    </div>}
    {signedIn && <>
      <div className={css.syncAccount}>
        <span>{github.login === undefined ? t('config.syncViaGitHubAnonymous') : t('config.syncGitHubSignedIn', { login: github.login })}</span>
        <Button variant="ghost" size="sm" disabled={disabled || busy !== null} onClick={() => void signOut()}>{t('config.syncGitHubSignOut')}</Button>
      </div>
      <RepositoryPicker client={client} login={github.login} current={props.status.config.repoUrl} disabled={disabled || busy !== null}
        creating={busy === 'create'} t={t} onChoose={choose} onCreate={create} onSignInAgain={() => void signInAgain()} />
      {cancellable && <div className={css.rowActions}><Button variant="ghost" size="sm" disabled={busy !== null} onClick={onCancel}>{t('common.cancel')}</Button></div>}
    </>}
    {failed !== null && <p className={css.error} role="alert">{failed}</p>}
  </>
}
