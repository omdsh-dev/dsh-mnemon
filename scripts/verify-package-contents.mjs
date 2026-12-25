import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { localeExport, readPackageLocales } from './package-locales.mjs'

const result = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
})
if (result.error !== undefined) {
  console.error(result.error.message)
  process.exit(1)
}
if (result.status !== 0) {
  if (result.stderr !== undefined) process.stderr.write(result.stderr)
  process.exit(result.status ?? 1)
}

const parsedPack = JSON.parse(result.stdout)
const pack = Array.isArray(parsedPack) ? parsedPack[0] : Object.values(parsedPack)[0]
const paths = pack.files.map(file => file.path)
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const icon = manifest.icon.replace(/^\.\//u, '')
const iconDirectoryReadmes = icon.split('/').slice(0, -1).map((_, depth, directories) => `${directories.slice(0, depth + 1).join('/')}/README.md`)
const localeAssets = readPackageLocales(fileURLToPath(new URL('../', import.meta.url)), manifest)
const locales = localeAssets.map(asset => asset.path)
const details = [...new Set(localeAssets
  .map(asset => asset.dictionary.meta?.detail)
  .filter(detail => typeof detail === 'string' && detail.trim() !== ''))].sort()
const executables = Object.values(manifest.bin ?? {})
const required = [...executables, ...locales, ...details, 'package.json', 'cordis.patch.yml', 'lib/client.js', icon, ...Object.entries(manifest.exports)
  .filter(([name]) => name !== './package.json' && name !== localeExport)
  .flatMap(([, value]) => [value.default.slice(2), value.types.slice(2)])]

const allowedRootFiles = new Set(['package.json', 'cordis.patch.yml', 'LICENSE', 'README.md', 'README.zh-CN.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md'])
const missing = required.filter(path => !paths.includes(path))
const unexpected = paths.filter(path => !allowedRootFiles.has(path) && path !== icon && !iconDirectoryReadmes.includes(path) && !executables.includes(path) && !locales.includes(path) && !details.includes(path) && !(/^lib\/.+\.(?:js|d\.ts)$/.test(path)))
const clientBundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const hostLeaks = [
  'require("node:', "require('node:", '#region src/host/version-updates.ts', '#region src/host/rpc.ts',
  'https://registry.npmjs.org', 'dsh-mnemon-update-backup-', 'unsupported Source assistance operation',
  'login/device/code', 'login/oauth/access_token', 'api.github.com', 'Ov23liq4i7n8UsylGRfb',
].filter(pattern => clientBundle.includes(pattern))
const dynamicEvalPatterns = [/\bnew\s+Function\b/u, /\bFunction\s*\(/u, /\beval\s*\(/u, /['"]node:vm['"]/u]
const dynamicEvalHits = paths
  .filter(path => /^lib\/.+\.js$/u.test(path))
  .flatMap(path => {
    const source = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
    return dynamicEvalPatterns
      .filter(pattern => pattern.test(source))
      .map(pattern => `${path}: ${String(pattern)}`)
  })
const readmeFiles = ['README.md', 'README.zh-CN.md']
const relativeReadmeImages = readmeFiles.flatMap((path) => {
  const source = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
  const markdownImages = [...source.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+['"][^)]*['"])?\)/g)]
  const htmlImages = [...source.matchAll(/<img\b[^>]*\bsrc=['"]([^'"]+)['"]/gi)]
  return [...markdownImages, ...htmlImages]
    .map(match => match[1])
    .filter(source => !/^https:\/\//.test(source))
    .map(source => `${path}: ${source}`)
})

const maximumUnpackedBytes = 3_800_000

if (missing.length > 0 || unexpected.length > 0 || hostLeaks.length > 0 || dynamicEvalHits.length > 0 || relativeReadmeImages.length > 0 || pack.unpackedSize > maximumUnpackedBytes) {
  if (missing.length > 0) console.error(`Missing package files:\n${missing.map(path => `- ${path}`).join('\n')}`)
  if (unexpected.length > 0) console.error(`Unexpected package files:\n${unexpected.map(path => `- ${path}`).join('\n')}`)
  if (hostLeaks.length > 0) console.error(`Host-only code leaked into lib/client.js:\n${hostLeaks.map(pattern => `- ${pattern}`).join('\n')}`)
  if (dynamicEvalHits.length > 0) console.error(`Disallowed dynamic code evaluation in published JS files:\n${dynamicEvalHits.map(hit => `- ${hit}`).join('\n')}`)
  if (relativeReadmeImages.length > 0) console.error(`README images must use absolute HTTPS URLs so npm can render assets excluded from the package:\n${relativeReadmeImages.map(image => `- ${image}`).join('\n')}`)
  if (pack.unpackedSize > maximumUnpackedBytes) console.error(`Unpacked package is ${pack.unpackedSize} bytes; expected at most ${maximumUnpackedBytes}.`)
  process.exit(1)
}

console.log(`Verified package contents: ${pack.entryCount} files, ${pack.size} packed bytes, ${pack.unpackedSize} unpacked bytes.`)
