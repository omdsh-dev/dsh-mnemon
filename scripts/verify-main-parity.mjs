import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { STARTER_ENHANCEMENT_PACKAGES } from '../src/host/starter-components.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dshBin = process.env.MNEMON_E2E_DSH
  ? resolve(process.env.MNEMON_E2E_DSH)
  : join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const marker = 'PARITY_MNEMON_READY'
const mnekoWakeText = 'Views (#1 Parity Topic — verified single-context catalog).\nYou are awake.'

const expectedMnemonWireOrder = [
  'mnemon_document_create', 'mnemon_document_manage', 'mnemon_document_search', 'mnemon_forget', 'mnemon_link',
  'mnemon_memory_bodies', 'mnemon_memory_body_create', 'mnemon_memory_body_merge', 'mnemon_memory_body_update',
  'mnemon_recall', 'mnemon_related', 'mnemon_remember', 'mnemon_runtime_memory', 'mnemon_status',
  'mnemon_subagent_result', 'mnemon_view_action', 'mnemon_view_route',
]

function runDsh(args, { cwd = root, env = process.env, timeoutMs = 45_000 } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [dshBin, ...args], {
      cwd,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error(`dsh parity check timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.on('error', err => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) resolveRun({ stdout, stderr })
      else reject(new Error([`dsh exited ${code ?? signal}`, stdout.trim(), stderr.trim()].filter(Boolean).join('\n')))
    })
  })
}

// Verify static cordis.patch.yml invariants first
const bundledPatch = await readFile(join(root, 'cordis.patch.yml'), 'utf8')
assert.match(bundledPatch, /- id: mnemon-source-mneko\n\s+name: dsh-mnemon-source-mneko\n\s+disabled: true\b/u, 'Mneko Source must be off by default')
assert.match(bundledPatch, /- id: mneko\n\s+name: dsh-mneko\n\s+disabled: true\b/u, 'cordis.patch.yml must keep dsh-mneko disabled: true by default')

const llmRequests = []
const llmServer = createServer(async (req, res) => {
  let body = ''
  req.setEncoding('utf8')
  for await (const chunk of req) body += chunk
  const parsed = JSON.parse(body)
  llmRequests.push(parsed)
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  const event = value => res.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`)
  event({ type: 'message_start', message: { id: `msg-${llmRequests.length}`, type: 'message', role: 'assistant', model: parsed.model, content: [], usage: { input_tokens: 10, output_tokens: 0 } } })
  event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: marker } })
  event({ type: 'content_block_stop', index: 0 })
  event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } })
  event({ type: 'message_stop' })
  res.end()
})

let mnekoRequests = 0
const mockMnekod = createServer(async (req, res) => {
  mnekoRequests++
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  res.setHeader('content-type', 'application/json')
  if (url.pathname === '/api/v1/health') {
    res.end(JSON.stringify({ ok: true, version: '0.1.0-alpha.1', userId: 'parity-user', managedReadWrite: true }))
    return
  }
  if (url.pathname === '/api/v1/wake') {
    res.end(JSON.stringify({ inject: true, mode: 'session', text: mnekoWakeText, managedReadWrite: true }))
    return
  }
  if (url.pathname === '/api/v1/views') {
    res.end(JSON.stringify({ views: [{ id: 'v1', seq: 1, title: 'Parity Topic', threads: 2 }] }))
    return
  }
  res.end(JSON.stringify({ ok: true }))
})

const tempRoot = await mkdtemp(join(tmpdir(), 'dsh-mnemon-main-parity-'))
const dshHome = join(tempRoot, 'dsh-home')
const storageRoot = join(tempRoot, 'mnemon-data')
const workspaceRoot = join(tempRoot, 'workspace')
const runtimeFile = join(tempRoot, 'mneko-runtime', 'runtime.json')
await Promise.all([mkdir(dshHome), mkdir(storageRoot), mkdir(workspaceRoot), mkdir(dirname(runtimeFile), { recursive: true })])

try {
  await Promise.all([
    new Promise((ok, fail) => { llmServer.once('error', fail); llmServer.listen(0, '127.0.0.1', ok) }),
    new Promise((ok, fail) => { mockMnekod.once('error', fail); mockMnekod.listen(0, '127.0.0.1', ok) }),
  ])
  const llmPort = llmServer.address().port
  const mnekodPort = mockMnekod.address().port
  await writeFile(runtimeFile, JSON.stringify({
    version: '0.1.0-alpha.1',
    url: `http://127.0.0.1:${mnekodPort}`,
    appUrl: `http://127.0.0.1:${mnekodPort}/app/`,
    token: 'parity-test-token',
    userId: 'parity-user',
  }))

  const env = {
    ...process.env,
    HOME: tempRoot,
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: '1',
    DEEPSEEK_API_KEY: 'parity-verification-key',
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${llmPort}`,
    MNEMON_DATA_DIR: storageRoot,
    MNEKO_RUNTIME_FILE: runtimeFile,
  }

  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const extensionSet = new Set(STARTER_ENHANCEMENT_PACKAGES)
  const plugins = Object.keys(manifest.dependencies).filter(name => name.startsWith('dsh-mnemon-') && !extensionSet.has(name))
  await runDsh(['plugin', '--profile', 'headless', 'add', `link:${root}`, ...plugins.map(name => `link:${join(root, 'plugins', name)}`)], { env, timeoutMs: 120_000 })

  const baseOverrides = [
    'subprocess', 'bash-sandbox', 'pwsh-sandbox', 'tool-bash', 'tool-pwsh',
    'permission', 'tool-fs-search', 'ptc-runtime', 'workflow-ptc', 'tool-workflow',
  ].map(id => `- id: ${id}\n  disabled: true\n`).join('')
  const profilePatchPath = join(dshHome, 'profiles', 'headless', 'cordis.patch.yml')

  // 1. Default mode parity (dsh-mneko stays disabled: true by default)
  await writeFile(profilePatchPath, baseOverrides)
  const defaultOut = await runDsh(['--profile', 'headless', 'Verify default-mode parity with main.'], { cwd: workspaceRoot, env })
  assert(defaultOut.stdout.includes(marker), 'Default-mode Headless turn did not complete')
  const defaultReq = llmRequests.find(req => Array.isArray(req.tools) && req.tools.length > 0)
  assert(defaultReq, 'Expected default-mode LLM request with tools')
  const defaultTools = (defaultReq.tools ?? []).map(t => t?.name).filter(Boolean)
  const defaultMnemonTools = defaultTools.filter(name => name.startsWith('mnemon_'))
  const defaultMnekoTools = defaultTools.filter(name => name.startsWith('mneko_'))
  assert.deepEqual(defaultMnemonTools, expectedMnemonWireOrder, 'Default mode Mnemon wire tool order drifted from main')
  assert.deepEqual(defaultMnekoTools, [], 'Default mode must expose zero mneko_* tools while dsh-mneko is disabled')
  const defaultSerialized = JSON.stringify([defaultReq.system, defaultReq.messages])
  assert(!defaultSerialized.includes('## Mneko'), 'Default mode must not include Mneko routing section')
  assert(!defaultSerialized.includes(mnekoWakeText), 'Default mode must not inject Mneko wake')
  assert.equal(mnekoRequests, 0, 'Disabled bridge must not contact Mneko')

  // 2. Companion mode (user enables dsh-mneko): single-context coordination prevents double catalog injection
  llmRequests.length = 0
  await writeFile(profilePatchPath, baseOverrides + `- id: mneko\n  disabled: false\n  config:\n    runtimeFile: ${JSON.stringify(runtimeFile)}\n`)
  const mnekoOut = await runDsh(['--profile', 'headless', 'Verify Mneko single-context turn ownership.'], { cwd: workspaceRoot, env })
  assert(mnekoOut.stdout.includes(marker), 'Mneko-enabled Headless turn did not complete')
  const mnekoReq = llmRequests.find(req => Array.isArray(req.tools) && req.tools.length > 0)
  assert(mnekoReq, 'Expected Mneko-enabled LLM request with tools')
  const mnekoTools = (mnekoReq.tools ?? []).map(t => t?.name).filter(Boolean)
  assert.deepEqual(mnekoTools.filter(name => name.startsWith('mneko_')).sort(), ['mneko_recall', 'mneko_zoom'], 'Mneko mode must expose mneko_zoom and mneko_recall')
  assert.deepEqual(mnekoTools.filter(name => name.startsWith('mnemon_')), [], 'Single-context guard must withhold competing mnemon_* tools when dsh-mneko injects memory')
  const mnekoSerialized = JSON.stringify([mnekoReq.system, mnekoReq.messages])
  assert(mnekoSerialized.includes('## Mneko'), 'Mneko mode must include ## Mneko routing section')
  assert(mnekoSerialized.includes('Parity Topic'), 'Mneko mode must inject Mneko View catalog wake')
  assert(!mnekoSerialized.includes('[MNEMON]'), 'Single-context guard must withhold competing [MNEMON] guided reminder')
  assert(!mnekoSerialized.includes('MNEMON VIEW ROUTES'), 'Single-context guard must withhold competing Mnemon View snapshot')

  assert(mnekoRequests > 0)
  mnekoRequests = 0
  llmRequests.length = 0
  await writeFile(profilePatchPath, baseOverrides + '- id: mneko\n  disabled: true\n')
  const restoredOut = await runDsh(['--profile', 'headless', 'Verify restoring default Mnemon mode.'], { cwd: workspaceRoot, env })
  assert(restoredOut.stdout.includes(marker), 'Restored Headless turn did not complete')
  const restoredReq = llmRequests.find(req => Array.isArray(req.tools) && req.tools.length > 0)
  assert(restoredReq, 'Expected restored-mode LLM request with tools')
  const restoredTools = (restoredReq.tools ?? []).map(t => t?.name).filter(Boolean)
  assert.deepEqual(restoredTools.filter(name => name.startsWith('mnemon_')), expectedMnemonWireOrder, 'Disabling dsh-mneko must restore exact Mnemon wire tool order')
  assert.deepEqual(restoredTools.filter(name => name.startsWith('mneko_')), [], 'Disabling dsh-mneko must remove mneko_* tools')

  assert.equal(mnekoRequests, 0, 'Disabled bridge must not reconnect to Mneko')
  console.log('Mnemon tool parity and Mneko activation and disconnection passed.')
} finally {
  await Promise.all([
    new Promise(done => llmServer.close(done)),
    new Promise(done => mockMnekod.close(done)),
  ])
  await rm(tempRoot, { recursive: true, force: true })
}
