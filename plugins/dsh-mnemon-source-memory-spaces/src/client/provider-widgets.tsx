import { css, useT } from './settings-presentation.ts'
import type { JSX } from 'react'
import type { MemoryProviderConfigField, MemoryProviderConnection, MemoryProviderDescriptor, MemoryProviderId, MemorySpaceProvider, MemorySpaceView } from '../contracts.ts'
import { ProviderIcon } from './ProviderIcon.tsx'
import { providerSummary } from './provider-presentation.ts'
import { ProviderField } from './provider-field.tsx'

export type ProviderDrafts = Partial<Record<MemoryProviderId, MemoryProviderConnection>>

function memoryProviderFields(provider: MemoryProviderDescriptor): MemoryProviderConfigField[] {
  return provider.fields.filter(field => field.scope !== 'service')
}

function providerDefaults(provider: MemoryProviderDescriptor): MemoryProviderConnection {
  return Object.fromEntries(memoryProviderFields(provider).flatMap(field => field.defaultValue === undefined ? [] : [[field.key, field.defaultValue]]))
}

export function mergeProviderDefaults(providers: readonly MemoryProviderDescriptor[], current: ProviderDrafts): ProviderDrafts {
  return Object.fromEntries(providers.map(provider => [provider.id, { ...providerDefaults(provider), ...(current[provider.id] ?? {}) }]))
}

export function providerDraftComplete(provider: MemoryProviderDescriptor | undefined, connection: MemoryProviderConnection | undefined): boolean {
  if (provider === undefined || provider.serviceConfigured === false) return false
  return provider.origin === 'native' || memoryProviderFields(provider).every(field => !field.required || String(connection?.[field.key] ?? '').trim() !== '')
}

export function readyProviderId(providers: readonly MemoryProviderDescriptor[], current?: MemoryProviderId): MemoryProviderId | undefined {
  const ready = providers.filter(provider => provider.serviceConfigured !== false)
  return ready.find(provider => provider.id === current)?.id ?? (ready.find(provider => provider.origin === 'native') ?? ready[0])?.id
}

export function readyFirst(providers: readonly MemoryProviderDescriptor[]): MemoryProviderDescriptor[] {
  return [...providers].sort((left, right) => Number(left.serviceConfigured === false) - Number(right.serviceConfigured === false))
}

export function providerUnavailableKey(provider: MemoryProviderDescriptor): 'overview.nativeCliRequired' | 'overview.providerServiceRequired' {
  return provider.origin === 'native' ? 'overview.nativeCliRequired' : 'overview.providerServiceRequired'
}

export function nativeSpaceProvider(provider: MemorySpaceProvider): boolean {
  return provider.origin === 'native'
}

export function ProviderMemoryFields(props: {
  provider: MemoryProviderDescriptor
  connection: MemoryProviderConnection
  onChange: (key: string, value: string | number | boolean) => void
  body?: MemorySpaceView
  clearSecrets?: string[]
  onClearSecretsChange?: (keys: string[]) => void
  layout?: 'settings' | 'dialog'
  disabled?: boolean
}): JSX.Element {
  const t = useT()
  const layout = props.layout ?? 'dialog'
  return <div className={css.providerFields} data-provider={props.provider.id}>
    <div className={css.providerFieldHeading}><div className={css.providerFieldIdentity}><ProviderIcon providerId={props.provider.id} icon={props.provider.icon} className={css.providerFieldIcon} /><div><strong>{props.provider.label}</strong><small>{providerSummary(t, props.provider)}</small></div></div><span>{props.provider.kind === 'local' ? t('overview.providerKindLocal') : t('overview.providerKindRemote')} · {t(`overview.workspaceBinding.${props.provider.workspaceBinding}`)}</span></div>
    <div className={css.providerAdvancedGrid}>{memoryProviderFields(props.provider).map(field => {
      const saved = props.body?.provider.configuredSecrets.includes(field.key) === true
      const clearSecrets = props.clearSecrets ?? []
      return <ProviderField key={field.key} field={field} value={props.connection[field.key]} layout={layout} saved={saved} clearing={clearSecrets.includes(field.key)}
        {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
        onChange={value => props.onChange(field.key, value)}
        {...(props.body === undefined || props.onClearSecretsChange === undefined ? {} : {
          onClearChange: (clearing: boolean) => props.onClearSecretsChange!(clearing ? [...new Set([...clearSecrets, field.key])] : clearSecrets.filter(key => key !== field.key)),
        })} />
    })}</div>
    <small className={css.providerWriteHint}>{props.provider.capabilities.writeMode === 'exact' ? t('overview.providerWriteExact') : t('overview.providerWriteAsync')} · {props.provider.capabilities.graph ? t('overview.providerGraphReady') : t('overview.providerSearchReady')}</small>
  </div>
}

/** @deprecated Use nativeSpaceProvider. */
export const nativeBodyProvider = nativeSpaceProvider
