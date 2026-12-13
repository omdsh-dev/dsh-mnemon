import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { Button, Checkbox, DiffBlock, IconChevronDownOutlineRegular, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { SearchField, SelectField, SidebarModal } from 'dsh-mnemon/client'
import { type CatalogView, type SkillDocument, type SkillInvocation, type SkillMergePreview, type SkillRenamePreview, type SkillRootKind, type SkillSummary, type SkillVersion } from '../contracts.ts'
import { css, errorText, MnemonTooltip, points, stamp, useT } from './presentation.ts'
import { Busy, Confirm, diffLabels, Empty, Field, Fold, FoldLink, MoreMenu, SkillIcon, SkillMarkdown, SkillPath, useLink } from './shared.tsx'
import type { SkillsLocation, SkillsPageContext } from './ui.tsx'

type Stats = CatalogView['stats'][string] | undefined

export function SkillsPage(props: { context: SkillsPageContext; location: SkillsLocation }): JSX.Element {
  const t = useT()
  const { context, location } = props
  const [catalog, setCatalog] = useState<CatalogView | null>(null)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string | undefined>(location.skillKey)
  const [creating, setCreating] = useState(false)
  const [collapsed, setCollapsed] = useState<ReadonlySet<SkillRootKind>>(() => new Set())
  const selectedRoot = catalog?.skills.find(skill => skill.key === selected)?.root
  useEffect(() => {
    if (selectedRoot !== undefined) setCollapsed(current => {
      if (!current.has(selectedRoot)) return current
      const next = new Set(current)
      next.delete(selectedRoot)
      return next
    })
  }, [selectedRoot, selected, location.nonce])
  useEffect(() => {
    let active = true
    void context.client.catalog().then(value => {
      if (!active) return
      setCatalog(value)
      setSelected(current => current !== undefined && value.skills.some(skill => skill.key === current) ? current : value.skills.find(skill => skill.shadowedBy === undefined)?.key)
    }).catch(context.fail)
    return () => { active = false }
  }, [context.client, context.revision])
  useLink(location.nonce, catalog !== null, () => {
    if (location.skillKey !== undefined) setSelected(location.skillKey)
    else if (location.skillName !== undefined) {
      const named = catalog?.skills.find(skill => skill.name === location.skillName && skill.shadowedBy === undefined)
      if (named !== undefined) setSelected(named.key)
    }
  })
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return (catalog?.skills ?? []).filter(skill => needle === '' || skill.name.includes(needle) || skill.description.toLowerCase().includes(needle))
  }, [catalog, query])
  const paneRef = useRef<HTMLDivElement | null>(null)
  const current = catalog?.skills.find(skill => skill.key === selected)
  useLayoutEffect(() => {
    if (paneRef.current !== null) paneRef.current.scrollTop = 0
  }, [current?.key])
  if (catalog === null) return <Busy label={t('common.loading')} />
  const groups = catalog.roots.map(root => ({ root, skills: visible.filter(skill => skill.root === root.kind) }))
  return <div className={`${css.skSplit} ${css.skSkillsSplit}`}>
    <aside className={css.skList}>
      <header className={css.skListBar}>
        <SearchField label={t('skills.search')} placeholder={t('skills.search')} value={query} onChange={event => setQuery(event.target.value)} />
        <Button variant="outline" size="sm" disabled={!context.writable} onClick={() => setCreating(true)}>{t('skills.new')}</Button>
      </header>
      {catalog.skills.length > 0 && visible.length === 0 && <p className={css.skListNote}>{t('skills.noMatch')}</p>}
      {groups.filter(group => group.skills.length > 0).map(group => {
        const expanded = query.trim() !== '' || !collapsed.has(group.root.kind)
        return <section key={group.root.kind} className={css.skListGroup}>
          <h5><MnemonTooltip label={group.root.path} side="bottom" maxWidth={420}><button type="button" className={css.skGroupToggle} aria-expanded={expanded} disabled={query.trim() !== ''}
            onClick={() => setCollapsed(current => {
              const next = new Set(current)
              if (next.has(group.root.kind)) next.delete(group.root.kind)
              else next.add(group.root.kind)
              return next
            })}>
            <IconChevronDownOutlineRegular size={12} className={css.skGroupChevron} aria-hidden="true" />
            <span className={css.skGroupLabel}>{t(`root.${group.root.kind}`)}<small><SkillPath path={group.root.path} /></small></span>
            <span className={css.skGroupCount}>{group.skills.length}</span>
          </button></MnemonTooltip></h5>
          {expanded && <div className={css.skGroupBody}>{group.skills.map(skill => <SkillRow key={skill.key} context={context} skill={skill} stats={catalog.stats[skill.name]} selected={selected === skill.key} onSelect={() => setSelected(skill.key)} />)}</div>}
        </section>
      })}
      {catalog.problems.length > 0 && <details className={css.skProblems}>
        <summary>{t('skills.problems', { count: catalog.problems.length })}</summary>
        <ul>{catalog.problems.map(problem => <li key={problem.path}><MnemonTooltip label={problem.path} side="top" maxWidth={420}><code>{problem.path.split(/[\\/]/u).slice(-2).join('/')}</code></MnemonTooltip><span>{problem.reason}</span></li>)}</ul>
      </details>}
    </aside>
    <div ref={paneRef} className={css.skPane}>
      {catalog.skills.length === 0
        ? <Empty glyph="✦" title={t('skills.empty')} action={<>
            <Button variant="primary" size="sm" disabled={!context.writable} onClick={() => setCreating(true)}>{t('skills.new')}</Button>
            <Button variant="outline" size="sm" onClick={() => context.navigate({ tab: 'market' })}>{t('skills.browseMarket')}</Button>
          </>}>{t('skills.emptyBody')}</Empty>
        : current === undefined
          ? <Empty glyph="✦" title={t('skills.select')}>{t('skills.selectBody')}</Empty>
          : <SkillDetail key={current.key} context={context} skillKey={current.key} skills={catalog.skills} stats={catalog.stats[current.name]} onDeleted={() => setSelected(undefined)} onRenamed={nextKey => { setSelected(nextKey); context.refresh() }} />}
    </div>
    {creating && <CreateDialog context={context} roots={catalog.creation?.roots ?? catalog.roots.map(root => root.kind)} defaultRoot={catalog.creation?.default} onClose={() => setCreating(false)} onCreated={skill => { setCreating(false); setSelected(skill.key); context.refresh() }} />}
  </div>
}

type Invocation = 'both' | 'slash' | 'model' | 'off'

function invocationOf(value: SkillInvocation): Invocation {
  return value.modelInvocable && value.userInvocable ? 'both' : value.userInvocable ? 'slash' : value.modelInvocable ? 'model' : 'off'
}

function switchesOf(value: Invocation): SkillInvocation {
  return { modelInvocable: value === 'both' || value === 'model', userInvocable: value === 'both' || value === 'slash' }
}

function SkillRow(props: { context: SkillsPageContext; skill: SkillSummary; stats: Stats; selected: boolean; onSelect: () => void }): JSX.Element {
  const t = useT()
  const { skill, stats, context } = props
  const [busy, setBusy] = useState(false)
  const invocation = invocationOf(skill.invocation)
  const on = invocation !== 'off'
  const toggle = async (next: boolean) => {
    setBusy(true)
    try { await context.client.setInvocation(skill.key, switchesOf(next ? 'both' : 'off'), skill.hash); context.refresh() } catch (error) { context.fail(error) } finally { setBusy(false) }
  }
  const usable = on && skill.shadowedBy === undefined && skill.invocation.userInvocable
  return <div className={css.skRow} data-selected={props.selected ? '' : undefined} data-shadowed={skill.shadowedBy === undefined ? undefined : ''} data-off={on ? undefined : ''}>
    <button type="button" className={css.skRowMain} onClick={props.onSelect}>
      <SkillIcon name={skill.name} />
      <span className={css.skRowText}>
        <strong>
          <span>{skill.name}</span>
          {skill.shadowedBy === undefined && (stats?.open ?? 0) > 0 && <MnemonTooltip label={t('skills.waitingCount', { count: stats!.open })} side="top"><i className={css.skDot} role="img" aria-label={t('skills.waitingCount', { count: stats!.open })} /></MnemonTooltip>}
          {(skill.linked || skill.readOnly) && <Tag tone="quiet">{t(skill.readOnly ? 'skills.linked' : 'skills.linkedEditable')}</Tag>}
          {skill.shadowedBy !== undefined ? <Tag tone="quiet">{t('skills.shadowed')}</Tag> : on && invocation !== 'both' && <Tag tone="outline">{t(`invocation.${invocation}Short`)}</Tag>}
        </strong>
        <small>{skill.description}</small>
      </span>
    </button>
    <div className={css.skRowActions}>
      {usable && <MnemonTooltip label={t('skills.useHint', { name: skill.name })} side="top"><Button variant="outline" size="sm" className={css.skUse} onClick={() => context.useSkill(skill.name)}>{t('skills.use')}</Button></MnemonTooltip>}
      <Switch checked={on} label={t('skills.toggle', { name: skill.name })} disabled={busy || !context.writable || skill.readOnly === true} onChange={next => void toggle(next)} />
    </div>
  </div>
}

function SkillDetail(props: { context: SkillsPageContext; skillKey: string; skills: readonly SkillSummary[]; stats: Stats; onDeleted: () => void; onRenamed: (nextKey: string) => void }): JSX.Element {
  const t = useT()
  const { context, stats } = props
  const [loadedSkill, setLoadedSkill] = useState<(SkillDocument & { versions: SkillVersion[] }) | null>(null)
  const [editing, setEditing] = useState<{ key: string; name: string; hash: string; original: string; text: string } | null>(null)
  const [improving, setImproving] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [merging, setMerging] = useState(false)
  const [busy, setBusy] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [comparing, setComparing] = useState<{ version: SkillVersion; content: string } | null>(null)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    setEditing(null)
    setImproving(false)
    setRenaming(false)
    setMerging(false)
    setDeleting(false)
    setComparing(null)
  }, [props.skillKey])
  useEffect(() => {
    let active = true
    void context.client.skill(props.skillKey).then(value => { if (active) setLoadedSkill(value) }).catch(context.fail)
    return () => { active = false }
  }, [context.client, props.skillKey, context.revision, reload])
  const skill = loadedSkill?.key === props.skillKey ? loadedSkill : null
  if (skill === null) return <Busy label={t('common.loading')} />
  const currentVersion = (version: SkillVersion) => version.hash === skill.hash && (version.bundlePaths === undefined || version.id === skill.versions[0]?.id)
  const activeEditing = editing?.key === skill.key ? editing : null
  const write = async (operation: () => Promise<unknown>) => {
    setBusy(true)
    try { await operation(); setReload(value => value + 1); context.refresh() } catch (error) { context.fail(error) } finally { setBusy(false) }
  }
  const invocation = invocationOf(skill.invocation)
  const usable = invocation !== 'off' && skill.shadowedBy === undefined && skill.invocation.userInvocable
  const testsMeta = [t('tests.count', { count: stats?.cases ?? 0 }), ...(stats?.lastScore === undefined ? [] : [t('tests.lastScore', { score: points(stats.lastScore) })])].join(' · ')
  const mergeCandidates = props.skills.filter(candidate => candidate.key !== skill.key && candidate.linked !== true && candidate.readOnly !== true)
  const more = [
    ...(context.client.canAssist('skill-draft') ? [{ id: 'improve', label: t('skills.improve'), disabled: !context.writable || skill.readOnly === true }] : []),
    { id: 'rename', label: t('skills.rename'), disabled: !context.writable || skill.readOnly === true || skill.linked === true },
    { id: 'merge', label: t('skills.merge'), disabled: !context.writable || skill.readOnly === true || skill.linked === true || mergeCandidates.length === 0 },
    { id: 'remove', label: t('skills.remove'), danger: true, disabled: !context.writable },
  ]
  return <article className={css.skDetail}>
    <header className={css.skDetailHead}>
      <div>
        <h3>{skill.name}</h3>
        <p>{skill.description}</p>
        <span className={css.skMeta}><span>{t(`root.${skill.root}`)}</span><code><SkillPath path={skill.path} /></code></span>
      </div>
      <div className={css.skDetailActions}>
        {usable && <Button variant="outline" size="sm" onClick={() => context.useSkill(skill.name)}>{t('skills.use')}</Button>}
        <Button variant="outline" size="sm" disabled={!context.writable || busy || skill.readOnly === true} onClick={() => setEditing({ key: skill.key, name: skill.name, hash: skill.hash, original: skill.content, text: skill.content })}>{t('common.edit')}</Button>
        <MoreMenu label={t('common.more')} items={more} onSelect={id => id === 'improve' ? setImproving(true) : id === 'rename' ? setRenaming(true) : id === 'merge' ? setMerging(true) : setDeleting(true)} />
      </div>
    </header>
    {(skill.linked || skill.readOnly) && <p className={css.skWarn}>{t(skill.readOnly ? 'skills.linkedReadOnly' : 'skills.linkedWritable')}</p>}
    {skill.shadowedBy === undefined && (stats?.open ?? 0) > 0 && <button type="button" className={css.skCallout} onClick={() => context.navigate({ tab: 'evolution', filter: 'pending', skillName: skill.name })}>
      <span>{t('skills.waitingCount', { count: stats!.open })}</span><b>{t('common.view')} ›</b>
    </button>}
    {skill.shadowedBy !== undefined && <p className={css.skWarn}>{t('skills.shadowedBy', { key: skill.shadowedBy })}</p>}
    <div className={css.skInvocation}>
      <SelectField inline size="sm" label={t('invocation.label')} value={invocation} disabled={!context.writable || busy || skill.readOnly === true}
        options={(['both', 'slash', 'model', 'off'] as const).map(value => ({ value, label: t(`invocation.${value}`) }))}
        onChange={value => void write(() => context.client.setInvocation(skill.key, switchesOf(value), skill.hash))} />
    </div>
    {skill.whenToUse !== undefined && <p className={css.skWhen}>{skill.whenToUse}</p>}
    <SkillMarkdown body={skill.body} />
    <div className={css.skFolds}>
      <FoldLink title={t('tests.title')} meta={testsMeta} onOpen={() => context.navigate({ tab: 'evals', skillName: skill.name })} />
      <Fold key={`${skill.key}:versions`} title={t('versions.title')} meta={String(skill.versions.length)}>
        {skill.versions.length === 0 ? <p className={css.skMuted}>{t('versions.empty')}</p> : <ul className={css.skVersions}>{skill.versions.map(version => <li key={version.id}>
          <Tag tone={version.reason === 'evolution' ? 'success' : 'outline'}>{t(`versions.reason.${version.reason}`)}</Tag>
          <MnemonTooltip label={version.createdAt} side="top"><time>{stamp(version.createdAt)}</time></MnemonTooltip>
          {currentVersion(version) && <Tag tone="neutral">{t('versions.current')}</Tag>}
          <span />
          {!currentVersion(version) && <>
            {version.hash !== skill.hash && <Button variant="ghost" size="sm" onClick={() => void context.client.version(skill.key, version.id).then(setComparing).catch(context.fail)}>{t('versions.compare')}</Button>}
            <Button variant="ghost" size="sm" title={version.bundlePaths && ['SKILL.md', ...version.bundlePaths].join(' · ')}
              disabled={!context.writable || busy || skill.readOnly === true} onClick={() => void write(() => context.client.restoreVersion(skill.key, version.id, skill.hash))}>{t('versions.restore')}</Button>
          </>}
        </li>)}</ul>}
      </Fold>
      {(skill.resources?.length ?? 0) > 0 && <Fold key={`${skill.key}:files`} title={t('skills.files')} meta={String(skill.resources!.length)}>
        <div className={css.skResources}>{skill.resources!.map(file => <code key={file}><SkillPath path={file} /></code>)}</div>
      </Fold>}
    </div>
    {activeEditing !== null && <SidebarModal wide title={t('editor.title', { name: activeEditing.name })} busy={busy} onClose={() => setEditing(null)} footer={<>
      <Button variant="ghost" onClick={() => setEditing(null)}>{t('common.cancel')}</Button>
      <Button variant="primary" disabled={busy || activeEditing.text === activeEditing.original} onClick={() => void write(async () => { await context.client.saveSkill(activeEditing.key, activeEditing.text, activeEditing.hash); setEditing(null) })}>{busy ? t('common.saving') : t('common.save')}</Button>
    </>}>
      <textarea className={css.skEditor} spellCheck={false} value={activeEditing.text} onChange={event => setEditing(current => current === null ? null : { ...current, text: event.target.value })} aria-label={t('diff.code')} />
    </SidebarModal>}
    {improving && <ImproveDialog context={context} name={skill.name} onClose={() => setImproving(false)} />}
    {renaming && <RenameDialog context={context} skill={skill} onClose={() => setRenaming(false)} onRenamed={nextKey => { setRenaming(false); props.onRenamed(nextKey) }} />}
    {merging && <MergeDialog context={context} target={skill} candidates={mergeCandidates} onClose={() => setMerging(false)} onMerged={() => { setMerging(false); setReload(value => value + 1); context.refresh() }} />}
    {comparing !== null && <SidebarModal wide title={t('versions.compareTitle', { time: stamp(comparing.version.createdAt) })} onClose={() => setComparing(null)}>
      <DiffBlock maxLines={400} labels={diffLabels(t)} diffs={[{ path: `${skill.name}/SKILL.md`, oldText: comparing.content, newText: skill.content }]} />
    </SidebarModal>}
    {deleting && <Confirm danger title={t('skills.removeTitle', { name: skill.name })} body={t('skills.removeBody')} confirmLabel={t('skills.remove')} busy={busy} onClose={() => setDeleting(false)} onConfirm={() => void (async () => {
      setBusy(true)
      try {
        await context.client.deleteSkill(skill.key, skill.hash)
        context.notice(t('skills.removed', { name: skill.name }))
        setDeleting(false)
        props.onDeleted()
        context.refresh()
      } catch (error) { context.fail(error) } finally { setBusy(false) }
    })()} />}
  </article>
}

function skillOverlapScore(target: SkillSummary, candidate: SkillSummary): number {
  const tokens = (value: string) => new Set(value.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/u).filter(part => part.length >= 2))
  const left = tokens(`${target.name} ${target.description}`)
  const right = tokens(`${candidate.name} ${candidate.description}`)
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const token of left) if (right.has(token)) shared += 1
  return (2 * shared) / (left.size + right.size)
}

function RenameDialog(props: { context: SkillsPageContext; skill: SkillDocument; onClose: () => void; onRenamed: (nextKey: string) => void }): JSX.Element {
  const t = useT()
  const [newName, setNewName] = useState(props.skill.name)
  const [preview, setPreview] = useState<SkillRenamePreview | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const valid = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(newName) && newName.length <= 64 && newName !== props.skill.name
  useEffect(() => {
    setError(null)
    if (!valid) {
      setPreview(null)
      setPreviewing(false)
      return
    }
    let active = true
    setPreviewing(true)
    const timer = window.setTimeout(() => {
      void props.context.client.previewRenameSkill({ key: props.skill.key, newName })
        .then(value => {
          if (!active) return
          setPreview(value)
          setPreviewing(false)
        })
        .catch(reason => {
          if (!active) return
          setPreview(null)
          setError(errorText(reason))
          setPreviewing(false)
        })
    }, 150)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [props.context.client, props.skill.key, newName, valid])
  const submit = async () => {
    if (!valid || preview === null || previewing) return
    setBusy(true)
    setError(null)
    try {
      const result = await props.context.client.renameSkill({ key: props.skill.key, newName, expectedHash: props.skill.hash })
      props.context.notice(t('rename.done', { from: props.skill.name, to: result.skill.name }))
      props.onRenamed(result.skill.key)
    } catch (reason) { setError(errorText(reason)) } finally { setBusy(false) }
  }
  return <SidebarModal title={t('rename.title', { name: props.skill.name })} busy={busy} onClose={props.onClose} footer={<>
    <Button variant="ghost" disabled={busy} onClick={props.onClose}>{t('common.cancel')}</Button>
    <Button variant="primary" disabled={!valid || preview === null || previewing || busy || !props.context.writable} onClick={() => void submit()}>{t('rename.submit')}</Button>
  </>}>
    <div className={css.skForm} aria-busy={previewing || undefined}>
      <p>{t('rename.body')}</p>
      <Field label={t('rename.newName')} hint={t('create.nameHint')}>{control => <input {...control} value={newName} disabled={busy} onChange={event => setNewName(event.target.value.trim().toLowerCase())} />}</Field>
      {previewing && <span className={css.skMuted} role="status">{t('common.loading')}</span>}
      {preview !== null && <div className={css.skForm}>
        <strong>{t('rename.preview')}</strong>
        <p>{t('rename.target')}: <code>{preview.toKey}</code></p>
        <code><SkillPath path={preview.toPath} /></code>
        <p>{t('rename.versionDir')}: <code>{preview.versionDirectory.from} → {preview.versionDirectory.to}</code></p>
        <p>{t('rename.affected', preview.affected)}</p>
        {preview.shadowWarning !== undefined && <p className={css.skWarn}>{preview.shadowWarning}</p>}
      </div>}
      {error !== null && <p role="alert" className={css.skFormError}>{error}</p>}
    </div>
  </SidebarModal>
}

function MergeDialog(props: { context: SkillsPageContext; target: SkillDocument; candidates: readonly SkillSummary[]; onClose: () => void; onMerged: () => void }): JSX.Element {
  const t = useT()
  const ranked = useMemo(() => [...props.candidates]
    .map(skill => ({ skill, score: skillOverlapScore(props.target, skill) }))
    .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name)), [props.candidates, props.target])
  const [selected, setSelected] = useState<string[]>([])
  const [preview, setPreview] = useState<SkillMergePreview | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const selectedKey = selected.join('\0')
  useEffect(() => {
    setError(null)
    if (selected.length === 0) {
      setPreview(null)
      setPreviewing(false)
      return
    }
    let active = true
    setPreviewing(true)
    void props.context.client.previewMergeSkills({ targetKey: props.target.key, sourceKeys: selected })
      .then(value => {
        if (!active) return
        setPreview(value)
        setPreviewing(false)
      })
      .catch(reason => {
        if (!active) return
        setPreview(null)
        setError(errorText(reason))
        setPreviewing(false)
      })
    return () => { active = false }
  }, [props.context.client, props.target.key, selectedKey])
  const toggle = (key: string, checked: boolean) => {
    setSelected(current => checked ? [...current, key] : current.filter(item => item !== key))
  }
  const submit = async () => {
    if (preview === null || previewing || selected.length === 0) return
    setBusy(true)
    setError(null)
    const expectedHashes: Record<string, string> = { [props.target.key]: props.target.hash }
    for (const source of preview.sources) expectedHashes[source.key] = source.hash
    try {
      const result = await props.context.client.mergeSkills({ targetKey: props.target.key, sourceKeys: selected, expectedHashes })
      props.context.notice(t('merge.done', { count: result.trashed.length, target: result.skill.name }))
      props.onMerged()
    } catch (reason) { setError(errorText(reason)) } finally { setBusy(false) }
  }
  return <SidebarModal title={t('merge.title', { name: props.target.name })} busy={busy} onClose={props.onClose} footer={<>
    <Button variant="ghost" disabled={busy} onClick={props.onClose}>{t('common.cancel')}</Button>
    <Button variant="primary" disabled={selected.length === 0 || preview === null || previewing || busy || !props.context.writable} onClick={() => void submit()}>{t('merge.submit')}</Button>
  </>}>
    <div className={css.skForm} aria-busy={previewing || undefined}>
      <p>{t('merge.body')}</p>
      <strong>{t('merge.candidates')}</strong>
      <div className={css.skForm}>
        {ranked.map(({ skill, score }) => <div key={skill.key}>
          <Checkbox
            checked={selected.includes(skill.key)}
            disabled={busy}
            label={`${skill.name} (${t(`root.${skill.root}`)})`}
            onChange={checked => toggle(skill.key, checked)}
          />
          {score >= 0.35 && <Tag tone="quiet">{t('merge.similar')}</Tag>}
        </div>)}
      </div>
      {previewing && <span className={css.skMuted} role="status">{t('common.loading')}</span>}
      {preview !== null && <div className={css.skForm}>
        <strong>{t('merge.preview')}</strong>
        <p>{t('merge.affected', {
          versions: preview.affected.versions,
          suggestions: preview.affected.suggestions,
          cases: preview.affected.cases,
          deduplicated: preview.affected.deduplicatedCases,
          runs: preview.affected.runs,
        })}</p>
        {preview.affected.discardedDrafts > 0 && <p role="alert">{t('merge.draftWarning', { count: preview.affected.discardedDrafts })}</p>}
        <p className={css.skMuted}>{t('merge.trashNote')}</p>
      </div>}
      {error !== null && <p role="alert" className={css.skFormError}>{error}</p>}
    </div>
  </SidebarModal>
}

function ImproveDialog(props: { context: SkillsPageContext; name: string; onClose: () => void }): JSX.Element {
  const t = useT()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const start = async () => {
    setBusy(true)
    setError(null)
    try {
      await props.context.client.generateDraft({ skill: props.name, ...(note.trim() === '' ? {} : { guidance: note.trim() }) })
      props.context.notice(t('skills.improveStarted'))
      props.onClose()
      props.context.refresh()
    } catch (reason) { setError(errorText(reason)) } finally { setBusy(false) }
  }
  return <SidebarModal title={t('skills.improveTitle', { name: props.name })} busy={busy} onClose={props.onClose} footer={<>
    {error !== null && <span className={css.skFormError}>{error}</span>}
    <Button variant="ghost" onClick={props.onClose}>{t('common.cancel')}</Button>
    <Button variant="primary" disabled={busy} onClick={() => void start()}>{t('skills.improveStart')}</Button>
  </>}>
    <div className={css.skForm}>
      <Field label={t('skills.improveNote')}>{control => <textarea {...control} rows={3} value={note} placeholder={t('skills.improvePlaceholder')} onChange={event => setNote(event.target.value)} />}</Field>
    </div>
  </SidebarModal>
}

function CreateDialog(props: { context: SkillsPageContext; roots: readonly SkillRootKind[]; defaultRoot?: SkillRootKind | undefined; onClose: () => void; onCreated: (skill: SkillSummary) => void }): JSX.Element {
  const t = useT()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [root, setRoot] = useState<SkillRootKind>(props.defaultRoot ?? (props.roots.includes('user-dsh') ? 'user-dsh' : props.roots[0] ?? 'user-dsh'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const valid = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) && name.length <= 64 && description.trim() !== ''
  const submit = async () => {
    setBusy(true)
    setError(null)
    try { props.onCreated(await props.context.client.createSkill({ name, description: description.trim(), root })) } catch (reason) { setError(errorText(reason)) } finally { setBusy(false) }
  }
  return <SidebarModal title={t('create.title')} busy={busy} onClose={props.onClose} footer={<>
    {error !== null && <span className={css.skFormError}>{error}</span>}
    <Button variant="ghost" onClick={props.onClose}>{t('common.cancel')}</Button>
    <Button variant="primary" disabled={!valid || busy} onClick={() => void submit()}>{t('create.submit')}</Button>
  </>}>
    <div className={css.skForm}>
      <Field label={t('create.name')} hint={t('create.nameHint')}>{control => <input {...control} value={name} placeholder="release-notes" onChange={event => setName(event.target.value.trim().toLowerCase())} />}</Field>
      <Field label={t('create.description')} hint={t('create.descriptionHint')}>{control => <textarea {...control} rows={3} value={description} onChange={event => setDescription(event.target.value)} />}</Field>
      <div className={css.skFormRow}><SelectField label={t('create.root')} value={root} options={props.roots.map(kind => ({ value: kind, label: t(`root.${kind}`) }))} onChange={setRoot} /></div>
    </div>
  </SidebarModal>
}
