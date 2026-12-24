import type { HostContextShape, HostWorkspace, HostWorkspaceRegistry } from './dsh.ts'

interface RegistryWorkspace {
  readonly id?: unknown
  readonly path?: unknown
  readonly title?: unknown
  readonly sessionIds?: readonly string[]
  readonly defaultEnvironmentId?: unknown
}

interface RawWorkspaceRegistry {
  get?(id: string): RegistryWorkspace | undefined
  list?(): RegistryWorkspace[]
  readonly environments?: {
    mainDirectory?(id: string): string
  }
}

function workspacePath(workspace: RegistryWorkspace, registry: RawWorkspaceRegistry): string | undefined {
  if (typeof workspace.path === 'string' && workspace.path.trim() !== '') return workspace.path
  const environmentId = workspace.defaultEnvironmentId
  if (typeof environmentId !== 'string' || environmentId.trim() === '') return undefined
  try {
    const path = registry.environments?.mainDirectory?.(environmentId)
    return typeof path === 'string' && path.trim() !== '' ? path : undefined
  } catch {
    return undefined
  }
}

function hostWorkspace(workspace: RegistryWorkspace | undefined, registry: RawWorkspaceRegistry): HostWorkspace | undefined {
  if (workspace === undefined) return undefined
  const path = workspacePath(workspace, registry)
  if (path === undefined) return undefined
  return {
    id: typeof workspace.id === 'string' && workspace.id !== '' ? workspace.id : path,
    path,
    title: typeof workspace.title === 'string' ? workspace.title : '',
    ...(workspace.sessionIds === undefined ? {} : { sessionIds: workspace.sessionIds }),
  }
}

/**
 * Adapts DSH's Workspace Registry to the HostWorkspace shape Mnemon consumes.
 *
 * DSH 0.4 removed `Workspace.path`: a workspace starts sessions in its default
 * environment, so the directory now lives in the Environment Store. Older DSH
 * releases still expose `path` directly and keep working unchanged.
 */
export function hostWorkspaceRegistry(source: Pick<HostContextShape, 'get'>): HostWorkspaceRegistry {
  const current = (): RawWorkspaceRegistry | undefined => {
    const registry = source.get('workspaceRegistry')
    return typeof registry === 'object' && registry !== null ? registry as RawWorkspaceRegistry : undefined
  }
  return {
    get: id => {
      const registry = current()
      if (registry === undefined || typeof registry.get !== 'function') return undefined
      return hostWorkspace(registry.get(id), registry)
    },
    list: () => {
      const registry = current()
      if (registry === undefined || typeof registry.list !== 'function') return []
      return registry.list().flatMap(workspace => hostWorkspace(workspace, registry) ?? [])
    },
  }
}
