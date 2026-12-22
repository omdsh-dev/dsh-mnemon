export interface SplitSkill {
  frontmatter: string
  body: string
  frontmatterStart: number
  frontmatterEnd: number
}

export function splitFrontmatter(raw: string): SplitSkill | undefined {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0 || raw.slice(0, firstLineEnd).replace(/\r$/u, '') !== '---') return undefined
  const start = firstLineEnd + 1
  let lineStart = start
  while (lineStart <= raw.length) {
    const next = raw.indexOf('\n', lineStart)
    const lineEnd = next < 0 ? raw.length : next
    if (raw.slice(lineStart, lineEnd).replace(/\r$/u, '') === '---') {
      return { frontmatter: raw.slice(start, lineStart), body: raw.slice(next < 0 ? raw.length : next + 1), frontmatterStart: start, frontmatterEnd: lineStart }
    }
    if (next < 0) return undefined
    lineStart = next + 1
  }
  return undefined
}

const TOP_LEVEL_ENTRY = /^([A-Za-z0-9_.-]+)(:[ \t]+)(.+)$/u
const DOUBLE_QUOTED_SCALAR = /^"(?:[^"\\]|\\.)*"(?:[ \t]+#.*)?$/u
const SINGLE_QUOTED_SCALAR = /^'(?:[^']|'')*'(?:[ \t]+#.*)?$/u
const BLOCK_SCALAR_HEADER = /^[|>](?:\d+[+-]?|[+-]\d*)?(?:[ \t]+#.*)?$/u
const YAML_DIRECTIVE_VALUE = /^(?:&[A-Za-z0-9_-]+|\*[A-Za-z0-9_-]+|!!?[A-Za-z0-9_/-]+)(?:[ \t]|$)/u
const YAML_SCALAR_LITERAL = /^(?:true|false|yes|no|on|off|null|~|[+-]?(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+|\.(?:inf|nan)))$/iu
const UNSAFE_PLAIN_START = /^(?:[\[\]{},#&*!|>'"%@`]|[-?:](?:[ \t]|$))/u
const UNSAFE_PLAIN_BODY = /:[ \t]|:$|[ \t]#|[\x00-\x08\x0b-\x1f\x7f]/u
const PROSE_KEYS = new Set(['description', 'whenToUse'])

function isBalancedFlowCollection(value: string): boolean {
  const open = value[0]
  if (open !== '[' && open !== '{') return false
  const stack: string[] = []
  let quote: '"' | '\'' | undefined
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index]!
    if (quote === '"') {
      if (ch === '\\') index += 1
      else if (ch === '"') quote = undefined
      continue
    }
    if (quote === '\'') {
      if (ch === '\'') {
        if (value[index + 1] === '\'') index += 1
        else quote = undefined
      }
      continue
    }
    if (ch === '"' || ch === '\'') {
      let previous = index - 1
      while (previous > 0 && /[ \t]/u.test(value[previous]!)) previous -= 1
      if ('[{,:'.includes(value[previous]!)) quote = ch
      continue
    }
    if (ch === '[' || ch === '{') {
      stack.push(ch === '[' ? ']' : '}')
      continue
    }
    if (ch === ']' || ch === '}') {
      if (stack.pop() !== ch) return false
      if (stack.length === 0) return index === value.length - 1 || /^[ \t]+#/u.test(value.slice(index + 1))
    }
  }
  return false
}

function isSafeYamlLineValue(key: string, value: string): boolean {
  if (DOUBLE_QUOTED_SCALAR.test(value) || SINGLE_QUOTED_SCALAR.test(value)) return true
  if (BLOCK_SCALAR_HEADER.test(value) || isBalancedFlowCollection(value) || YAML_DIRECTIVE_VALUE.test(value)) return true
  if (YAML_SCALAR_LITERAL.test(value)) return true
  if (value === '---' || value === '...') return false
  const plain = PROSE_KEYS.has(key) ? value : value.replace(/(?:^|[ \t])#.*$/u, '').trimEnd()
  return !UNSAFE_PLAIN_START.test(plain) && !UNSAFE_PLAIN_BODY.test(plain)
}

function splitLinesPreservingEndings(text: string): Array<{ line: string; ending: string }> {
  const entries: Array<{ line: string; ending: string }> = []
  let start = 0
  while (start < text.length) {
    const newline = text.indexOf('\n', start)
    if (newline < 0) {
      entries.push({ line: text.slice(start), ending: '' })
      break
    }
    const hasCr = newline > start && text[newline - 1] === '\r'
    entries.push({
      line: text.slice(start, hasCr ? newline - 1 : newline),
      ending: hasCr ? '\r\n' : '\n',
    })
    start = newline + 1
  }
  return entries
}

function hasIndentedContinuation(lines: ReadonlyArray<{ line: string }>, index: number): boolean {
  for (let next = index + 1; next < lines.length; next += 1) {
    const candidate = lines[next]!.line
    if (candidate.trim() === '') continue
    return candidate.startsWith(' ') || candidate.startsWith('\t')
  }
  return false
}

export function repairSkillFrontmatter(raw: string): string {
  const split = splitFrontmatter(raw)
  if (split === undefined) return raw
  const lines = splitLinesPreservingEndings(split.frontmatter)
  let changed = false
  const repaired = lines.map((entry, index) => {
    const match = TOP_LEVEL_ENTRY.exec(entry.line)
    if (match === null || hasIndentedContinuation(lines, index)) return entry.line + entry.ending
    const key = match[1]!
    const separator = match[2]!
    const value = match[3]!.replace(/[ \t]+$/u, '')
    if (value === '' || isSafeYamlLineValue(key, value)) return entry.line + entry.ending
    changed = true
    return `${key}${separator}${JSON.stringify(value)}${entry.ending}`
  })
  if (!changed) return raw
  return raw.slice(0, split.frontmatterStart) + repaired.join('') + raw.slice(split.frontmatterEnd)
}
