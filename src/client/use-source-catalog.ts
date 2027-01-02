import { useEffect, useMemo, useRef, useState } from 'react'
import type { JsonValue, MemorySourceManagementCatalog, MemorySourceManagementInstance, MemorySourceManagementResult } from '../host/protocol.ts'
import type { MnemonClient } from './api.ts'
import type { MnemonSourceManagementClient } from './dsh-context.ts'
import { message } from './page-kit.tsx'
import type { MemorySourcePageEntry } from './source-pages.tsx'
import { configEqual } from './view-store.ts'

const TASK_ASSISTANCE_OPERATIONS: ReadonlySet<string> = new Set([
  'agent-search',
  'supervise',
  'body-create',
  'body-metadata-maintain',
])
interface SourceSignature {
  sourceTypeId: string
  packageName: string
  revision: string
  availability: string
  role: string
  capabilitiesKey: string
  assistanceKey: string | undefined
  label: string
  description: string
  extraJson: string | undefined
}

function captureSourceSignature(source: MemorySourceManagementInstance): SourceSignature {
  const { management } = source
  const hasExtra = (management.fields !== undefined && management.fields.length > 0)
    || (management.diagnostics !== undefined && management.diagnostics.length > 0)
  return {
    sourceTypeId: source.sourceTypeId,
    packageName: source.packageName,
    revision: source.revision,
    availability: source.availability,
    role: source.role,
    capabilitiesKey: source.capabilities.join('\u0000'),
    assistanceKey: source.assistance === undefined ? undefined : source.assistance.join('\u0000'),
    label: management.label,
    description: management.description,
    extraJson: hasExtra ? JSON.stringify([management.fields ?? null, management.diagnostics ?? null]) : undefined,
  }
}

function sameSourceSignature(left: SourceSignature, right: SourceSignature): boolean {
  return left.revision === right.revision
    && left.availability === right.availability
    && left.sourceTypeId === right.sourceTypeId
    && left.packageName === right.packageName
    && left.role === right.role
    && left.capabilitiesKey === right.capabilitiesKey
    && left.assistanceKey === right.assistanceKey
    && left.label === right.label
    && left.description === right.description
    && left.extraJson === right.extraJson
}

function sameSourceCatalog(left: MemorySourceManagementCatalog, right: MemorySourceManagementCatalog): boolean {
  if (left === right) return true
  if (left.generationId !== right.generationId || left.sources.length !== right.sources.length) return false
  if (!configEqual(left.diagnostics, right.diagnostics)) return false
  for (let index = 0; index < left.sources.length; index += 1) {
    const leftSource = left.sources[index]!
    const rightSource = right.sources[index]!
    if (leftSource.sourceInstanceKey !== rightSource.sourceInstanceKey) return false
    if (!sameSourceSignature(captureSourceSignature(leftSource), captureSourceSignature(rightSource))) return false
    if (!configEqual(leftSource.hints, rightSource.hints)) return false
  }
  return true
}

const EMPTY_SOURCE_INSTANCES: MemorySourceManagementInstance[] = []

interface CoalescedReadEntry {
  promise: Promise<MemorySourceManagementResult>
  waiters: number
}

function bindSourceManagementClient(client: MnemonClient, instance: MemorySourceManagementInstance, taskClient: MnemonClient, assertCurrent: () => void, readEpoch: () => number, changed: () => void): MnemonSourceManagementClient {
  const pending = new Map<string, CoalescedReadEntry>()
  const independent = async (run: () => Promise<MemorySourceManagementResult>): Promise<MemorySourceManagementResult> => {
    assertCurrent()
    pending.clear()
    try { return await run() } finally { pending.clear() }
  }
  const write = async (run: () => Promise<MemorySourceManagementResult>): Promise<MemorySourceManagementResult> => {
    const result = await independent(run)
    changed()
    return result
  }
  return {
    sourceInstanceKey: instance.sourceInstanceKey,
    revision: instance.revision,
    ...(instance.assistance === undefined || instance.assistance.length === 0 ? {} : { assistance: {
      operations: instance.assistance,
      execute: async (operation: string, input: JsonValue, options: { expectedRevision: string; confirmed: boolean }) => {
        assertCurrent()
        const task = TASK_ASSISTANCE_OPERATIONS.has(operation)
        return write(() => (task ? taskClient : client).assistSource(instance.sourceInstanceKey, operation, input, options.expectedRevision, options.confirmed))
      },
    } }),
    read: async (operation, input = null, options) => {
      assertCurrent()
      if (options?.coalesce !== true) return independent(() => client.readSourceManagement(instance.sourceInstanceKey, operation, input))
      const key = JSON.stringify([readEpoch(), operation, input])
      let entry = pending.get(key)
      if (entry === undefined) {
        const created: CoalescedReadEntry = {
          promise: client.readSourceManagement(instance.sourceInstanceKey, operation, input).finally(() => {
            if (pending.get(key) === created) pending.delete(key)
          }),
          waiters: 0,
        }
        entry = created
        pending.set(key, entry)
      }
      entry.waiters += 1
      const result = await entry.promise
      return entry.waiters > 1 ? structuredClone(result) : result
    },
    mutate: (operation, input, options) => write(() => client.mutateSourceManagement(
      instance.sourceInstanceKey,
      operation,
      input,
      options.expectedRevision ?? instance.revision,
      options.confirmed,
    )),
    models: async () => { assertCurrent(); return taskClient.taskAgentModels(true) },
  }
}

export function useSourceCatalog(
  client: MnemonClient,
  taskClient: MnemonClient,
  revision: number,
  viewContextKey: string,
  sourcePageEntries: readonly MemorySourcePageEntry[],
  active = true,
  onSourceChanged?: (sourceTypeId: string) => void,
  scopeContextKey: string = viewContextKey,
): {
  sourceCatalogState: { contextKey: string; value: MemorySourceManagementCatalog | null; error: string | null }
  sourceCatalog: MemorySourceManagementCatalog | null
  sourceInstances: MemorySourceManagementInstance[]
  sourceManagementClients: Map<string, MnemonSourceManagementClient>
  visibleSourcePages: MemorySourcePageEntry[]
  managedSourceTypes: [string, MemorySourceManagementInstance[]][]
} {
  const [sourceCatalogState, setSourceCatalogState] = useState<{ contextKey: string; value: MemorySourceManagementCatalog | null; error: string | null }>(() => ({ contextKey: scopeContextKey, value: null, error: null }))

  const current = useRef<{ client: MnemonClient; viewContextKey: string; active: boolean; revision: number; epoch: number } | undefined>(undefined)
  const previousRead = current.current
  const changed = previousRead?.client !== client || previousRead.viewContextKey !== viewContextKey || previousRead.active !== active || previousRead.revision !== revision
  current.current = { client, viewContextKey, active, revision, epoch: (previousRead?.epoch ?? 0) + Number(changed) }
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  useEffect(() => {
    if (!active) return
    let pending = true
    void client.sourceManagementCatalog().then(value => {
      if (!pending) return
      setSourceCatalogState(previous => (
        previous.contextKey === scopeContextKey && previous.error === null && previous.value !== null && sameSourceCatalog(previous.value, value)
          ? previous
          : { contextKey: scopeContextKey, value, error: null }
      ))
    }).catch(reason => {
      if (pending) setSourceCatalogState({ contextKey: scopeContextKey, value: null, error: message(reason) })
    })
    return () => { pending = false }
  }, [active, client, revision, scopeContextKey, viewContextKey])

  const sourceCatalog = sourceCatalogState.contextKey === scopeContextKey ? sourceCatalogState.value : null
  const sourceInstances = sourceCatalog?.sources ?? EMPTY_SOURCE_INSTANCES
  const bindings = useRef<{
    client: MnemonClient
    taskClient: MnemonClient
    context: string
    generation?: string
    values: Map<string, { signature: SourceSignature; management: MnemonSourceManagementClient }>
    clients: Map<string, MnemonSourceManagementClient>
  } | undefined>(undefined)
  const sourceManagementClients = useMemo(() => {
    const previous = bindings.current
    const reusable = previous?.client === client && previous.taskClient === taskClient && previous.context === viewContextKey && previous.generation === sourceCatalog?.generationId
    const values = new Map<string, { signature: SourceSignature; management: MnemonSourceManagementClient }>()
    let allReused = reusable && previous.values.size === sourceInstances.length
    for (const source of sourceInstances) {
      const signature = captureSourceSignature(source)
      const prior = reusable ? previous.values.get(source.sourceInstanceKey) : undefined
      if (prior !== undefined && sameSourceSignature(prior.signature, signature)) {
        values.set(source.sourceInstanceKey, prior)
      } else {
        allReused = false
        values.set(source.sourceInstanceKey, {
          signature,
          management: bindSourceManagementClient(
            client,
            source,
            taskClient,
            () => {
              if (!mounted.current || current.current?.client !== client || current.current.viewContextKey !== viewContextKey) {
                throw new Error('Source page is unmounted or its view context changed')
              }
            },
            () => current.current!.epoch,
            () => onSourceChanged?.(source.sourceTypeId),
          ),
        })
      }
    }
    const clients = allReused
      ? previous!.clients
      : new Map([...values].map(([key, value]) => [key, value.management]))
    bindings.current = {
      client,
      taskClient,
      context: viewContextKey,
      ...(sourceCatalog === null ? {} : { generation: sourceCatalog.generationId }),
      values,
      clients,
    }
    return clients
  }, [client, onSourceChanged, sourceCatalog, sourceInstances, taskClient, viewContextKey])
  const pageSourceTypes = useMemo(() => new Set(sourcePageEntries.map(entry => entry.sourceTypeId)), [sourcePageEntries])
  const visibleSourcePages = useMemo(() => {
    if (sourceInstances.length === 0 || sourcePageEntries.length === 0) return []
    const visibleTypes = new Set(sourceInstances.map(source => source.sourceTypeId))
    return sourcePageEntries.filter(entry => visibleTypes.has(entry.sourceTypeId))
  }, [sourceInstances, sourcePageEntries])
  const managedSourceTypes = useMemo(() => {
    const byType = new Map<string, MemorySourceManagementInstance[]>()
    for (const source of sourceInstances) {
      if (pageSourceTypes.has(source.sourceTypeId) && (source.management.fields?.length ?? 0) === 0) continue
      const currentList = byType.get(source.sourceTypeId)
      if (currentList === undefined) byType.set(source.sourceTypeId, [source])
      else currentList.push(source)
    }
    return [...byType.entries()].sort(([left], [right]) => left.localeCompare(right))
  }, [pageSourceTypes, sourceInstances])
  return { sourceCatalogState, sourceCatalog, sourceInstances, sourceManagementClients, visibleSourcePages, managedSourceTypes }
}
