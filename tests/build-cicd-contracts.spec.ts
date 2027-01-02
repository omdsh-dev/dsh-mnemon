import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import YAML from 'yaml'
import tsdownConfigs, {
  clearBuildTransformCaches, clientCssPlugin, cssModuleTagId, hasStandardDecorators, memorySpacesSettingsLocalesPlugin,
  portableRelativePath, presentationNamespace, pruneSettingsLocales, readSettingsLocaleKeys, standardDecoratorsPlugin,
} from '../tsdown.config.ts'
import vitestConfig from '../vitest.config.ts'
import { collectDeclarationAliases, collectPublicTypeEntryPoints, linkBundleDeclarations, rewriteDeclarationAliases } from '../scripts/link-bundle-declarations.mjs'
import { diffOutputHashes, outputHashes } from '../scripts/verify-deterministic-build.mjs'
import { documentLinks } from '../scripts/verify-docs.mjs'
import { auditPackageContents } from '../scripts/verify-package-contents.mjs'
import { readTsconfigPaths, resolveWorkspacePackageRoot, toViteAliases } from '../scripts/workspace-paths.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempDirs: string[] = []
const makeTempDir = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d }
const hookOf = <T>(h: T | { handler: T } | undefined): T => (typeof h === 'function' ? h : (h as { handler: T }).handler)
function writeTree(base: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) { const full = join(base, rel); mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, content) }
}

afterEach(() => { clearBuildTransformCaches(); for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('workspace path aliases and tsdown build plugins', () => {
  it('keeps tsconfig.json paths and vitest aliases 1-to-1, rejects wildcards, and resolves relocated package roots', () => {
    const paths = readTsconfigPaths(join(ROOT, 'tsconfig.json'))
    expect(paths.size).toBeGreaterThanOrEqual(36)
    const aliases = vitestConfig.resolve?.alias as Array<{ find: RegExp | string; replacement: string }>
    expect(aliases).toHaveLength(paths.size)
    for (const [specifier, target] of paths.entries()) {
      expect(() => statSync(target), specifier).not.toThrow()
      const matches = aliases.filter(a => (a.find instanceof RegExp ? a.find.test(specifier) : a.find === specifier))
      expect(matches).toHaveLength(1)
      expect(matches[0]?.replacement).toBe(target)
    }
    const bareRuntime = aliases.find(a => a.find instanceof RegExp && a.find.test('dsh-mnemon-source-runtime'))
    expect(bareRuntime?.find instanceof RegExp && bareRuntime.find.test('dsh-mnemon-source-runtime/contracts')).toBe(false)

    const dir = makeTempDir('mnemon-ws-paths-')
    writeTree(dir, {
      'wild.json': JSON.stringify({ compilerOptions: { paths: { 'dsh-mnemon/*': ['./src/*'] } } }),
      'multi.json': JSON.stringify({ compilerOptions: { paths: { 'dsh-mnemon/client': ['./a.ts', './b.ts'] } } }),
      'vendor/custom-spaces/package.json': JSON.stringify({ name: 'dsh-mnemon-source-memory-spaces' }),
      'vendor/custom-spaces/src/client.ts': 'export {}\n',
      'custom.json': JSON.stringify({ compilerOptions: { paths: { 'dsh-mnemon-source-memory-spaces/client': ['./vendor/custom-spaces/src/client.ts'] } } }),
    })
    expect(() => readTsconfigPaths(join(dir, 'wild.json'))).toThrow(/Wildcard tsconfig path alias/)
    expect(() => readTsconfigPaths(join(dir, 'multi.json'))).toThrow(/Expected one exact target path/)
    const customPaths = readTsconfigPaths(join(dir, 'custom.json'))
    expect(resolveWorkspacePackageRoot('dsh-mnemon-source-memory-spaces', customPaths)).toBe(join(dir, 'vendor/custom-spaces'))
    expect(toViteAliases(customPaths)).toHaveLength(1)
    expect(resolveWorkspacePackageRoot('unmapped-pkg', new Map(), () => join(dir, 'fallback/package.json'))).toBe(join(dir, 'fallback'))
  })

  it('pins client NODE_ENV, lowers standard decorators in .ts and .tsx, and normalizes CSS module namespaces', () => {
    expect(tsdownConfigs[1]?.define?.['process.env.NODE_ENV']).toBe('"production"')
    expect(hasStandardDecorators('/** @param x */ export const s = "@deepseek-ai/cordis"\n')).toBe(false)
    expect(hasStandardDecorators('const D = () => () => {}\nclass C { @D() m() {} }\n')).toBe(true)

    const transform = hookOf(standardDecoratorsPlugin().transform) as (code: string, id: string) => { code: string; map: null } | null
    const tsCode = 'const Ep = (_n: string) => (_t: unknown, _c: ClassMethodDecoratorContext) => {}\nexport class Svc { @Ep("ping") ping() { return "pong" } }\n'
    const loweredTs = transform.call({}, tsCode, '/ws/src/host/extra-rpc.ts')
    expect(loweredTs?.code).toContain('__esDecorate'); expect(loweredTs?.code).not.toContain('@Ep')
    for (const [code, id] of [['/** @returns ok */\nimport "@scope/pkg"\nexport const ok = 1\n', '/ws/src/plain.ts'], [tsCode, '/ws/node_modules/p/index.ts'], [tsCode, '/ws/src/t.d.ts']] as const) expect(transform.call({}, code, id)).toBeNull()
    const loweredTsx = transform.call({}, 'const D = () => (_t: unknown, _c: ClassDecoratorContext) => {}\n@D()\nexport class B { render() { return <div className="b">Hi</div> } }\n', '/ws/src/client/Banner.tsx')
    expect(loweredTsx?.code).toContain('__esDecorate'); expect(loweredTsx?.code).toContain('react/jsx-runtime'); expect(loweredTsx?.code).not.toContain('<div')

    for (const [input, out] of [
      ['plugins/dsh-mnemon-source-runtime/presentation/page.module.css', 'src/client/MnemonView.module.css'],
      ['plugins/dsh-mnemon-source-runtime/presentation/sidebar.module.css', 'src/client/MnemonSidebarView.module.css'],
      ['src/client/Card.module.css', 'src/client/Card.module.css'],
      ['../../../.pnpm/dsh-mnemon-source-custom@1.0.0/node_modules/dsh-mnemon-source-custom/presentation/card.module.css', 'dsh-mnemon-source-custom/presentation/card.module.css'],
    ] as const) expect(presentationNamespace(input)).toBe(out)
    expect(cssModuleTagId('plugins/dsh-mnemon-source-skills/presentation/page.module.css')).toBe('dsh-mnemon-source-skills/presentation/page.module.css')
    expect(cssModuleTagId('src/client/MnemonView.module.css')).toBe('dsh-mnemon/src/client/MnemonView.module.css')
    expect(portableRelativePath('/a/b', '/a/b/src/index.ts')).toBe('src/index.ts')
  })

  it('invalidates CSS and decoupled settings-locales caches on same-size, same-mtime edits', async () => {
    const dir = makeTempDir('mnemon-plugin-caches-'), fixed = new Date('2026-06-01T00:00:00.000Z')
    const cssFile = join(dir, 'src/client/View.module.css')
    const pkgRoot = join(dir, 'vendor/spaces-pkg'), keysPath = join(pkgRoot, 'src/client/settings-locale-keys.ts'), localesPath = join(pkgRoot, 'presentation/locales.json')
    writeTree(dir, {
      'src/client/View.module.css': '.alpha { color: #111111; }\n',
      'vendor/spaces-pkg/src/client/settings-locales.ts': 'export const settingsLocales = {}\n',
      'vendor/spaces-pkg/src/client/settings-locale-keys.ts': 'export const MEMORY_SPACES_SETTINGS_LOCALE_KEYS = (["config.alpha", "config.alpha"] as const) satisfies readonly string[]\n',
      'vendor/spaces-pkg/presentation/locales.json': JSON.stringify({ en: { 'config.alpha': 'AlphaV1', 'page.drop': 'X' }, zh: { 'config.alpha': 'A1', 'page.drop': 'X' } }),
    })
    for (const f of [cssFile, keysPath, localesPath]) utimesSync(f, fixed, fixed)

    const cssPlugin = clientCssPlugin(false, { projectRoot: dir })
    const cssVid = (hookOf(cssPlugin.resolveId) as (s: string, i?: string) => string | null).call({}, './View.module.css?used', `${join(dir, 'src/client/View.tsx')}?v=1`)!
    const cssLoad = hookOf(cssPlugin.load) as (id: string) => Promise<string | null>
    expect(await cssLoad.call({ addWatchFile: () => {} }, cssVid)).toContain('"alpha":')
    writeFileSync(cssFile, '.bravo { color: #222222; }\n'); utimesSync(cssFile, fixed, fixed)
    expect(await cssLoad.call({ addWatchFile: () => {} }, cssVid)).toContain('"bravo":')

    const locPlugin = memorySpacesSettingsLocalesPlugin({ packageRoot: pkgRoot, localesPath })
    const locResolve = hookOf(locPlugin.resolveId) as (s: string, i?: string) => string | null
    const locLoad = hookOf(locPlugin.load) as (id: string) => Promise<string | null>
    expect(locResolve.call({}, './settings-locales.ts', join(dir, 'other/src/client/index.ts'))).toBeNull()
    const locVid = locResolve.call({}, './settings-locales.ts', join(pkgRoot, 'src/client/settings.tsx'))!
    const first = await locLoad.call({ addWatchFile: () => {} }, locVid)
    expect(first).toContain('"AlphaV1"')
    expect(first).not.toContain('page.drop')
    writeFileSync(localesPath, JSON.stringify({ en: { 'config.alpha': 'AlphaV2', 'page.drop': 'X' }, zh: { 'config.alpha': 'A2', 'page.drop': 'X' } }))
    utimesSync(localesPath, fixed, fixed)
    expect(await locLoad.call({ addWatchFile: () => {} }, locVid)).toContain('"AlphaV2"')
    expect(readSettingsLocaleKeys(keysPath, readFileSync(keysPath, 'utf8'))).toEqual(['config.alpha', 'config.alpha'])
    expect(() => pruneSettingsLocales({ en: {} }, ['config.missing'])).toThrow(/Missing memory-spaces settings locale key: en\.config\.missing/)
  })
})

describe('declaration linking, self-healing incremental types, and verification scripts', () => {
  it('scopes tsconfig.types.json, links and prunes declarations, and self-heals deleted transitive .d.ts files', () => {
    const typesCfg = JSON.parse(readFileSync(join(ROOT, 'tsconfig.types.json'), 'utf8')) as { compilerOptions: Record<string, unknown>; include: string[] }
    expect(typesCfg.compilerOptions).toMatchObject({ incremental: true, outDir: '.tmp/types', tsBuildInfoFile: '.tmp/tsconfig.types.tsbuildinfo' })
    expect(typesCfg.include.some(p => p.startsWith('plugins/'))).toBe(false)
    for (const entry of [...Object.values(tsdownConfigs[0]?.entry as Record<string, string>), ...Object.values(tsdownConfigs[1]?.entry as Record<string, string>)]) {
      expect(typesCfg.include).toContain(entry)
    }

    const dir = makeTempDir('mnemon-decls-'), srcTypes = join(dir, '.tmp/types'), outTypes = join(dir, 'lib/types')
    const manifest = { name: 'dsh-mnemon', types: 'lib/types/src/index.d.ts', exports: { '.': { types: './lib/types/src/index.d.ts', default: './lib/index.js' }, './contracts': { types: './lib/types/src/core/contracts/index.d.ts', default: './lib/contracts.js' }, './extension-sdk': { types: './lib/types/src/sdk/index.d.ts', default: './lib/extension-sdk.js' } } }
    writeTree(dir, {
      '.tmp/types/src/core/contracts/index.d.ts': 'export interface MemoryContract { id: string }\n',
      '.tmp/types/src/sdk/index.d.ts': "import type { MemoryContract } from 'dsh-mnemon/contracts';\nexport type Dyn = import('dsh-mnemon/contracts').MemoryContract;\nexport declare const load: () => ReturnType<typeof import('dsh-mnemon/contracts')>;\nexport type { MemoryContract };\n",
      '.tmp/types/src/index.d.ts': "export type { MemoryContract } from 'dsh-mnemon/extension-sdk';\n",
      '.tmp/types/src/private/unused.d.ts': 'export interface SecretInternal {}\n',
      'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { 'dsh-mnemon/contracts': ['./src/core/contracts/index.ts'], 'dsh-mnemon/extension-sdk': ['./src/sdk/index.ts'] } } }),
      'package.json': JSON.stringify(manifest),
    })

    expect(collectPublicTypeEntryPoints(manifest)).toHaveLength(4)
    const opts = { root: dir, typesConfigPath: join(dir, 'none.json'), sourceTypesRoot: srcTypes, outputTypesRoot: outTypes, selfHealIncremental: false }
    expect(linkBundleDeclarations(opts).retainedFiles).toEqual(['src/core/contracts/index.d.ts', 'src/index.d.ts', 'src/sdk/index.d.ts'])
    expect(readFileSync(join(outTypes, 'src/sdk/index.d.ts'), 'utf8')).toContain('"../core/contracts/index.js"')
    expect(() => statSync(join(outTypes, 'src/private/unused.d.ts'))).toThrow()
    expect(readFileSync(join(srcTypes, 'src/private/unused.d.ts'), 'utf8')).toContain('SecretInternal')
    expect(rewriteDeclarationAliases(join(srcTypes, 'src/p.d.ts'), 'export type X = 1;\n', collectDeclarationAliases({ 'dsh-mnemon/contracts': ['./src/core/contracts/index.ts'] }, srcTypes))).toBe('export type X = 1;\n')

    writeFileSync(join(srcTypes, 'src/index.d.ts'), "export type { Missing } from './absent.js';\n")
    expect(() => linkBundleDeclarations(opts)).toThrow(/Missing public type dependency/)

    const healDir = makeTempDir('mnemon-self-heal-')
    writeTree(healDir, {
      'src/nested/transitive.ts': 'export interface TransitiveContract { readonly ok: boolean }\n',
      'src/index.ts': "export type { TransitiveContract } from './nested/transitive.ts'\n",
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, allowImportingTsExtensions: true, noEmit: true, paths: {} } }),
      'tsconfig.types.json': JSON.stringify({ extends: './tsconfig.json', compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, incremental: true, rootDir: '.', outDir: '.tmp/types', tsBuildInfoFile: '.tmp/tsconfig.types.tsbuildinfo', allowImportingTsExtensions: false, rewriteRelativeImportExtensions: true, types: [] }, include: ['src/index.ts'] }),
      'package.json': JSON.stringify({ name: 'fixture', type: 'module', types: 'lib/types/src/index.d.ts', exports: { '.': { types: './lib/types/src/index.d.ts', default: './lib/index.js' } } }),
    })
    expect(linkBundleDeclarations({ root: healDir, selfHealIncremental: true }).retainedFiles).toEqual(['src/index.d.ts', 'src/nested/transitive.d.ts'])
    rmSync(join(healDir, '.tmp/types/src/nested/transitive.d.ts'), { force: true })
    expect(() => linkBundleDeclarations({ root: healDir, selfHealIncremental: false })).toThrow(/Missing public type dependency/)
    expect(linkBundleDeclarations({ root: healDir, selfHealIncremental: true }).retainedFiles).toEqual(['src/index.d.ts', 'src/nested/transitive.d.ts'])
  })

  it('verifies outputHashes, auditPackageContents, and documentLinks line numbers', async () => {
    const dir = makeTempDir('mnemon-verify-'), pkg = join(dir, 'pkg')
    const manifest = { name: 'dsh-mnemon', type: 'module', icon: './docs/assets/icon.svg', exports: { '.': { default: './lib/index.js', types: './lib/types/index.d.ts' }, './locale/*.json': './locale/*.json', './package.json': './package.json' } }
    writeTree(dir, {
      'a/i.js': '1', 'a/n/t.d.ts': 'number', 'b/i.js': '1', 'b/n/t.d.ts': 'string',
      'pkg/locale/en.json': JSON.stringify({ meta: { title: 'M', description: 'D' } }),
      'pkg/docs/assets/icon.svg': '<svg/>', 'pkg/cordis.patch.yml': 'plugins: []\n',
      'pkg/lib/index.js': 'export const ok = true\n', 'pkg/lib/types/index.d.ts': 'export declare const ok: boolean\n',
      'pkg/lib/client.js': 'window.__ModuleLoader__.load({ id: "dsh-mnemon", factory: () => ({}) })\n',
      'pkg/README.md': '![A](https://raw.githubusercontent.com/omdsh-dev/dsh-mnemon/main/docs/assets/a.png)\n',
      'pkg/README.zh-CN.md': '![A](https://raw.githubusercontent.com/omdsh-dev/dsh-mnemon/main/docs/assets/a.png)\n',
      'pkg/package.json': JSON.stringify(manifest),
    })
    const [ha, hb] = await Promise.all([outputHashes(join(dir, 'a')), outputHashes(join(dir, 'b'))])
    expect(diffOutputHashes(ha, ha).changed).toEqual([])
    expect(diffOutputHashes(ha, hb).changed).toEqual(['n/t.d.ts'])

    const files = ['package.json', 'cordis.patch.yml', 'README.md', 'README.zh-CN.md', 'docs/assets/icon.svg', 'locale/en.json', 'lib/index.js', 'lib/types/index.d.ts', 'lib/client.js'].map(path => ({ path }))
    expect(auditPackageContents({ projectRoot: pkg, manifest, pack: { files, unpackedSize: 1024 } }).ok).toBe(true)

    writeTree(pkg, { 'lib/client.js': 'require("node:fs"); eval("1+1")\n', 'README.md': '![Rel](./docs/assets/a.png)\n' })
    const bad = auditPackageContents({ projectRoot: pkg, manifest, pack: { files: [...files, { path: 'src/leaked.ts' }], unpackedSize: 50_000 }, maximumUnpackedBytes: 10_000 })
    expect(bad).toMatchObject({ ok: false, unexpected: ['src/leaked.ts'], relativeReadmeImages: ['README.md: ./docs/assets/a.png'], unpackedTooLarge: true })
    expect(bad.hostLeaks).toContain('require("node:')
    expect(bad.dynamicEvalHits.some(h => h.startsWith('lib/client.js:'))).toBe(true)

    expect(documentLinks('# H\n[a](./1.md)\n```\n[skip](./f.md)\n```\ntext [b](./2.md) <img src="./3.png">\n[r]: ./4.md')).toEqual(
      expect.arrayContaining([{ url: './1.md', line: 2 }, { url: './2.md', line: 6 }, { url: './3.png', line: 6 }, { url: './4.md', line: 7 }]),
    )
  })
})

describe('GitHub Actions CI/CD and governance workflow invariants', () => {
  interface WorkflowStep { name?: string; id?: string; uses?: string; shell?: string; run?: string; with?: Record<string, unknown> }
  interface WorkflowDoc { concurrency?: { group?: string; 'cancel-in-progress'?: boolean | string }; permissions?: Record<string, string>; jobs: Record<string, { name: string; 'timeout-minutes'?: number; steps: WorkflowStep[] }> }
  const readWf = (file: string) => YAML.parse(readFileSync(join(ROOT, '.github/workflows', file), 'utf8')) as WorkflowDoc

  it('preserves job IDs, display names, timeouts, main push protection, pnpm store caching, and Windows pwsh guards', () => {
    const expected: Record<string, Record<string, string>> = {
      'ci.yml': {
        'verify-windows-workspace': 'Verify Windows workspace paths (Node ${{ matrix.node }})',
        'verify-source': 'Verify source (Node 22.19)',
        'verify-installed-dsh': 'Verify on installed DSH ${{ matrix.dsh }} (Node ${{ matrix.node }})',
        'verify-artifacts': 'Verify packed plugins on DSH ${{ matrix.dsh }} (Node 24)',
      },
      'publish.yml': { prepare: 'Freeze, verify, upgrade and pack', publish: 'Approve, publish, verify and upgrade', release: 'Create GitHub release last' },
      'pr-contribution-rules.yml': { enforce: '校验 PR 贡献信息 / Validate PR contribution evidence' },
      'issue-dedup.yml': { dedup: '关闭重复 Issue / Close duplicate issues' },
      'issue-template-enforcer.yml': { enforce: '提示缺失的 Issue 信息 / Request missing issue information' },
      'reject-docs-pr.yml': { reject: '关闭外部仅文档 PR / Close external documentation-only PRs' },
    }
    for (const [file, jobs] of Object.entries(expected)) {
      const doc = readWf(file)
      expect(doc.permissions && doc.concurrency?.group, file).toBeTruthy()
      expect(Object.keys(doc.jobs).sort()).toEqual(Object.keys(jobs).sort())
      for (const [id, job] of Object.entries(doc.jobs)) { expect(job.name).toBe(jobs[id]); expect(job['timeout-minutes']).toBeGreaterThan(0) }
    }

    const ci = readWf('ci.yml')
    expect(ci.concurrency).toEqual({ group: '${{ github.workflow }}-${{ github.event.pull_request.number || github.sha }}', 'cancel-in-progress': "${{ github.event_name == 'pull_request' }}" })
    for (const job of Object.values(ci.jobs)) {
      expect(String(job.steps.find(s => s.uses === 'actions/cache@v4')?.with?.key)).toContain("hashFiles('pnpm-lock.yaml')")
      expect(job.steps.find(s => s.id === 'pnpm-cache')?.run).toContain("tr -d '\\r'")
      expect(job.steps.find(s => s.run?.includes('pnpm install'))?.run).toContain('--prefer-offline')
    }
    const pwshSteps = ci.jobs['verify-windows-workspace']!.steps.filter(s => (s.run?.trim().split('\n').length ?? 0) > 1 && s.shell !== 'bash')
    expect(pwshSteps.length).toBeGreaterThanOrEqual(2)
    for (const step of pwshSteps) {
      expect(step.shell).toBe('pwsh')
      expect(step.run).toContain("$ErrorActionPreference = 'Stop'")
      expect(step.run).toContain('if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }')
      expect(step.run).not.toContain('$PSNativeCommandUseErrorActionPreference')
      expect(step.run).not.toContain('&&')
    }
    const publish = readWf('publish.yml')
    for (const id of ['prepare', 'publish']) expect(publish.jobs[id]!.steps.find(s => s.uses === 'actions/cache@v4')).toBeDefined()
  })

  it('strips boolean NOT and fetches live issue title in issue-dedup.yml, and skips closed PRs in reject-docs-pr.yml', async () => {
    const AsyncFn = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...c: unknown[]) => Promise<void>
    const runDedup = new AsyncFn('context', 'github', 'core', String(readWf('issue-dedup.yml').jobs.dedup!.steps[0]!.with?.script))
    const queries: string[] = [], createComment = vi.fn(async () => ({})), updateIssue = vi.fn(async () => ({}))
    const callDedup = (payloadTitle: string, liveState: string, liveTitle: string, items: unknown[] = []) => runDedup(
      { repo: { owner: 'omdsh-dev', repo: 'dsh-mnemon' }, payload: { issue: { number: 42, title: payloadTitle } } },
      { rest: { issues: { get: async () => ({ data: { number: 42, state: liveState, title: liveTitle } }), createComment, addLabels: async () => ({}), update: updateIssue }, search: { issuesAndPullRequests: async ({ q }: { q: string }) => { queries.push(q); return { data: { items } } } } } },
      { warning: () => {} },
    )
    await callDedup('Memory Space NOT saving after restart', 'open', 'Memory Space NOT saving after restart')
    expect(queries[0]).not.toMatch(/\bNOT\b/i)
    expect(queries[0]).toContain('memory space saving after restart')
    queries.length = 0
    await callDedup('Closed duplicate', 'closed', 'Closed duplicate')
    expect(queries).toHaveLength(0)
    await callDedup('wip', 'open', 'Updated live crash report on startup', [{ number: 10, title: 'Updated live crash report on startup', html_url: 'https://github.com/omdsh-dev/dsh-mnemon/issues/10' }])
    expect(queries[0]).toContain('updated live crash report startup')
    expect(updateIssue).toHaveBeenCalledWith(expect.objectContaining({ issue_number: 42, state: 'closed' }))

    const runReject = new AsyncFn('context', 'github', 'core', String(readWf('reject-docs-pr.yml').jobs.reject!.steps[0]!.with?.script))
    const prComment = vi.fn(async () => ({})), prClose = vi.fn(async () => ({})), setFailed = vi.fn()
    await runReject(
      { repo: { owner: 'omdsh-dev', repo: 'dsh-mnemon' }, payload: { pull_request: { number: 99, title: 'docs: typo', user: { login: 'u' } } } },
      { rest: { pulls: { get: async () => ({ data: { number: 99, state: 'closed', draft: false, title: 'docs: typo', user: { login: 'u' } } }) }, repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: 'read' } }) }, issues: { createComment: prComment, update: prClose } } },
      { info: () => {}, setFailed },
    )
    expect(prComment).not.toHaveBeenCalled(); expect(prClose).not.toHaveBeenCalled(); expect(setFailed).not.toHaveBeenCalled()
  })
})
