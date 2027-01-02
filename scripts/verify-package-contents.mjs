import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localeExport, readPackageLocales } from './package-locales.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const MAXIMUM_UNPACKED_BYTES = 3_800_000

const ALLOWED_ROOT_FILES = new Set(['package.json', 'cordis.patch.yml', 'LICENSE', 'README.md', 'README.zh-CN.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md'])
const HOST_LEAK_PATTERNS = [
  'require("node:', "require('node:", '#region src/host/version-updates.ts', '#region src/host/rpc.ts',
  'https://registry.npmjs.org', 'dsh-mnemon-update-backup-', 'unsupported Source assistance operation',
  'login/device/code', 'login/oauth/access_token', 'api.github.com', 'Ov23liq4i7n8UsylGRfb',
]
const DYNAMIC_EVAL_PATTERNS = [/\bnew\s+Function\b/u, /\bFunction\s*\(/u, /\beval\s*\(/u, /['"]node:vm['"]/u]

export function auditPackageContents({
  projectRoot = root,
  pack,
  manifest = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')),
  maximumUnpackedBytes = MAXIMUM_UNPACKED_BYTES,
}) {
  const paths = pack.files.map(file => file.path)
  const pathSet = new Set(paths)
  const icon = manifest.icon.replace(/^\.\//u, '')
  const iconDirectoryReadmes = new Set(icon.split('/').slice(0, -1).map((_, depth, dirs) => `${dirs.slice(0, depth + 1).join('/')}/README.md`))
  const localeAssets = readPackageLocales(projectRoot, manifest)
  const locales = localeAssets.map(asset => asset.path)
  const details = [...new Set(localeAssets.map(asset => asset.dictionary.meta?.detail).filter(d => typeof d === 'string' && d.trim() !== ''))].sort()
  const executables = Object.values(manifest.bin ?? {})
  const allowedAssets = new Set([...ALLOWED_ROOT_FILES, icon, ...iconDirectoryReadmes, ...executables, ...locales, ...details])
  const required = [
    ...executables, ...locales, ...details, 'package.json', 'cordis.patch.yml', 'lib/client.js', icon,
    ...Object.entries(manifest.exports).filter(([name]) => name !== './package.json' && name !== localeExport).flatMap(([, value]) => [value.default.slice(2), value.types.slice(2)]),
  ]
  const missing = required.filter(path => !pathSet.has(path))
  const unexpected = paths.filter(path => !allowedAssets.has(path) && !/^lib\/.+\.(?:js|d\.ts)$/u.test(path))
  const clientBundle = readFileSync(join(projectRoot, 'lib/client.js'), 'utf8')
  const hostLeaks = HOST_LEAK_PATTERNS.filter(pattern => clientBundle.includes(pattern))
  const dynamicEvalHits = paths.filter(path => /^lib\/.+\.js$/u.test(path)).flatMap(path => {
    const source = path === 'lib/client.js' ? clientBundle : readFileSync(join(projectRoot, path), 'utf8')
    return DYNAMIC_EVAL_PATTERNS.filter(pattern => pattern.test(source)).map(pattern => `${path}: ${String(pattern)}`)
  })
  const relativeReadmeImages = ['README.md', 'README.zh-CN.md'].flatMap(path => {
    const source = readFileSync(join(projectRoot, path), 'utf8')
    return [...source.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+['"][^)]*['"])?\)/gu), ...source.matchAll(/<img\b[^>]*\bsrc=['"]([^'"]+)['"]/giu)]
      .map(match => match[1]).filter(src => !/^https:\/\//u.test(src)).map(src => `${path}: ${src}`)
  })
  const unpackedTooLarge = pack.unpackedSize > maximumUnpackedBytes
  return {
    ok: !missing.length && !unexpected.length && !hostLeaks.length && !dynamicEvalHits.length && !relativeReadmeImages.length && !unpackedTooLarge,
    missing, unexpected, hostLeaks, dynamicEvalHits, relativeReadmeImages, unpackedTooLarge, maximumUnpackedBytes,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' })
  if (result.error !== undefined) { console.error(result.error.message); process.exit(1) }
  if (result.status !== 0) { if (result.stderr !== undefined) process.stderr.write(result.stderr); process.exit(result.status ?? 1) }
  const parsedPack = JSON.parse(result.stdout)
  const pack = Array.isArray(parsedPack) ? parsedPack[0] : Object.values(parsedPack)[0]
  const audit = auditPackageContents({ projectRoot: root, pack })
  if (!audit.ok) {
    if (audit.missing.length) console.error(`Missing package files:\n${audit.missing.map(p => `- ${p}`).join('\n')}`)
    if (audit.unexpected.length) console.error(`Unexpected package files:\n${audit.unexpected.map(p => `- ${p}`).join('\n')}`)
    if (audit.hostLeaks.length) console.error(`Host-only code leaked into lib/client.js:\n${audit.hostLeaks.map(p => `- ${p}`).join('\n')}`)
    if (audit.dynamicEvalHits.length) console.error(`Disallowed dynamic code evaluation in published JS files:\n${audit.dynamicEvalHits.map(h => `- ${h}`).join('\n')}`)
    if (audit.relativeReadmeImages.length) console.error(`README images must use absolute HTTPS URLs so npm can render assets excluded from the package:\n${audit.relativeReadmeImages.map(i => `- ${i}`).join('\n')}`)
    if (audit.unpackedTooLarge) console.error(`Unpacked package is ${pack.unpackedSize} bytes; expected at most ${audit.maximumUnpackedBytes}.`)
    process.exit(1)
  }
  console.log(`Verified package contents: ${pack.entryCount} files, ${pack.size} packed bytes, ${pack.unpackedSize} unpacked bytes.`)
}
