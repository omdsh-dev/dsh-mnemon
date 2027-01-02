// Derive a small, per-session projection from Mnemon's committed receipts.
// Never persist a query, excerpt, title or full tool output in this projection.
export interface ActivityHit {
  id: string
  space: string
  doc: boolean
  at: number
}

export interface ActivityState {
  cut: number
  view: { hits: ActivityHit[]; changed: number }
}

export interface ActivityEvent {
  seq: number
  type: string
  time?: number
  data?: Record<string, unknown>
}

export const signalKey = 'mnemonStarMapActivity'
export const emptySignal = (_header?: unknown, inheritedEventCount = 0): ActivityState => ({
  cut: inheritedEventCount,
  view: { hits: [], changed: 0 },
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

export function foldActivity(state: ActivityState, event: ActivityEvent): ActivityState {
  if (event.seq < state.cut || event.type !== 'tool/result' && event.type !== 'tool/ptc-dispatch') return state
  const data = event.data
  if (!isRecord(data)) return state
  const message = isRecord(data.message) ? data.message : undefined
  const meta = isRecord(data.meta) ? data.meta : undefined
  if (meta?.schema !== 'dsh-mnemon.activity/v1' || data.error !== undefined || data.isError || message?.isError ||
      typeof event.time !== 'number' || !Number.isFinite(event.time) || event.time <= 0) return state
  if (meta.kind === 'write' && meta.committed === true && typeof meta.sourceTypeId === 'string' &&
      ['memory-spaces','runtime','documents'].includes(meta.sourceTypeId)) {
    return { ...state, view: { ...state.view, changed: event.seq + 1 } }
  }
  const documents = meta.sourceTypeId === 'documents' && meta.operationId === 'search'
  const recall = meta.sourceTypeId === 'memory-spaces' && typeof meta.operationId === 'string' && ['recall','related'].includes(meta.operationId)
  if (!documents && !recall || meta.kind !== 'read' || !Array.isArray(meta.items) || !meta.items.length) return state

  // Activity metadata can omit the space. When possible, disambiguate using the
  // structured result, never by searching the text of an unrelated message.
  let details: Record<string, unknown>[] | undefined
  const blocks = message?.content ?? data.content
  const block = Array.isArray(blocks) ? blocks.find(item => isRecord(item) && item.type === 'text') : undefined
  if (isRecord(block) && typeof block.text === 'string' && block.text.length < 262144) {
    try {
      const result: unknown = JSON.parse(block.text)
      if (isRecord(result)) {
        if (result.notRun || result.budgetExhausted) return state
        if (Array.isArray(result.results)) details = result.results.slice(0, 32).filter(isRecord)
        else if (Array.isArray(result.items)) details = result.items.slice(0, 32).filter(isRecord)
          .filter(row => !(isRecord(row.provenance) && row.provenance.kind === 'suggestion'))
      }
    } catch { /* compacted receipt: only IDs unambiguous in the graph can match */ }
  }
  // Mnemon merges document suggestions with actual hits in presentation meta.
  // Never infer a document hit from presentation alone, even on a PTC read.
  if (documents && !details) return state
  const next = new Map<string, ActivityHit>()
  for (const item of meta.items.slice(0, 8).filter(isRecord)) {
    const id = item.id
    if (typeof id !== 'string' || !id || id.length > 300 || /^item-\d+$/.test(id)) continue
    const found = details?.filter(row => (row.id ?? row.documentId) === id)
    if (found && !found.length) continue
    const exact = (found ?? []).filter(row => typeof row.memoryBodyId === 'string' && row.memoryBodyId.length <= 256)
    const spaces = documents ? ['doc'] : exact.length ? exact.map(row => row.memoryBodyId as string) : ['']
    for (const space of spaces) {
      const hit = { id, space, doc: documents, at: event.time }
      next.set(JSON.stringify([hit.doc, space, id]), hit)
    }
  }
  if (!next.size) return state
  const hits = [...next.values(), ...state.view.hits.filter(row => !next.has(JSON.stringify([row.doc, row.space, row.id])))]
  return { ...state, view: { changed: state.view.changed, hits: hits.slice(0, 128) } }
}
