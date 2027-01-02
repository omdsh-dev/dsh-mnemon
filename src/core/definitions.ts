import type { MemoryJsonValue, MemoryPackageProvenance, MemoryPluginDescriptor, MemoryPluginLocalizedText, MemorySourceActionManifest, MemorySourceDefinition, MemorySourceManifest, MemorySourceRouteManifest, MemoryStrategyDefinition, MemoryStrategyExtensionDefinition, MemoryStrategyWorkflow } from './contracts/index.ts'
import { ANY_MEMORY_SOURCE_ROLE, ANY_MEMORY_STRATEGY, COMPOSABLE_MEMORY_API_VERSION, MEMORY_CAPABILITIES, MEMORY_PLUGIN_API_VERSION, MEMORY_VIEW_EXTENSION_SLOTS } from './contracts/index.ts'

const ID = /^[a-z][a-z0-9-]{0,127}$/u
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
const CAPABILITIES = new Set<string>(MEMORY_CAPABILITIES)
const PLUGIN_CAPABILITY = /^[a-z][a-z0-9.-]{0,127}$/u
const MAX_JSON_DEPTH = 48

const VALIDATED_FROZEN_SPAN = new WeakMap<object, number>()
const CANONICAL_CACHE = new WeakMap<object, string>()
const DEFINED_PLUGINS = new WeakSet<MemoryPluginDescriptor>()
const DEFINED_SOURCES = new WeakSet<MemorySourceDefinition>()
const DEFINED_STRATEGIES = new WeakSet<MemoryStrategyDefinition>()
const DEFINED_EXTENSIONS = new WeakSet<MemoryStrategyExtensionDefinition>()

interface KeyOrderEntry {
  readonly index: number
  readonly prefix: string
}

const KEY_ORDER_CACHE = new Map<string, readonly KeyOrderEntry[]>()

function orderedObjectKeys(keys: readonly string[]): readonly KeyOrderEntry[] {
  let cacheable = keys.length <= 16
  if (cacheable) {
    for (let i = 0; i < keys.length; i++) {
      if (keys[i]!.includes('\u0000')) {
        cacheable = false
        break
      }
    }
  }
  const signature = cacheable ? keys.join('\u0000') : ''
  if (cacheable) {
    const cached = KEY_ORDER_CACHE.get(signature)
    if (cached !== undefined) return cached
  }
  const entries = keys.map((key, index) => ({ key, index, prefix: `${JSON.stringify(key)}:` }))
  entries.sort((left, right) => left.key.localeCompare(right.key))
  const resolved: readonly KeyOrderEntry[] = entries.map(({ index, prefix }) => ({ index, prefix }))
  if (cacheable) {
    if (KEY_ORDER_CACHE.size >= 512) KEY_ORDER_CACHE.clear()
    KEY_ORDER_CACHE.set(signature, resolved)
  }
  return resolved
}

export function markValidatedFrozenJson<T extends object>(value: T, span: number): T {
  Object.freeze(value)
  VALIDATED_FROZEN_SPAN.set(value, span)
  return value
}

export function validatedFrozenSpan(value: unknown): number | undefined {
  return typeof value === 'object' && value !== null ? VALIDATED_FROZEN_SPAN.get(value) : undefined
}

export function requiredText(value: unknown, label: string, maximum = 500): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  const normalized = value.trim()
  if (normalized === '') throw new Error(`${label} is required`)
  if (normalized.length > maximum) throw new Error(`${label} is too long (max ${maximum} characters)`)
  return normalized
}

export function id(value: unknown, label: string): string {
  const normalized = requiredText(value, label, 128)
  if (!ID.test(normalized)) throw new Error(`${label} must match [a-z][a-z0-9-]{0,127}`)
  return normalized
}

function sourceRoles(value: readonly string[]): string[] {
  if (value.includes(ANY_MEMORY_SOURCE_ROLE)) {
    if (value.length !== 1) throw new Error('memory Strategy supported Source roles must list the any-role wildcard alone')
    return [ANY_MEMORY_SOURCE_ROLE]
  }
  return uniqueIds(value, 'memory Strategy supported Source role')
}

function anyStrategyTarget(slot: unknown): typeof ANY_MEMORY_STRATEGY {
  if (!(MEMORY_VIEW_EXTENSION_SLOTS as readonly unknown[]).includes(slot)) throw new Error(`memory Strategy extension for any Strategy must use a standard slot: ${String(slot)}`)
  return ANY_MEMORY_STRATEGY
}

export function positiveInteger(value: unknown, label: string, maximum = 1_000_000): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new Error(`${label} must be an integer within 1..${maximum}`)
  }
  return value as number
}

export function canonicalMemoryJson(value: unknown, label = 'memory value', ancestors?: Set<object>, depth = 0): string {
  if (depth > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`)
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${label} contains a non-finite number`)
    return Object.is(value, -0) ? '0' : String(value)
  }
  if (typeof value !== 'object') throw new Error(`${label} contains a non-JSON value`)

  const frozenSpan = VALIDATED_FROZEN_SPAN.get(value)
  if (frozenSpan !== undefined) {
    if (depth + frozenSpan > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`)
    const cached = CANONICAL_CACHE.get(value)
    if (cached !== undefined) return cached
    const computed = serializeObjectOrArray(value, label, undefined, depth)
    CANONICAL_CACHE.set(value, computed)
    return computed
  }

  const activeAncestors = ancestors ?? new Set<object>()
  if (activeAncestors.has(value)) throw new Error(`${label} contains a cycle`)
  activeAncestors.add(value)
  try {
    return serializeObjectOrArray(value, label, activeAncestors, depth)
  } finally {
    activeAncestors.delete(value)
  }
}

function serializeObjectOrArray(value: object, label: string, ancestors: Set<object> | undefined, depth: number): string {
  if (Array.isArray(value)) {
    const length = value.length
    if (length === 0) return '[]'
    let out = '['
    for (let i = 0; i < length; i++) {
      if (i > 0) out += ','
      out += canonicalMemoryJson(value[i], label, ancestors, depth + 1)
    }
    return `${out}]`
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new Error(`${label} contains a non-JSON object`)
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  const count = keys.length
  if (count === 0) return '{}'
  if (count === 1) {
    const key = keys[0]!
    const item = record[key]
    return `{${JSON.stringify(key)}:${canonicalMemoryJson(item, label, ancestors, depth + 1)}}`
  }
  const rawValues = new Array<unknown>(count)
  for (let i = 0; i < count; i++) rawValues[i] = record[keys[i]!]
  const order = orderedObjectKeys(keys)
  let out = '{'
  for (let i = 0; i < count; i++) {
    if (i > 0) out += ','
    const entry = order[i]!
    out += entry.prefix + canonicalMemoryJson(rawValues[entry.index], label, ancestors, depth + 1)
  }
  return `${out}}`
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function asPlainObject(value: unknown, label = 'value'): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error(`${label} must be an object`)
  return value
}

export function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  return Object.freeze(value)
}

interface ClonedNode {
  readonly value: unknown
  readonly span: number
}

function trivialChildSpan(value: unknown, childDepth: number): number | undefined {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return childDepth <= MAX_JSON_DEPTH ? 0 : undefined
  if (typeof value === 'number') return Number.isFinite(value) && childDepth <= MAX_JSON_DEPTH ? 0 : undefined
  if (typeof value === 'object') {
    const span = VALIDATED_FROZEN_SPAN.get(value)
    if (span !== undefined && childDepth + span <= MAX_JSON_DEPTH) return span
  }
  return undefined
}

function cloneJsonNode(
  node: unknown,
  label: string,
  ancestors: Set<object>,
  clones: Map<object, ClonedNode>,
  depth: number,
): ClonedNode {
  if (depth > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`)
  if (node === null || typeof node === 'boolean' || typeof node === 'string') return { value: node, span: 0 }
  if (typeof node === 'number') {
    if (!Number.isFinite(node)) throw new Error(`${label} contains a non-finite number`)
    return { value: node, span: 0 }
  }
  if (typeof node !== 'object') throw new Error(`${label} contains a non-JSON value`)

  const frozenSpan = VALIDATED_FROZEN_SPAN.get(node)
  if (frozenSpan !== undefined) {
    if (depth + frozenSpan > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`)
    return { value: node, span: frozenSpan }
  }

  if (ancestors.has(node)) throw new Error(`${label} contains a cycle`)
  const existing = clones.get(node)
  if (existing !== undefined) {
    if (depth + existing.span > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`)
    return existing
  }

  ancestors.add(node)
  try {
    if (Array.isArray(node)) {
      const length = node.length
      const nextDepth = depth + 1
      if (length > 0 && nextDepth > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`)
      const copy = new Array<unknown>(length)
      let maxChildSpan = -1
      for (let index = 0; index < length; index++) {
        if (index in node) {
          const element = node[index]
          const trivial = trivialChildSpan(element, nextDepth)
          if (trivial !== undefined) {
            copy[index] = element
            if (trivial > maxChildSpan) maxChildSpan = trivial
          } else {
            const child = cloneJsonNode(element, label, ancestors, clones, nextDepth)
            copy[index] = child.value
            if (child.span > maxChildSpan) maxChildSpan = child.span
          }
        }
      }
      const span = maxChildSpan < 0 ? 0 : 1 + maxChildSpan
      markValidatedFrozenJson(copy, span)
      const result: ClonedNode = { value: copy, span }
      clones.set(node, result)
      return result
    }

    const prototype = Object.getPrototypeOf(node)
    if (prototype !== Object.prototype && prototype !== null) throw new Error(`${label} contains a non-JSON object`)
    const record = node as Record<string, unknown>
    const keys = Object.keys(record)
    const count = keys.length
    const copy: Record<string, unknown> = prototype === null ? Object.create(null) as Record<string, unknown> : {}
    if (count === 0) {
      markValidatedFrozenJson(copy, 0)
      const emptyResult: ClonedNode = { value: copy, span: 0 }
      clones.set(node, emptyResult)
      return emptyResult
    }

    const nextDepth = depth + 1
    let maxChildSpan = -1
    if (count === 1) {
      const key = keys[0]!
      const raw = record[key]
      const trivial = trivialChildSpan(raw, nextDepth)
      let resolvedValue: unknown
      if (trivial !== undefined) {
        resolvedValue = raw
        maxChildSpan = trivial
      } else {
        const child = cloneJsonNode(raw, label, ancestors, clones, nextDepth)
        resolvedValue = child.value
        maxChildSpan = child.span
      }
      setOwnDataProperty(copy, key, resolvedValue)
    } else {
      const rawValues = new Array<unknown>(count)
      let nonTrivialCount = 0
      let singleNonTrivialIndex = -1
      for (let i = 0; i < count; i++) {
        const raw = record[keys[i]!]
        rawValues[i] = raw
        const trivial = trivialChildSpan(raw, nextDepth)
        if (trivial !== undefined) {
          if (trivial > maxChildSpan) maxChildSpan = trivial
        } else {
          nonTrivialCount += 1
          singleNonTrivialIndex = i
        }
      }
      if (nonTrivialCount === 1) {
        const child = cloneJsonNode(rawValues[singleNonTrivialIndex], label, ancestors, clones, nextDepth)
        rawValues[singleNonTrivialIndex] = child.value
        if (child.span > maxChildSpan) maxChildSpan = child.span
      } else if (nonTrivialCount > 1) {
        const nonTrivialIndices: number[] = []
        for (let i = 0; i < count; i++) {
          if (trivialChildSpan(rawValues[i], nextDepth) === undefined) nonTrivialIndices.push(i)
        }
        nonTrivialIndices.sort((left, right) => keys[left]!.localeCompare(keys[right]!))
        for (let i = 0; i < nonTrivialIndices.length; i++) {
          const idx = nonTrivialIndices[i]!
          const child = cloneJsonNode(rawValues[idx], label, ancestors, clones, nextDepth)
          rawValues[idx] = child.value
          if (child.span > maxChildSpan) maxChildSpan = child.span
        }
      }
      for (let i = 0; i < count; i++) setOwnDataProperty(copy, keys[i]!, rawValues[i])
    }

    const span = 1 + maxChildSpan
    markValidatedFrozenJson(copy, span)
    const result: ClonedNode = { value: copy, span }
    clones.set(node, result)
    return result
  } finally {
    ancestors.delete(node)
  }
}

function setOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
  } else {
    target[key] = value
  }
}

export function jsonClone<T>(value: T, label: string): T {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${label} contains a non-finite number`)
    return value
  }
  if (typeof value === 'object' && VALIDATED_FROZEN_SPAN.has(value)) return value
  return cloneJsonNode(value, label, new Set<object>(), new Map<object, ClonedNode>(), 0).value as T
}

const FALLBACK_TO_NATIVE_JSON = Symbol('fallback-to-native-json')
const isOmittedJsonValue = (v: unknown): boolean => v === undefined || typeof v === 'function' || typeof v === 'symbol'

function normalizeJsonNode(node: unknown, label: string, ancestors: Set<object>, clones: Map<object, ClonedNode>, depth: number): ClonedNode {
  if (depth > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`)
  if (node === null || typeof node === 'boolean' || typeof node === 'string') return { value: node, span: 0 }
  if (typeof node === 'number') return { value: Number.isFinite(node) ? (Object.is(node, -0) ? 0 : node) : null, span: 0 }
  if (typeof node === 'bigint') throw new TypeError(`${label} contains a BigInt value`)
  if (typeof node !== 'object') return { value: null, span: 0 }

  const frozenSpan = VALIDATED_FROZEN_SPAN.get(node)
  if (frozenSpan !== undefined) {
    if (depth + frozenSpan > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`)
    return { value: node, span: frozenSpan }
  }
  if (typeof (node as { toJSON?: unknown }).toJSON === 'function') throw FALLBACK_TO_NATIVE_JSON
  if (ancestors.has(node)) throw new TypeError(`${label} contains a cycle`)
  const existing = clones.get(node)
  if (existing !== undefined) {
    if (depth + existing.span > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`)
    return existing
  }

  const finish = (value: object, span: number): ClonedNode => {
    markValidatedFrozenJson(value, span)
    const result: ClonedNode = { value, span }
    clones.set(node, result)
    return result
  }
  ancestors.add(node)
  try {
    const nextDepth = depth + 1
    if (Array.isArray(node)) {
      if (node.length > 0 && nextDepth > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`)
      const copy = new Array<unknown>(node.length)
      let maxChildSpan = -1
      for (let i = 0; i < node.length; i++) {
        const element = node[i]
        if (isOmittedJsonValue(element)) { copy[i] = null; if (0 > maxChildSpan) maxChildSpan = 0 }
        else { const child = normalizeJsonNode(element, label, ancestors, clones, nextDepth); copy[i] = child.value; if (child.span > maxChildSpan) maxChildSpan = child.span }
      }
      return finish(copy, maxChildSpan < 0 ? 0 : 1 + maxChildSpan)
    }
    const prototype = Object.getPrototypeOf(node)
    if (prototype !== Object.prototype && prototype !== null) throw FALLBACK_TO_NATIVE_JSON
    const record = node as Record<string, unknown>, keys = Object.keys(record), copy: Record<string, unknown> = {}
    let maxChildSpan = -1, written = 0
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!, raw = record[key]
      if (isOmittedJsonValue(raw)) continue
      if (nextDepth > MAX_JSON_DEPTH) throw new Error(`${label} is nested too deeply`)
      const child = normalizeJsonNode(raw, label, ancestors, clones, nextDepth)
      setOwnDataProperty(copy, key, child.value)
      written += 1
      if (child.span > maxChildSpan) maxChildSpan = child.span
    }
    return finish(copy, written === 0 ? 0 : 1 + maxChildSpan)
  } finally {
    ancestors.delete(node)
  }
}

export function normalizeMemoryJson(value: unknown, label = 'memory JSON'): MemoryJsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null
  if (isOmittedJsonValue(value)) throw new TypeError(`${label} must be a JSON-serializable value`)
  if (typeof value === 'bigint') throw new TypeError(`${label} contains a BigInt value`)
  if (typeof value === 'object' && VALIDATED_FROZEN_SPAN.has(value)) return value as MemoryJsonValue
  try {
    return normalizeJsonNode(value, label, new Set<object>(), new Map<object, ClonedNode>(), 0).value as MemoryJsonValue
  } catch (error) {
    if (error !== FALLBACK_TO_NATIVE_JSON) throw error
    const serialized = JSON.stringify(value)
    if (serialized === undefined) throw new TypeError(`${label} must be a JSON-serializable value`)
    return jsonClone(JSON.parse(serialized) as MemoryJsonValue, label)
  }
}

export function uniqueIds(values: readonly string[], label: string): string[] {
  const output: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const normalized = id(value, label)
    if (seen.has(normalized)) throw new Error(`${label} is duplicated: ${normalized}`)
    seen.add(normalized)
    output.push(normalized)
  }
  return output
}

export function validateProvenance(value: MemoryPackageProvenance, expectedPackage: string): MemoryPackageProvenance {
  const packageName = requiredText(value.packageName, 'memory package name', 214)
  if (!PACKAGE.test(packageName)) throw new Error(`invalid memory package name: ${packageName}`)
  if (packageName !== expectedPackage) throw new Error(`memory package provenance does not match manifest: ${packageName} != ${expectedPackage}`)
  const entryId = requiredText(value.entryId, 'memory Entry id', 300)
  const artifactDigest = value.artifactDigest === undefined ? undefined : requiredText(value.artifactDigest, 'memory artifact digest', 500)
  return markValidatedFrozenJson({ packageName, entryId, ...(artifactDigest === undefined ? {} : { artifactDigest }) }, 1)
}

export function validateCapabilities(values: readonly string[], label: string): MemorySourceManifest['capabilities'] {
  const normalized = uniqueIds(values, label)
  for (const capability of normalized) {
    if (!CAPABILITIES.has(capability)) throw new Error(`${label} contains unsupported capability: ${capability}`)
  }
  return normalized as MemorySourceManifest['capabilities']
}

const LOCALE_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u

function localizedText(value: MemoryPluginLocalizedText, label: string): MemoryPluginLocalizedText {
  const result: Record<string, string> = {
    en: requiredText(value.en, `${label} (English)`, 4_000),
    'zh-CN': requiredText(value['zh-CN'], `${label} (Simplified Chinese)`, 4_000),
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'en' || key === 'zh-CN' || !LOCALE_TAG.test(key) || typeof entry !== 'string') continue
    const translation = entry.trim()
    if (translation.length > 0 && translation.length <= 4_000) result[key] = translation
  }
  return markValidatedFrozenJson(result as unknown as MemoryPluginLocalizedText, 1)
}

function pluginCapabilities(values: readonly string[], label: string): string[] {
  const output: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const normalized = requiredText(value, label, 128)
    if (!PLUGIN_CAPABILITY.test(normalized)) throw new Error(`${label} must match [a-z][a-z0-9.-]{0,127}`)
    if (seen.has(normalized)) throw new Error(`${label} is duplicated: ${normalized}`)
    seen.add(normalized)
    output.push(normalized)
  }
  return output
}

export function defineMemoryPlugin(value: Omit<MemoryPluginDescriptor, 'apiVersion'> | MemoryPluginDescriptor): MemoryPluginDescriptor {
  if (DEFINED_PLUGINS.has(value as MemoryPluginDescriptor)) return value as MemoryPluginDescriptor
  if ('apiVersion' in value && value.apiVersion !== MEMORY_PLUGIN_API_VERSION) throw new Error(`unsupported memory plugin API: ${String(value.apiVersion)}`)
  const packageName = requiredText(value.packageName, 'memory plugin packageName', 214)
  if (!PACKAGE.test(packageName)) throw new Error(`invalid memory plugin packageName: ${packageName}`)
  const roles = markValidatedFrozenJson(uniqueIds(value.roles, 'memory plugin role') as MemoryPluginDescriptor['roles'], 1)
  if (roles.length === 0 || roles.some(role => !['source', 'strategy', 'strategy-extension'].includes(role))) throw new Error('memory plugin must declare at least one supported contribution role')
  const providedIds = pluginCapabilities(value.provides.map(capability => capability.id), 'memory plugin provided capability')
  const provides = markValidatedFrozenJson(value.provides.map((capability, index) => markValidatedFrozenJson({ id: providedIds[index]!, ...(capability.exclusive === true ? { exclusive: true as const } : {}) }, 1)), 2)
  if (provides.length === 0) throw new Error('memory plugin must provide at least one capability')
  const requires = pluginCapabilities(value.requires ?? [], 'memory plugin required capability')
  const selfProvided = new Set(providedIds)
  for (const requirement of requires) if (selfProvided.has(requirement)) throw new Error(`memory plugin cannot require its own capability: ${requirement}`)
  const frozenRequires = requires.length === 0 ? undefined : markValidatedFrozenJson(requires, 1)
  const descriptor = markValidatedFrozenJson({
    apiVersion: MEMORY_PLUGIN_API_VERSION,
    packageName,
    label: localizedText(value.label, 'memory plugin label'),
    description: localizedText(value.description, 'memory plugin description'),
    roles,
    provides,
    ...(frozenRequires === undefined ? {} : { requires: frozenRequires }),
  }, 3)
  DEFINED_PLUGINS.add(descriptor)
  return descriptor
}

function validateRoute(route: MemorySourceRouteManifest): MemorySourceRouteManifest {
  const inputSchema = jsonClone(route.inputSchema, 'memory Source route input schema')
  const schemaSpan = validatedFrozenSpan(inputSchema) ?? 0
  const normalized: MemorySourceRouteManifest = {
    id: id(route.id, 'memory Source route id'),
    description: requiredText(route.description, 'memory Source route description', 2_000),
    capability: id(route.capability, 'memory Source route capability') as MemorySourceRouteManifest['capability'],
    inputSchema,
    maxCalls: positiveInteger(route.maxCalls, 'memory Source route maxCalls', 100),
    ...(route.maxResults === undefined ? {} : { maxResults: positiveInteger(route.maxResults, 'memory Source route maxResults', 10_000) }),
    ...(route.maxCharacters === undefined ? {} : { maxCharacters: positiveInteger(route.maxCharacters, 'memory Source route maxCharacters', 10_000_000) }),
  }
  if (!CAPABILITIES.has(normalized.capability)) throw new Error(`unsupported memory Source route capability: ${normalized.capability}`)
  return markValidatedFrozenJson(normalized, 1 + schemaSpan)
}

function validateAction(action: MemorySourceActionManifest): MemorySourceActionManifest {
  const inputSchema = jsonClone(action.inputSchema, 'memory Source action input schema')
  const schemaSpan = validatedFrozenSpan(inputSchema) ?? 0
  const normalized: MemorySourceActionManifest = {
    id: id(action.id, 'memory Source action id'),
    description: requiredText(action.description, 'memory Source action description', 2_000),
    capability: id(action.capability, 'memory Source action capability') as MemorySourceActionManifest['capability'],
    inputSchema,
    ...(action.authority === undefined ? {} : { authority: requiredText(action.authority, 'memory Source action authority', 300) }),
  }
  if (!CAPABILITIES.has(normalized.capability)) throw new Error(`unsupported memory Source action capability: ${normalized.capability}`)
  return markValidatedFrozenJson(normalized, 1 + schemaSpan)
}

export function defineMemorySource<T extends MemorySourceDefinition>(definition: T): T {
  if (DEFINED_SOURCES.has(definition)) return definition
  const manifest = definition.manifest
  if (manifest.apiVersion !== COMPOSABLE_MEMORY_API_VERSION) throw new Error(`unsupported memory Source API: ${String(manifest.apiVersion)}`)
  if (manifest.kind !== 'source') throw new Error('memory Source manifest kind must be source')
  const typeId = id(manifest.typeId, 'memory Source typeId')
  const packageName = requiredText(manifest.packageName, 'memory Source packageName', 214)
  if (!PACKAGE.test(packageName)) throw new Error(`invalid memory Source packageName: ${packageName}`)
  const role = id(manifest.role, 'memory Source role')
  if (manifest.consistency !== 'exact-snapshot' && manifest.consistency !== 'namespace-pinned-live-read') {
    throw new Error(`unsupported memory Source consistency: ${String(manifest.consistency)}`)
  }
  if (typeof definition.create !== 'function') throw new Error(`memory Source create() is required: ${typeId}`)
  const routes = (manifest.routes ?? []).map(validateRoute)
  uniqueIds(routes.map(route => route.id), 'memory Source route id')
  const actions = (manifest.actions ?? []).map(validateAction)
  uniqueIds(actions.map(action => action.id), 'memory Source action id')
  const normalizedManifest = jsonClone({
    ...manifest,
    typeId,
    packageName,
    role,
    capabilities: validateCapabilities(manifest.capabilities, 'memory Source capability'),
    routes,
    actions,
  }, 'memory Source manifest')
  const defined = Object.freeze({ manifest: normalizedManifest, create: definition.create }) as T
  DEFINED_SOURCES.add(defined)
  return defined
}

export function defineMemoryStrategy<T extends MemoryStrategyDefinition>(definition: T): T {
  if (DEFINED_STRATEGIES.has(definition)) return definition
  const manifest = definition.manifest
  if (manifest.apiVersion !== COMPOSABLE_MEMORY_API_VERSION) throw new Error(`unsupported memory Strategy API: ${String(manifest.apiVersion)}`)
  if (manifest.kind !== 'strategy') throw new Error('memory Strategy manifest kind must be strategy')
  const typeId = id(manifest.typeId, 'memory Strategy typeId')
  const packageName = requiredText(manifest.packageName, 'memory Strategy packageName', 214)
  if (!PACKAGE.test(packageName)) throw new Error(`invalid memory Strategy packageName: ${packageName}`)
  if (manifest.deterministic !== true) throw new Error('memory Strategy must declare deterministic: true')
  if (typeof definition.compose !== 'function') throw new Error(`memory Strategy compose() is required: ${typeId}`)
  if (definition.createTurn !== undefined && typeof definition.createTurn !== 'function') throw new Error('memory Strategy createTurn must be a function')
  if (manifest.workflows !== undefined && !Array.isArray(manifest.workflows)) throw new Error('memory Strategy workflows must be a list')
  const normalizedManifest = jsonClone({
    ...manifest,
    typeId,
    packageName,
    supportedSourceRoles: sourceRoles(manifest.supportedSourceRoles),
    maxSources: positiveInteger(manifest.maxSources, 'memory Strategy maxSources', 1_000),
    maxRoutes: positiveInteger(manifest.maxRoutes, 'memory Strategy maxRoutes', 1_000),
    maxActions: positiveInteger(manifest.maxActions, 'memory Strategy maxActions', 1_000),
    ...(manifest.extensionSlots === undefined ? {} : { extensionSlots: uniqueIds(manifest.extensionSlots, 'memory Strategy extension slot') }),
    ...(manifest.workflows === undefined ? {} : { workflows: uniqueIds(manifest.workflows, 'memory Strategy workflow') as MemoryStrategyWorkflow[] }),
  }, 'memory Strategy manifest')
  const defined = Object.freeze({ manifest: normalizedManifest, compose: definition.compose,
    ...(definition.createTurn === undefined ? {} : { createTurn: definition.createTurn }),
  }) as T
  DEFINED_STRATEGIES.add(defined)
  return defined
}

export function defineMemoryStrategyExtension<T extends MemoryStrategyExtensionDefinition>(definition: T): T {
  if (DEFINED_EXTENSIONS.has(definition)) return definition
  const manifest = definition.manifest
  if (manifest.apiVersion !== COMPOSABLE_MEMORY_API_VERSION) throw new Error(`unsupported memory Strategy extension API: ${String(manifest.apiVersion)}`)
  if (manifest.kind !== 'strategy-extension') throw new Error('memory Strategy extension kind must be strategy-extension')
  const packageName = requiredText(manifest.packageName, 'memory Strategy extension packageName', 214)
  if (!PACKAGE.test(packageName)) throw new Error(`invalid memory Strategy extension packageName: ${packageName}`)
  if (manifest.deterministic !== true) throw new Error('memory Strategy extension must declare deterministic: true')
  if (typeof definition.contribute !== 'function') throw new Error('memory Strategy extension contribute() is required')
  const defined = Object.freeze({
    manifest: jsonClone({
      ...manifest, packageName,
      typeId: id(manifest.typeId, 'memory Strategy extension typeId'),
      strategyTypeId: manifest.strategyTypeId === ANY_MEMORY_STRATEGY ? anyStrategyTarget(manifest.slot) : id(manifest.strategyTypeId, 'memory Strategy extension target'),
      slot: id(manifest.slot, 'memory Strategy extension slot'),
    }, 'memory Strategy extension manifest'),
    contribute: definition.contribute,
  }) as T
  DEFINED_EXTENSIONS.add(defined)
  return defined
}
