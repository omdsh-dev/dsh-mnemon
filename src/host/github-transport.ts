import { execFileSync } from 'node:child_process'
import { type IncomingMessage, request as httpRequest } from 'node:http'
import { Agent, request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'

export interface MnemonGitHubProxy {
  url: string
  source: 'environment' | 'system'
}

export interface MnemonGitHubProxyRoute {
  proxy: MnemonGitHubProxy
  bypass?: string
}

export type MnemonGitHubFetch = typeof fetch

export const MNEMON_GITHUB_TUNNEL_TIMEOUT_MS = 15_000
export const MNEMON_GITHUB_REGISTRY_TIMEOUT_MS = 5_000

const PROXY_ENV_NAMES = [['https_proxy', 'HTTPS_PROXY'], ['http_proxy', 'HTTP_PROXY'], ['all_proxy', 'ALL_PROXY']] as const
const BYPASS_ENV_NAMES = ['no_proxy', 'NO_PROXY'] as const

const WINDOWS_INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const WINDOWS_PROXY_ENTRY = /^\s+(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_(?:DWORD|SZ|EXPAND_SZ)\s+(\S.*)$/u

const TRANSPORT_MARKERS = [
  'fetch failed', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT',
  'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
  'UND_ERR_', 'socket hang up', 'other side closed', 'network socket disconnected',
] as const

export function isTransportFailure(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current !== undefined && current !== null && depth < 5; depth += 1) {
    if (current instanceof Error) {
      if (current.name === 'AbortError' || current.name === 'TimeoutError') return false
      const text = current.message + ' ' + String((current as { code?: unknown }).code ?? '')
      if (TRANSPORT_MARKERS.some(marker => text.includes(marker))) return true
      current = current.cause
      continue
    }
    if (typeof current === 'string') return TRANSPORT_MARKERS.some(marker => current.includes(marker))
    return false
  }
  return false
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

export function isLoopbackHost(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/^\[|\]$/gu, '')
  return name === 'localhost' || name === '::1' || name.startsWith('127.')
}

function proxyUrl(raw: string): string | undefined {
  const value = raw.trim()
  if (value === '') return undefined
  try {
    const url = new URL(value.includes('://') ? value : 'http://' + value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.href
  } catch {
    return undefined
  }
}

function firstSetting(environment: NodeJS.ProcessEnv, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = environment[name]?.trim()
    if (value !== undefined && value !== '') return value
  }
  return undefined
}

export function proxyFromEnvironment(environment: NodeJS.ProcessEnv = process.env): MnemonGitHubProxyRoute | undefined {
  for (const names of PROXY_ENV_NAMES) {
    const raw = firstSetting(environment, names)
    if (raw === undefined) continue
    const url = proxyUrl(raw)
    if (url === undefined) continue
    const bypass = firstSetting(environment, BYPASS_ENV_NAMES)
    return { proxy: { url, source: 'environment' }, ...(bypass === undefined ? {} : { bypass }) }
  }
  return undefined
}

export function parseWindowsProxy(enable: string | undefined, server: string | undefined): MnemonGitHubProxy | undefined {
  if (server === undefined || server.trim() === '') return undefined
  const enabled = enable === undefined || /^(?:0x)?0*1$/iu.test(enable.trim())
  if (!enabled) return undefined
  const entries = new Map<string, string>()
  for (const part of server.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) {
      entries.set('*', part.trim())
      continue
    }
    entries.set(part.slice(0, separator).trim().toLowerCase(), part.slice(separator + 1).trim())
  }
  const chosen = entries.get('https') ?? entries.get('http') ?? entries.get('*')
  if (chosen === undefined) return undefined
  const url = proxyUrl(chosen)
  return url === undefined ? undefined : { url, source: 'system' }
}

export function proxyBypassesHost(bypass: string | undefined, host: string): boolean {
  if (bypass === undefined) return false
  const name = host.trim().toLowerCase().replace(/^\[|\]$/gu, '')
  if (name === '') return false
  for (const raw of bypass.split(/[;,\s]+/u)) {
    const entry = raw.trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*') return true
    if (entry === '<local>' && !name.includes('.')) return true
    const escaped = entry.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*')
    if (new RegExp('^' + escaped + '$', 'u').test(name)) return true
  }
  return false
}

function readRegistry(command: string, args: string[]): string {
  return execFileSync(command, args, {
    encoding: 'utf8',
    timeout: MNEMON_GITHUB_REGISTRY_TIMEOUT_MS,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

export function readWindowsProxySettings(
  run: (command: string, args: string[]) => string = readRegistry,
): MnemonGitHubProxyRoute | undefined {
  let output: string
  try {
    output = run('reg.exe', ['query', WINDOWS_INTERNET_SETTINGS])
  } catch {
    return undefined
  }
  const values = new Map<string, string>()
  for (const line of output.split(/\r?\n/u)) {
    const match = WINDOWS_PROXY_ENTRY.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) values.set(match[1], match[2].trim())
  }
  const proxy = parseWindowsProxy(values.get('ProxyEnable'), values.get('ProxyServer'))
  if (proxy === undefined) return undefined
  const override = values.get('ProxyOverride')
  return { proxy, ...(override === undefined || override === '' ? {} : { bypass: override }) }
}

export function discoverGitHubProxy(options: {
  environment?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  windowsSettings?: () => MnemonGitHubProxyRoute | undefined
} = {}): MnemonGitHubProxyRoute | undefined {
  const fromEnvironment = proxyFromEnvironment(options.environment ?? process.env)
  if (fromEnvironment !== undefined) return fromEnvironment
  if ((options.platform ?? process.platform) !== 'win32') return undefined
  try {
    return (options.windowsSettings ?? readWindowsProxySettings)()
  } catch {
    return undefined
  }
}

export interface MnemonGitHubTunnelTlsOptions {
  ca?: string | Buffer | Array<string | Buffer>
}

function connectThroughProxy(
  proxy: URL, host: string, port: number, signal?: AbortSignal, timeoutMs = MNEMON_GITHUB_TUNNEL_TIMEOUT_MS, tlsOptions?: MnemonGitHubTunnelTlsOptions,
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted')))
      return
    }
    const authority = host + ':' + String(port)
    const authorization = proxy.username === ''
      ? {}
      : { 'proxy-authorization': 'Basic ' + Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)).toString('base64') }
    let rawSocket: Duplex | undefined, tlsSocket: TLSSocket | undefined, handshakeTimer: NodeJS.Timeout | undefined, settled = false
    const clearHandshake = (): void => { if (handshakeTimer !== undefined) { clearTimeout(handshakeTimer); handshakeTimer = undefined } }
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      clearHandshake()
      signal?.removeEventListener('abort', onAbort)
      tlsSocket?.destroy()
      rawSocket?.destroy()
      connect.destroy()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    const onAbort = (): void => { fail(signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? 'aborted'))) }
    const onConnectTimeout = (): void => { fail(new Error('the proxy did not answer within ' + String(timeoutMs) + 'ms')) }
    signal?.addEventListener('abort', onAbort, { once: true })
    const connect = httpRequest({
      host: proxy.hostname, port: proxy.port === '' ? 80 : Number(proxy.port),
      method: 'CONNECT', path: authority, headers: { host: authority, ...authorization }, agent: false, timeout: timeoutMs,
    })
    connect.once('connect', (response, socket) => {
      rawSocket = socket
      socket.setTimeout(0)
      connect.removeListener('timeout', onConnectTimeout)
      connect.removeListener('error', fail)
      if (settled) { socket.destroy(); return }
      if (response.statusCode !== 200) { fail(new Error('the proxy refused the tunnel with HTTP ' + String(response.statusCode))); return }
      const secured = tlsConnect({ socket, servername: host, ...(tlsOptions?.ca === undefined ? {} : { ca: tlsOptions.ca }) })
      tlsSocket = secured
      handshakeTimer = setTimeout(() => { fail(new Error('the TLS handshake through the proxy did not finish within ' + String(timeoutMs) + 'ms')) }, timeoutMs)
      handshakeTimer.unref?.()
      secured.once('secureConnect', () => {
        secured.removeListener('error', fail)
        if (settled) { secured.destroy(); socket.destroy(); return }
        settled = true
        clearHandshake()
        signal?.removeEventListener('abort', onAbort)
        resolve(secured)
      })
      secured.once('error', fail)
    })
    connect.once('timeout', onConnectTimeout)
    connect.once('error', fail)
    connect.end()
  })
}

class TunnelAgent extends Agent {
  constructor(
    private readonly proxy: URL,
    private readonly signal?: AbortSignal,
    private readonly timeoutMs = MNEMON_GITHUB_TUNNEL_TIMEOUT_MS,
    private readonly tlsOptions?: MnemonGitHubTunnelTlsOptions,
  ) { super({ keepAlive: false }) }

  override createConnection(options: unknown, callback?: (error: Error | null, socket: Duplex) => void): Duplex | null | undefined {
    const fields = (options ?? {}) as { host?: unknown; port?: unknown }
    const host = typeof fields.host === 'string' ? fields.host : ''
    const port = Number(fields.port ?? 443)
    if (host === '') {
      callback?.(new Error('the tunnel needs a destination host'), undefined as unknown as Duplex)
      return undefined
    }
    connectThroughProxy(this.proxy, host, Number.isFinite(port) ? port : 443, this.signal, this.timeoutMs, this.tlsOptions).then(
      socket => {
        if (this.signal?.aborted) {
          socket.destroy()
          const reason = this.signal.reason
          callback?.(reason instanceof Error ? reason : new Error(String(reason ?? 'aborted')), undefined as unknown as Duplex)
          return
        }
        callback?.(null, socket)
      },
      (error: unknown) => { callback?.(error instanceof Error ? error : new Error(String(error)), undefined as unknown as Duplex) },
    )
    return undefined
  }
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (headers === undefined) return {}
  if (Array.isArray(headers)) return Object.fromEntries(headers)
  if (typeof (headers as Headers).entries === 'function') return Object.fromEntries((headers as Headers).entries())
  return { ...(headers as Record<string, string>) }
}

export function tunnelAnswer(status: number, type: string | undefined, text: string): Response {
  const body = status === 204 || status === 205 || status === 304 ? null : text
  return new Response(body, { status, ...(type === undefined ? {} : { headers: { 'content-type': type } }) })
}

function absorbCloseErrors(stream: { closed: boolean; on(e: 'error', fn: () => void): unknown; once(e: 'close', fn: () => void): unknown; removeListener(e: 'error', fn: () => void): unknown } | undefined): void {
  if (stream === undefined || stream.closed) return
  const noop = (): void => {}
  stream.on('error', noop)
  stream.once('close', () => { stream.removeListener('error', noop) })
}

function tunnelRequest(
  target: URL, url: string, init: RequestInit, timeoutMs = MNEMON_GITHUB_TUNNEL_TIMEOUT_MS, tlsOptions?: MnemonGitHubTunnelTlsOptions,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal ?? undefined
    let settled = false, timer: ReturnType<typeof setTimeout> | undefined, activeResponse: IncomingMessage | undefined
    let onData: ((chunk: Buffer) => void) | undefined, onResponseEnd: (() => void) | undefined, onResponseClose: (() => void) | undefined

    const clearTimer = (): void => { if (timer !== undefined) { clearTimeout(timer); timer = undefined } }
    const refreshTimer = (): void => {
      if (settled || request.destroyed || signal?.aborted) return
      clearTimer()
      timer = setTimeout(() => { fail(new Error('the proxy tunnel timed out after ' + String(timeoutMs) + 'ms')) }, timeoutMs)
      timer.unref?.()
    }
    const cleanup = (errored: boolean): void => {
      clearTimer()
      request.removeListener('socket', onSocket)
      request.removeListener('error', fail)
      request.removeListener('response', onResponse)
      request.removeListener('close', onRequestClose)
      if (activeResponse !== undefined) {
        if (onData !== undefined) activeResponse.removeListener('data', onData)
        activeResponse.removeListener('error', fail)
        if (onResponseEnd !== undefined) activeResponse.removeListener('end', onResponseEnd)
        if (onResponseClose !== undefined) activeResponse.removeListener('close', onResponseClose)
      }
      if (errored) {
        absorbCloseErrors(request)
        absorbCloseErrors(activeResponse)
        if (!request.destroyed) request.destroy()
      }
    }
    const done = (answer: Response): void => { if (!settled) { settled = true; cleanup(false); resolve(answer) } }
    const fail = (error: unknown): void => { if (!settled) { settled = true; cleanup(true); reject(error instanceof Error ? error : new Error(String(error))) } }
    const request = httpsRequest(url, {
      agent: new TunnelAgent(target, signal, timeoutMs, tlsOptions),
      method: init.method ?? 'GET',
      headers: headerRecord(init.headers),
      ...(signal === undefined ? {} : { signal }),
    })
    const onSocket = (socket: Duplex): void => { if (request.destroyed || signal?.aborted) socket.destroy(); else refreshTimer() }
    const onResponse = (response: IncomingMessage): void => {
      activeResponse = response
      refreshTimer()
      const chunks: Buffer[] = []
      onData = (chunk: Buffer) => { refreshTimer(); chunks.push(chunk) }
      onResponseEnd = () => { done(tunnelAnswer(response.statusCode ?? 502, response.headers['content-type'], Buffer.concat(chunks).toString('utf8'))) }
      onResponseClose = () => { if (!response.complete) fail(new Error('the proxy tunnel closed before the response completed')) }
      response.on('data', onData)
      response.once('error', fail)
      response.once('end', onResponseEnd)
      response.once('close', onResponseClose)
    }
    const onRequestClose = (): void => { if (!settled) fail(new Error('the proxy tunnel closed before receiving a response')) }
    request.on('socket', onSocket)
    request.once('error', fail)
    request.once('response', onResponse)
    request.once('close', onRequestClose)
    if (typeof init.body === 'string') request.write(init.body)
    request.end()
  })
}

export function createTunnelFetch(proxy: MnemonGitHubProxy, timeoutMs = MNEMON_GITHUB_TUNNEL_TIMEOUT_MS, tlsOptions?: MnemonGitHubTunnelTlsOptions): MnemonGitHubFetch {
  let target: URL
  try { target = new URL(proxy.url) } catch { throw new Error('the proxy address could not be read: ' + proxy.url) }
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => tunnelRequest(target, urlOf(input), init, timeoutMs, tlsOptions)) as MnemonGitHubFetch
}

export function describeTransportError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const parts = [error.message]
  const cause: unknown = error.cause
  if (cause instanceof Error && cause.message !== '' && cause.message !== error.message) parts.push(cause.message)
  else if (typeof cause === 'string' && cause !== '' && cause !== error.message) parts.push(cause)
  const code = (cause as { code?: unknown } | undefined)?.code ?? (error as { code?: unknown }).code
  const text = parts.join(': ')
  return typeof code === 'string' && code !== '' && !text.includes(code) ? text + ' (' + code + ')' : text
}

function unreachable(host: string, error: unknown, detail: string): Error {
  return new Error('could not reach ' + host + ': ' + describeTransportError(error) + detail)
}

export interface MnemonGitHubTransportOptions {
  ambient?: MnemonGitHubFetch
  discover?: () => MnemonGitHubProxyRoute | undefined
  tunnel?: (proxy: MnemonGitHubProxy) => MnemonGitHubFetch
}

export function createGitHubTransport(options: MnemonGitHubTransportOptions = {}): MnemonGitHubFetch {
  const ambient = options.ambient ?? fetch
  const discover = options.discover ?? ((): MnemonGitHubProxyRoute | undefined => discoverGitHubProxy())
  const tunnel = options.tunnel ?? createTunnelFetch
  let proxied: MnemonGitHubFetch | undefined

  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (proxied !== undefined) {
      try {
        return await proxied(input, init)
      } catch (error) {
        if (!isTransportFailure(error)) throw error
        proxied = undefined
      }
    }
    try {
      return await ambient(input, init)
    } catch (error) {
      if (!isTransportFailure(error)) throw error
      const host = ((): string | undefined => {
        try {
          return new URL(urlOf(input)).hostname
        } catch {
          return undefined
        }
      })()
      if (host === undefined || isLoopbackHost(host)) throw error
      const route = discover()
      if (route === undefined) {
        throw unreachable(host, error, '; this Host has no proxy for GitHub, so set HTTPS_PROXY to a proxy that can reach it')
      }
      if (route.bypass !== undefined && proxyBypassesHost(route.bypass, host)) {
        throw unreachable(host, error, '; the proxy ' + route.proxy.url + ' is configured to bypass ' + host)
      }
      const attempt = tunnel(route.proxy)
      try {
        const response = await attempt(input, init)
        proxied = attempt
        return response
      } catch (tunnelError) {
        if (isAbortError(tunnelError)) throw tunnelError
        throw unreachable(host, error, '; the ' + route.proxy.source + ' proxy ' + route.proxy.url + ' could not reach it either: ' + describeTransportError(tunnelError))
      }
    }
  }) as MnemonGitHubFetch
}
