import { randomUUID } from 'node:crypto'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { MemoryWake } from '../core/contracts/index.ts'
import type { HostSession, HostSessionEvent, HostUserMessage } from './dsh.ts'
import { mentionsMemoryWriter } from './memory-tools.ts'
import { prepareBm25Recall, readBm25RecallState, type Bm25RecallState, type Bm25View } from './bm25-recall.ts'
import { createPluginMessage, isBm25RecallSource, isMnemonMessageSource, MNEMON_PLUGIN_SOURCE } from './plugin-message.ts'
import { readMemorySnapshotState, retainsSnapshotEntries, type MemorySnapshotState, type RuntimeSnapshotRange } from './memory-snapshot-state.ts'

const MAX_SNAPSHOTS = 4
const MAX_SNAPSHOT_BYTES = 64 * 1024
const RUNTIME_SNAPSHOT_PREFIX = 'MNEMON RUNTIME MEMORY SNAPSHOT\n'

const LEGACY_RUNTIME_SNAPSHOT = /^MNEMON RUNTIME MEMORY SNAPSHOT\n[^\n]+(?:\n[^\n]+)*\n\n(?:USER\.md \(user profile\)|Contents of USER\.md \(user profile; entries: \d+; UTF-8 bytes: \d+\/\d+\))\n<runtime-memory-file name="USER.md">\n(?:(?!\n\nMNEMON (?:RUNTIME MEMORY SNAPSHOT|VIEW ))[\s\S])*?\n<\/runtime-memory-file>\n\n(?:MEMORY\.md \(working reference\)|Contents of MEMORY\.md \(working reference; entries: \d+; UTF-8 bytes: \d+\/\d+\))\n<runtime-memory-file name="MEMORY.md">\n(?:(?!\n\nMNEMON (?:RUNTIME MEMORY SNAPSHOT|VIEW ))[\s\S])*?\n<\/runtime-memory-file>(?:$|\n\n)/u

const TRUNCATED_RUNTIME_START = /^MNEMON RUNTIME MEMORY SNAPSHOT\n(?:Revision: [a-f0-9]{64}(?:\nGit branch: [^\r\n]+)?(?:\nMetadata lines are annotations; created\/updated are ages at projection in whole days \(future\/unknown for future\/invalid timestamps\)\. Current instructions win\. For old_text\/oldText, use entry content only\.)?\n\nContents of USER\.md \(user profile; entries: \d+; UTF-8 bytes: \d+\/\d+\)|Entry annotations default to importance=normal and ages=0d \(whole days at projection; future\/unknown for future\/invalid timestamps\)\. Current instructions win\. For old_text\/oldText, use entry content only\.(?:\nGit branch: [^\r\n]+)?\n\nUSER\.md \(user profile\))\n<runtime-memory-file name="USER.md">\n/u
const RUNTIME_WAKE_SEPARATOR = /\n\n(?:MNEMON RUNTIME MEMORY SNAPSHOT\n|MNEMON VIEW TOOLS \(available in this View\): |MNEMON VIEW ROUTES \(quoted routing data; use mnemon_view_route or mnemon_view_action by exact id\): |MNEMON VIEW AVAILABILITY \(quoted diagnostics; unavailable Sources are not evidence\): )/u

function isTruncatedRuntimeSnapshot(text: string): boolean {
  const start = TRUNCATED_RUNTIME_START.exec(text)
  if (start === null) return false
  const body = text.slice(start[0].length)
  const end = body.search(RUNTIME_WAKE_SEPARATOR)
  const first = end < 0 ? body : body.slice(0, end)
  if (!first.endsWith('…')) return false
  const prefix = first.slice(0, -1)
  const closing = '\n</runtime-memory-file>'
  const userEnd = prefix.indexOf(closing)
  if (userEnd < 0) return true
  const legacy = start[0].includes('\nContents of USER.md ')
  const heading: Array<string | RegExp> = legacy
    ? ['\n\nContents of MEMORY.md (working reference; entries: ', /^\d+/u, '; UTF-8 bytes: ', /^\d+/u, '/', /^\d+/u, ')']
    : ['\n\nMEMORY.md (working reference)']
  heading.push('\n<runtime-memory-file name="MEMORY.md">\n')
  let rest = prefix.slice(userEnd + closing.length)
  for (const part of heading) {
    if (rest === '') return true
    if (typeof part === 'string') {
      if (part.startsWith(rest)) return true
      if (!rest.startsWith(part)) return false
      rest = rest.slice(part.length)
    } else {
      const match = part.exec(rest)
      if (match === null) return false
      rest = rest.slice(match[0].length)
    }
  }
  return true
}

function snapshotText(message: { role?: unknown; source?: unknown; content?: unknown }): string | undefined {
  if (message.role !== 'user') return undefined
  const source = message.source as { kind?: unknown; form?: unknown } | undefined
  if (!isMnemonMessageSource(source)) return undefined
  const content = message.content
  if (!Array.isArray(content) || content.length !== 1) return undefined
  const block = content[0] as { type?: unknown; text?: unknown } | undefined
  if (block?.type !== 'text' || typeof block.text !== 'string') return undefined
  if (source?.form === 'memory-snapshot') return block.text
  if (source?.form !== 'recall' || !block.text.startsWith(RUNTIME_SNAPSHOT_PREFIX)) return undefined
  return LEGACY_RUNTIME_SNAPSHOT.test(block.text) || isTruncatedRuntimeSnapshot(block.text) ? block.text : undefined
}

export function runtimeSnapshotRanges(wake: MemoryWake): RuntimeSnapshotRange[] | undefined {
  const ranges: RuntimeSnapshotRange[] = []
  let offset = 0
  for (const section of wake.sections) {
    if (section.mode !== 'eager' || section.text === '') continue
    if (!wake.text.startsWith(section.text, offset)) return undefined
    const end = offset + section.text.length
    if (section.layerId === 'runtime') ranges.push([offset, end])
    offset = end + 2
  }
  return ranges
}

function readRuntimeRanges(value: unknown, text: string): RuntimeSnapshotRange[] | undefined {
  if (!Array.isArray(value)) return undefined
  let next = 0
  const ranges: RuntimeSnapshotRange[] = []
  for (const range of value) {
    if (!Array.isArray(range) || range.length !== 2) return undefined
    const [start, end] = range as [number, number]
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < next || end <= start || end > text.length
      || (start !== 0 && text.slice(start - 2, start) !== '\n\n')
      || (end !== text.length && !text.startsWith('\n\n', end))) return undefined
    ranges.push([start, end])
    next = end + 2
  }
  return ranges
}

function isTransientBm25RecallMessage(message: Message): boolean {
  return message.role === 'user' && isBm25RecallSource(message.source)
}

export function summaryWithoutTransientMemory(messages: readonly Message[], authority: MemorySnapshotState | undefined): readonly Message[] {
  let filtered: Message[] | undefined
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.role !== 'user') {
      filtered?.push(message)
      continue
    }
    if (isTransientBm25RecallMessage(message)) {
      filtered ??= messages.slice(0, index)
      continue
    }
    const text = snapshotText(message)
    if (text === undefined) {
      filtered?.push(message)
      continue
    }
    const source = message.source as { snapshot?: unknown; runtimeRanges?: unknown } | undefined
    if (authority === undefined || readMemorySnapshotState(source?.snapshot)?.boundary !== authority.boundary) {
      filtered ??= messages.slice(0, index)
      continue
    }
    const ranges = readRuntimeRanges(source?.runtimeRanges, text)
    if (ranges === undefined) {
      filtered ??= messages.slice(0, index)
      continue
    }
    if (ranges.length === 0) {
      filtered?.push(message)
      continue
    }
    filtered ??= messages.slice(0, index)
    let kept = ''
    let offset = 0
    for (const [start, end] of ranges) {
      kept += text.slice(offset, start)
      offset = end === text.length ? end : end + 2
    }
    kept += text.slice(offset)
    if (ranges[ranges.length - 1]![1] === text.length && kept.endsWith('\n\n')) kept = kept.slice(0, -2)
    if (kept !== '') filtered.push({ ...message, content: [{ type: 'text', text: kept }] } as Message)
  }
  return filtered ?? messages
}

type ClassifiedEvent =
  | { kind: 'bm25'; state: Bm25RecallState | undefined }
  | { kind: 'instructions'; mentionsWriter: boolean }
  | {
      kind: 'snapshot'
      text: string
      byteLength: number
      state: MemorySnapshotState | undefined
      runtimeRanges: RuntimeSnapshotRange[] | undefined
    }
  | { kind: 'own' }

type SurfaceNodeEntry = ClassifiedEvent & { seq: number; event: HostSessionEvent }

interface SurfaceCache {
  maxSeq: number
  maxEvent: HostSessionEvent
  firstSeq: number
  firstEvent: HostSessionEvent
  prefixCount: number
  entries: Map<number, SurfaceNodeEntry>
}

const EMPTY_SURFACE: readonly SurfaceNodeEntry[] = []
const classifiedEvents = new WeakMap<HostSessionEvent, ClassifiedEvent | null>()
const surfaceCaches = new WeakMap<HostSession, SurfaceCache>()

function classifySurfaceEvent(event: HostSessionEvent | undefined): ClassifiedEvent | null {
  if (event?.type !== 'user/message') return null
  const cached = classifiedEvents.get(event)
  if (cached !== undefined) return cached
  let result: ClassifiedEvent | null = null
  if (isBm25RecallSource(event.data.source)) {
    result = { kind: 'bm25', state: readBm25RecallState(event.data.source) }
  } else {
    const source = event.data.source as { form?: unknown; snapshot?: unknown; runtimeRanges?: unknown } | undefined
    if (isMnemonMessageSource(source)) {
      if (source?.form === 'instructions') {
        const mentionsWriter = Array.isArray(event.data.content)
          && event.data.content.some(block => block.type === 'text' && mentionsMemoryWriter(block.text))
        result = { kind: 'instructions', mentionsWriter }
      } else {
        const text = snapshotText(event.data)
        result = text === undefined
          ? { kind: 'own' }
          : {
              kind: 'snapshot',
              text,
              byteLength: Buffer.byteLength(text, 'utf8'),
              state: source?.form === 'memory-snapshot' ? readMemorySnapshotState(source.snapshot) : undefined,
              runtimeRanges: readRuntimeRanges(source?.runtimeRanges, text),
            }
      }
    }
  }
  classifiedEvents.set(event, result)
  return result
}

function sameEvent(left: HostSessionEvent | undefined, right: HostSessionEvent): boolean {
  if (left === undefined) return false
  if (left === right) return true
  return left.seq !== undefined && left.seq === right.seq && left.type === right.type
}

function sortedContains(nodes: readonly number[], limit: number, target: number): 'yes' | 'no' | 'unsorted' {
  let low = 0
  let high = limit - 1
  while (low <= high) {
    const middle = (low + high) >>> 1
    const value = nodes[middle]!
    if (middle > 0 && value <= nodes[middle - 1]!) return 'unsorted'
    if (middle + 1 < limit && nodes[middle + 1]! <= value) return 'unsorted'
    if (value === target) return 'yes'
    if (value < target) low = middle + 1
    else high = middle - 1
  }
  return 'no'
}

function fullScanMnemonSurface(session: HostSession, nodes: readonly number[]): readonly SurfaceNodeEntry[] {
  const entries = new Map<number, SurfaceNodeEntry>()
  let monotonic = true
  let firstEvent: HostSessionEvent | undefined
  let lastEvent: HostSessionEvent | undefined
  for (let index = 0; index < nodes.length; index += 1) {
    const seq = nodes[index]!
    if (index > 0 && seq <= nodes[index - 1]!) monotonic = false
    const event = session.eventAt(seq)
    if (index === 0) firstEvent = event
    if (index === nodes.length - 1) lastEvent = event
    const classified = classifySurfaceEvent(event)
    if (classified !== null && event !== undefined) entries.set(seq, { ...classified, seq, event })
  }
  if (monotonic && firstEvent !== undefined && lastEvent !== undefined) {
    surfaceCaches.set(session, {
      maxSeq: nodes[nodes.length - 1]!,
      maxEvent: lastEvent,
      firstSeq: nodes[0]!,
      firstEvent,
      prefixCount: nodes.length,
      entries,
    })
  } else {
    surfaceCaches.delete(session)
  }
  return entries.size === 0 ? EMPTY_SURFACE : [...entries.values()]
}

function readMnemonSurface(session: HostSession): readonly SurfaceNodeEntry[] {
  const nodes = session.surface.nodes
  if (nodes.length === 0) {
    surfaceCaches.delete(session)
    return EMPTY_SURFACE
  }
  const cache = surfaceCaches.get(session)
  if (cache === undefined) return fullScanMnemonSurface(session, nodes)
  if (!sameEvent(session.eventAt(cache.maxSeq), cache.maxEvent) || !sameEvent(session.eventAt(cache.firstSeq), cache.firstEvent)) {
    return fullScanMnemonSurface(session, nodes)
  }
  let tailStart = nodes.length
  while (tailStart > 0 && nodes[tailStart - 1]! > cache.maxSeq) {
    if (tailStart < nodes.length && nodes[tailStart - 1]! >= nodes[tailStart]!) return fullScanMnemonSurface(session, nodes)
    tailStart -= 1
  }
  if (tailStart > cache.prefixCount) return fullScanMnemonSurface(session, nodes)
  if (tailStart > 0 && (nodes[0]! < cache.firstSeq || nodes[tailStart - 1]! > cache.maxSeq)) {
    return fullScanMnemonSurface(session, nodes)
  }
  for (const seq of [...cache.entries.keys()]) {
    const status = sortedContains(nodes, tailStart, seq)
    if (status === 'unsorted') return fullScanMnemonSurface(session, nodes)
    if (status === 'no') cache.entries.delete(seq)
  }
  let lastTailEvent: HostSessionEvent | undefined
  for (let index = tailStart; index < nodes.length; index += 1) {
    const seq = nodes[index]!
    const event = session.eventAt(seq)
    if (index === nodes.length - 1) lastTailEvent = event
    const classified = classifySurfaceEvent(event)
    if (classified !== null && event !== undefined) cache.entries.set(seq, { ...classified, seq, event })
  }
  if (nodes.length > tailStart) {
    if (lastTailEvent === undefined) return fullScanMnemonSurface(session, nodes)
    cache.maxSeq = nodes[nodes.length - 1]!
    cache.maxEvent = lastTailEvent
  }
  cache.prefixCount = nodes.length
  return cache.entries.size === 0 ? EMPTY_SURFACE : [...cache.entries.values()]
}

export function hasVisibleMnemonMessage(session: HostSession): boolean {
  return readMnemonSurface(session).length > 0
}

export interface MemorySnapshotOptions {
  readOnlyPtc?: boolean
  deferRetirement?: boolean
  checkpoint?: boolean
  freeze?: boolean
  runtimeRanges?: RuntimeSnapshotRange[]
  recall?: { view: Bm25View; query: string | undefined; checkpoint: boolean }
}

interface SurfaceSnapshot {
  seq: number
  text: string
  byteLength: number
  state: MemorySnapshotState | undefined
  runtimeRanges: RuntimeSnapshotRange[] | undefined
}

export function prepareMemorySnapshot(session: HostSession, text: string | undefined, state?: MemorySnapshotState, options: MemorySnapshotOptions = {}): {
  message: HostUserMessage | undefined
  recall: HostUserMessage | undefined
  retire(turn: number, step: number): void
} {
  const current = text?.trim() === '' ? undefined : text
  const recalls: { seq: number; state: Bm25RecallState }[] = []
  const retiredMessages: number[] = []
  const snapshots: SurfaceSnapshot[] = []
  for (const item of readMnemonSurface(session)) {
    if (item.kind === 'bm25') {
      if (item.state === undefined) retiredMessages.push(item.seq)
      else recalls.push({ seq: item.seq, state: item.state })
    } else if (item.kind === 'instructions') {
      if (options.readOnlyPtc && item.mentionsWriter) retiredMessages.push(item.seq)
    } else if (item.kind === 'snapshot') {
      snapshots.push(item)
    }
  }
  const latest = snapshots.length === 0 ? undefined : snapshots[snapshots.length - 1]
  const freeze = options.freeze === true
  const frozen = freeze && options.checkpoint !== true && current !== undefined
    && state?.branchVisibility !== undefined && snapshots.length > 0
    && snapshots.every(snapshot => snapshot.state?.boundary === state.boundary
      && snapshot.state?.branchVisibility === state.branchVisibility)
  const appendOnly = options.deferRetirement === true && state?.branchVisibility !== undefined
    && (options.runtimeRanges?.length ?? 0) > 0 && snapshots.every(snapshot =>
      snapshot.state?.branchVisibility === state.branchVisibility && (snapshot.runtimeRanges?.length ?? 0) > 0)
  const compatible = state !== undefined && snapshots.every(snapshot => snapshot.state?.boundary === state.boundary
    && (!freeze || snapshot.state.branchVisibility === state.branchVisibility)
    && (appendOnly || retainsSnapshotEntries(snapshot.state.entries, state.entries)))
  const unchanged = current !== undefined && latest?.text === current
  const count = snapshots.length + (unchanged ? 0 : 1)
  let totalSnapshotBytes = 0
  if (!appendOnly && count > 1 && count <= MAX_SNAPSHOTS) {
    for (const snapshot of snapshots) totalSnapshotBytes += snapshot.byteLength
    if (!unchanged && current !== undefined) totalSnapshotBytes += Buffer.byteLength(current, 'utf8')
  }
  const withinBudget = appendOnly || (count <= MAX_SNAPSHOTS && (count <= 1 || totalSnapshotBytes <= MAX_SNAPSHOT_BYTES))
  const retained: readonly SurfaceSnapshot[] = current === undefined ? []
    : frozen ? snapshots
    : options.checkpoint === true ? unchanged && state !== undefined && latest?.state?.boundary === state.boundary
      && (!freeze || latest.state.branchVisibility === state.branchVisibility)
      && retainsSnapshotEntries(latest.state.entries, state.entries) ? [latest] : []
    : compatible && withinBudget ? snapshots
    : state === undefined && unchanged ? [latest!] : []
  const recall = prepareBm25Recall(recalls, options.recall?.view, options.recall?.query, options.recall?.checkpoint === true)
  const stale: number[] = []
  if (retained !== snapshots) {
    const keepSingle = retained.length === 1 ? retained[0] : undefined
    for (const snapshot of snapshots) {
      if (snapshot !== keepSingle) stale.push(snapshot.seq)
    }
  }
  if (retiredMessages.length > 0) stale.push(...retiredMessages)
  if (recall.retire.length > 0) stale.push(...recall.retire)
  const latestRetained = retained === snapshots ? latest !== undefined : retained[0] === latest && latest !== undefined
  const message = current === undefined || frozen || (unchanged && latestRetained)
    ? undefined : createPluginMessage(current, 'memory-snapshot', {
        ...(state === undefined ? {} : { snapshot: state }),
        ...(options.runtimeRanges === undefined ? {} : { runtimeRanges: options.runtimeRanges }),
      })
  return {
    message,
    recall: recall.message,
    retire(turn, step) {
      if (stale.length === 0) return
      const currentNodes = session.surface.nodes
      if (currentNodes.length === 0) return
      let visibleSet: Set<number> | undefined
      const isVisible = (seq: number): boolean => {
        if (visibleSet !== undefined) return visibleSet.has(seq)
        if (stale.length <= 8) {
          const hit = sortedContains(currentNodes, currentNodes.length, seq)
          if (hit !== 'unsorted') return hit === 'yes'
        }
        visibleSet = new Set(currentNodes)
        return visibleSet.has(seq)
      }
      for (const seq of stale) {
        if (!isVisible(seq)) continue
        if (session.append === undefined) throw new Error('DSH Session append is required to retire superseded memory snapshots')
        session.append('developer/message', {
          turn, step,
          message: {
            id: randomUUID(), role: 'developer', content: [],
            source: { kind: MNEMON_PLUGIN_SOURCE, form: 'memory-snapshot-retired' },
          },
        }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
      }
    },
  }
}
