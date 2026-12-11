import { isNativeProvider, type MemoryProviderConfigField, type MemoryProviderConnection, type MemoryProviderDescriptor, type MemoryProviderId } from '../contracts.ts'

export function memoryProviderDescriptor(id: MemoryProviderId, catalog: readonly MemoryProviderDescriptor[] = []): MemoryProviderDescriptor {
  const descriptor = catalog.find(candidate => candidate.id === id)
  if (descriptor === undefined) throw new Error(`unsupported memory provider: ${String(id)}`)
  return descriptor
}

function normalizeUrl(value: string, label: string): string {
  const normalized = value.trim().replace(/\/+$/u, '')
  let url: URL
  try { url = new URL(normalized) } catch { throw new Error(`${label} must be a valid http(s) URL`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${label} must use http or https`)
  if (url.username !== '' || url.password !== '') throw new Error(`${label} must not contain credentials`)
  return normalized
}

interface CompiledConfigField {
  field: MemoryProviderConfigField
  optionSet?: ReadonlySet<string> | undefined
  patternRegex?: RegExp | undefined
}

interface CompiledFieldGroup {
  fields: readonly MemoryProviderConfigField[]
  compiled: readonly CompiledConfigField[]
  byKey: ReadonlyMap<string, MemoryProviderConfigField>
  keySet: ReadonlySet<string>
  secretKeys: readonly string[]
  secretKeySet: ReadonlySet<string>
}

interface CompiledProvider {
  descriptor: MemoryProviderDescriptor
  native: boolean
  all: CompiledFieldGroup
  service: CompiledFieldGroup
  memory: CompiledFieldGroup
}

function compileFieldGroup(fields: readonly MemoryProviderConfigField[]): CompiledFieldGroup {
  const byKey = new Map<string, MemoryProviderConfigField>()
  const secretKeys: string[] = []
  const compiled = fields.map((field): CompiledConfigField => {
    byKey.set(field.key, field)
    if (field.input === 'secret') secretKeys.push(field.key)
    return {
      field,
      ...(field.options === undefined ? {} : { optionSet: new Set(field.options.map(option => option.value)) }),
      ...(field.pattern === undefined ? {} : { patternRegex: new RegExp(field.pattern, 'u') }),
    }
  })
  return {
    fields,
    compiled,
    byKey,
    keySet: new Set(byKey.keys()),
    secretKeys,
    secretKeySet: new Set(secretKeys),
  }
}

function normalizeString(
  value: unknown,
  field: MemoryProviderConfigField,
  optionSet?: ReadonlySet<string>,
  patternRegex?: RegExp,
): string {
  let normalized = typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim()
  if (field.normalize === 'trim-trailing-slash') normalized = normalized.replace(/\/+$/u, '')
  const maximum = field.maxLength ?? (field.input === 'secret' ? 8000 : 2000)
  if (normalized.length > maximum) throw new Error(`${field.label} is too long (max ${maximum} characters)`)
  if (field.required && normalized === '') throw new Error(`${field.label} is required`)
  if (field.input === 'url' && normalized !== '') return normalizeUrl(normalized, field.label)
  if (field.options !== undefined && normalized !== '') {
    const valid = optionSet !== undefined ? optionSet.has(normalized) : field.options.some(option => option.value === normalized)
    if (!valid) throw new Error(`${field.label} has an unsupported value`)
  }
  if (field.pattern !== undefined && normalized !== '') {
    const regex = patternRegex ?? new RegExp(field.pattern, 'u')
    if (!regex.test(normalized)) {
      throw new Error(field.validationMessage ?? `${field.label.charAt(0).toLowerCase()}${field.label.slice(1)} has an invalid format`)
    }
  }
  return normalized
}

function validateFieldBounds(field: MemoryProviderConfigField, value: number): void {
  if (field.min !== undefined && field.max !== undefined && (value < field.min || value > field.max)) {
    throw new Error(`${field.label.charAt(0).toLowerCase()}${field.label.slice(1)} must be within ${field.min}..${field.max}`)
  }
  if (field.min !== undefined && value < field.min) throw new Error(`${field.label} must be at least ${field.min}`)
  if (field.max !== undefined && value > field.max) throw new Error(`${field.label} must be at most ${field.max}`)
}

function normalizeConnectionFields(
  label: string,
  fields: readonly MemoryProviderConfigField[],
  settingKind: string,
  input: MemoryProviderConnection | undefined,
  previous: MemoryProviderConnection,
  clearSecrets: readonly string[],
): MemoryProviderConnection {
  const allowed = new Set(fields.map(item => item.key))
  for (const key of Object.keys(input ?? {})) if (!allowed.has(key)) throw new Error(`unsupported ${label} ${settingKind}: ${key}`)
  for (const key of clearSecrets) {
    const configField = fields.find(item => item.key === key)
    if (configField?.input !== 'secret') throw new Error(`cannot clear non-secret ${label} ${settingKind}: ${key}`)
  }
  const output: MemoryProviderConnection = {}
  for (const configField of fields) {
    if (clearSecrets.includes(configField.key)) {
      output[configField.key] = ''
      continue
    }
    const value = input?.[configField.key] ?? previous[configField.key] ?? configField.defaultValue
    if (configField.input === 'boolean') {
      if (value === undefined) continue
      if (typeof value === 'boolean') output[configField.key] = value
      else if (value === 'true' || value === 'false') output[configField.key] = value === 'true'
      else throw new Error(`${configField.label} must be true or false`)
      continue
    }
    if (configField.input === 'number') {
      if (value === undefined || value === '') continue
      const parsed = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(parsed)) throw new Error(`${configField.label} must be a finite number`)
      validateFieldBounds(configField, parsed)
      output[configField.key] = parsed
      continue
    }
    const normalized = normalizeString(value, configField)
    if (normalized !== '' || configField.required || configField.input === 'secret') output[configField.key] = normalized
  }
  return output
}

function publicConnectionFields(
  fields: readonly MemoryProviderConfigField[],
  connection: MemoryProviderConnection,
  filterKnownKeys: boolean,
): { settings: MemoryProviderConnection; configuredSecrets: string[] } {
  const keys = filterKnownKeys ? new Set(fields.map(item => item.key)) : undefined
  const secrets = new Set(fields.filter(item => item.input === 'secret').map(item => item.key))
  return {
    settings: Object.fromEntries(Object.entries(connection).filter(([key]) => (keys === undefined || keys.has(key)) && !secrets.has(key))),
    configuredSecrets: [...secrets].filter(key => String(connection[key] ?? '') !== ''),
  }
}

function normalizeScopedProviderConnection(
  providerId: MemoryProviderId,
  scope: MemoryProviderConfigField['scope'],
  input: MemoryProviderConnection | undefined,
  previous: MemoryProviderConnection = {},
  clearSecrets: readonly string[] = [],
  catalog: readonly MemoryProviderDescriptor[] = [],
): MemoryProviderConnection {
  const descriptor = memoryProviderDescriptor(providerId, catalog)
  if (isNativeProvider(descriptor)) return {}
  return normalizeConnectionFields(descriptor.label, descriptor.fields.filter(item => item.scope === scope), `${scope} setting`, input, previous, clearSecrets)
}

export function providerServiceFields(providerId: MemoryProviderId, catalog: readonly MemoryProviderDescriptor[] = []): MemoryProviderConfigField[] {
  return memoryProviderDescriptor(providerId, catalog).fields.filter(field => field.scope === 'service')
}

export function providerMemoryFields(providerId: MemoryProviderId, catalog: readonly MemoryProviderDescriptor[] = []): MemoryProviderConfigField[] {
  return memoryProviderDescriptor(providerId, catalog).fields.filter(field => field.scope === 'memory')
}

export function splitProviderConnection(providerId: MemoryProviderId, connection: MemoryProviderConnection | undefined, catalog: readonly MemoryProviderDescriptor[] = []): {
  service: MemoryProviderConnection
  memory: MemoryProviderConnection
} {
  const serviceKeys = new Set(providerServiceFields(providerId, catalog).map(field => field.key))
  return {
    service: Object.fromEntries(Object.entries(connection ?? {}).filter(([key]) => serviceKeys.has(key))),
    memory: Object.fromEntries(Object.entries(connection ?? {}).filter(([key]) => !serviceKeys.has(key))),
  }
}

export function normalizeProviderServiceConnection(providerId: MemoryProviderId, input: MemoryProviderConnection | undefined, previous: MemoryProviderConnection = {}, clearSecrets: readonly string[] = [], catalog: readonly MemoryProviderDescriptor[] = []): MemoryProviderConnection {
  return normalizeScopedProviderConnection(providerId, 'service', input, previous, clearSecrets, catalog)
}

export function normalizeProviderMemoryConnection(providerId: MemoryProviderId, input: MemoryProviderConnection | undefined, previous: MemoryProviderConnection = {}, catalog: readonly MemoryProviderDescriptor[] = []): MemoryProviderConnection {
  return normalizeScopedProviderConnection(providerId, 'memory', input, previous, [], catalog)
}

export function normalizeProviderConnection(
  providerId: MemoryProviderId,
  input: MemoryProviderConnection | undefined,
  previous: MemoryProviderConnection = {},
  clearSecrets: readonly string[] = [],
  catalog: readonly MemoryProviderDescriptor[] = [],
): MemoryProviderConnection {
  const descriptor = memoryProviderDescriptor(providerId, catalog)
  if (isNativeProvider(descriptor)) return {}
  return normalizeConnectionFields(descriptor.label, descriptor.fields, 'setting', input, previous, clearSecrets)
}

export function publicScopedProviderConnection(providerId: MemoryProviderId, scope: MemoryProviderConfigField['scope'], connection: MemoryProviderConnection, catalog: readonly MemoryProviderDescriptor[] = []): {
  settings: MemoryProviderConnection
  configuredSecrets: string[]
} {
  const descriptor = memoryProviderDescriptor(providerId, catalog)
  return publicConnectionFields(descriptor.fields.filter(item => item.scope === scope), connection, true)
}

export function publicProviderConnection(providerId: MemoryProviderId, connection: MemoryProviderConnection, catalog: readonly MemoryProviderDescriptor[] = []): {
  settings: MemoryProviderConnection
  configuredSecrets: string[]
} {
  const descriptor = memoryProviderDescriptor(providerId, catalog)
  return publicConnectionFields(descriptor.fields, connection, false)
}

function normalizeCompiledGroup(
  label: string,
  group: CompiledFieldGroup,
  settingKind: string,
  input: MemoryProviderConnection | undefined,
  previous: MemoryProviderConnection,
  clearSecrets: readonly string[],
): MemoryProviderConnection {
  if (input !== undefined) {
    for (const key of Object.keys(input)) {
      if (!group.keySet.has(key)) throw new Error(`unsupported ${label} ${settingKind}: ${key}`)
    }
  }
  let clearSet: ReadonlySet<string> | undefined
  if (clearSecrets.length > 0) {
    for (const key of clearSecrets) {
      if (group.byKey.get(key)?.input !== 'secret') throw new Error(`cannot clear non-secret ${label} ${settingKind}: ${key}`)
    }
    clearSet = new Set(clearSecrets)
  }
  const output: MemoryProviderConnection = {}
  for (const { field: configField, optionSet, patternRegex } of group.compiled) {
    if (clearSet?.has(configField.key) === true) {
      output[configField.key] = ''
      continue
    }
    const value = input?.[configField.key] ?? previous[configField.key] ?? configField.defaultValue
    if (configField.input === 'boolean') {
      if (value === undefined) continue
      if (typeof value === 'boolean') output[configField.key] = value
      else if (value === 'true' || value === 'false') output[configField.key] = value === 'true'
      else throw new Error(`${configField.label} must be true or false`)
      continue
    }
    if (configField.input === 'number') {
      if (value === undefined || value === '') continue
      const parsed = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(parsed)) throw new Error(`${configField.label} must be a finite number`)
      validateFieldBounds(configField, parsed)
      output[configField.key] = parsed
      continue
    }
    const normalized = normalizeString(value, configField, optionSet, patternRegex)
    if (normalized !== '' || configField.required || configField.input === 'secret') output[configField.key] = normalized
  }
  return output
}

function publicCompiledGroup(
  group: CompiledFieldGroup,
  connection: MemoryProviderConnection,
  filterKnownKeys: boolean,
): { settings: MemoryProviderConnection; configuredSecrets: string[] } {
  const settings: MemoryProviderConnection = {}
  for (const [key, value] of Object.entries(connection)) {
    if ((!filterKnownKeys || group.keySet.has(key)) && !group.secretKeySet.has(key)) {
      settings[key] = value
    }
  }
  const configuredSecrets: string[] = []
  for (const key of group.secretKeys) {
    if (String(connection[key] ?? '') !== '') configuredSecrets.push(key)
  }
  return { settings, configuredSecrets }
}

export class MemoryProviderCatalog {
  readonly providers: readonly MemoryProviderDescriptor[]
  private readonly byId = new Map<MemoryProviderId, CompiledProvider>()

  constructor(providers: readonly MemoryProviderDescriptor[]) {
    const ids = new Set<string>()
    this.providers = Object.freeze(providers.map(provider => {
      if (ids.has(provider.id)) throw new Error(`memory provider descriptor is already registered: ${provider.id}`)
      ids.add(provider.id)
      const frozen = Object.freeze(structuredClone(provider))
      this.byId.set(frozen.id, {
        descriptor: frozen,
        native: isNativeProvider(frozen),
        all: compileFieldGroup(frozen.fields),
        service: compileFieldGroup(frozen.fields.filter(field => field.scope === 'service')),
        memory: compileFieldGroup(frozen.fields.filter(field => field.scope === 'memory')),
      })
      return frozen
    }))
  }

  private require(id: MemoryProviderId): CompiledProvider {
    const compiled = this.byId.get(id)
    if (compiled === undefined) throw new Error(`unsupported memory provider: ${String(id)}`)
    return compiled
  }

  has(id: unknown): id is MemoryProviderId {
    return typeof id === 'string' && this.byId.has(id)
  }

  descriptor(id: MemoryProviderId): MemoryProviderDescriptor { return this.require(id).descriptor }
  serviceFields(id: MemoryProviderId): MemoryProviderConfigField[] { return [...this.require(id).service.fields] }
  memoryFields(id: MemoryProviderId): MemoryProviderConfigField[] { return [...this.require(id).memory.fields] }
  split(id: MemoryProviderId, connection: MemoryProviderConnection | undefined): {
    service: MemoryProviderConnection
    memory: MemoryProviderConnection
  } {
    const { keySet } = this.require(id).service
    const service: MemoryProviderConnection = {}
    const memory: MemoryProviderConnection = {}
    if (connection !== undefined) {
      for (const [key, value] of Object.entries(connection)) {
        if (keySet.has(key)) service[key] = value
        else memory[key] = value
      }
    }
    return { service, memory }
  }
  normalizeService(id: MemoryProviderId, input: MemoryProviderConnection | undefined, previous: MemoryProviderConnection = {}, clearSecrets: readonly string[] = []): MemoryProviderConnection {
    const compiled = this.require(id)
    return compiled.native ? {} : normalizeCompiledGroup(compiled.descriptor.label, compiled.service, 'service setting', input, previous, clearSecrets)
  }
  normalizeMemory(id: MemoryProviderId, input: MemoryProviderConnection | undefined, previous: MemoryProviderConnection = {}): MemoryProviderConnection {
    const compiled = this.require(id)
    return compiled.native ? {} : normalizeCompiledGroup(compiled.descriptor.label, compiled.memory, 'memory setting', input, previous, [])
  }
  normalize(id: MemoryProviderId, input: MemoryProviderConnection | undefined, previous: MemoryProviderConnection = {}, clearSecrets: readonly string[] = []): MemoryProviderConnection {
    const compiled = this.require(id)
    return compiled.native ? {} : normalizeCompiledGroup(compiled.descriptor.label, compiled.all, 'setting', input, previous, clearSecrets)
  }
  publicScoped(id: MemoryProviderId, scope: MemoryProviderConfigField['scope'], connection: MemoryProviderConnection): {
    settings: MemoryProviderConnection
    configuredSecrets: string[]
  } {
    const compiled = this.require(id)
    return publicCompiledGroup(scope === 'service' ? compiled.service : compiled.memory, connection, true)
  }
  public(id: MemoryProviderId, connection: MemoryProviderConnection): {
    settings: MemoryProviderConnection
    configuredSecrets: string[]
  } {
    return publicCompiledGroup(this.require(id).all, connection, false)
  }
}

export const EMPTY_MEMORY_PROVIDER_CATALOG = new MemoryProviderCatalog([])
