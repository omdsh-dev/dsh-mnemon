import type { MemoryGraphEdge, MemoryGraphNode } from '../contracts.ts'
import type { Point3D, ProjectedNode } from './memory-graph-3d.tsx'
import { graphNodeKey, graphNodeKind } from './memory-graph.tsx'

export type StarStyle = 'nebula' | 'galaxy' | 'neural'
export type StarLinks = 'all' | 'focus' | 'off'

const colors: Record<string, string> = {
  preference: '#ffda87', context: '#80bbff', insight: '#c09cff',
  rule: '#75ebbe', decision: '#ff9969', fact: '#e6efff',
}

export function starColor(node: MemoryGraphNode): string {
  const kind = graphNodeKind(node)
  if (kind === 'space') return '#ffe1a6'
  if (kind === 'entity') return '#8ce4cc'
  const category = node.category?.toLowerCase() ?? ''
  return Object.hasOwn(colors, category) ? colors[category]! : '#e6efff'
}

function sequence(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
}

function spiral(radius: number, arm: number, offset: number): Point3D {
  const angle = arm * Math.PI * 2 / 3 + radius * 0.017 + offset
  const along = radius * Math.sin(angle)
  return { x: radius * Math.cos(angle), y: along * 0.68, z: along * 0.73 }
}

export function starPositions(style: StarStyle, layout: ReadonlyMap<string, Point3D>, nodes: readonly MemoryGraphNode[]) {
  const positions = new Map<string, Point3D>()
  const members = nodes.filter(node => graphNodeKind(node) !== 'space')
    .sort((a, b) => graphNodeKey(a).localeCompare(graphNodeKey(b)))
  const outer = Math.max(1, ...Array.from(layout.values(), p => Math.hypot(p.x, p.y, p.z)))
  const expansion = Math.min(1.85, 248 / outer)
  const random = sequence(3427)
  for (const [i, node] of members.entries()) {
    const id = graphNodeKey(node)
    const point = layout.get(id)!
    if (style === 'galaxy') {
      const radius = 46 + 204 * Math.sqrt((i + 0.35) / members.length)
      const site = spiral(radius, i % 3, (random() - 0.5) * 0.24)
      positions.set(id, { x: site.x, y: site.y + point.y * 0.09, z: site.z + point.z * 0.09 })
    } else {
      const scale = style === 'nebula' ? expansion : 235 / Math.max(outer, 150)
      positions.set(id, { x: point.x * scale, y: point.y * scale, z: point.z * scale })
    }
  }
  for (const node of nodes) {
    if (graphNodeKind(node) !== 'space') continue
    const id = graphNodeKey(node)
    positions.set(id, layout.get(id)!)
  }
  return positions
}

interface Speck extends Point3D { size: number; alpha: number; color: string }

export function starDust(style: StarStyle, positions: ReadonlyMap<string, Point3D>, nodes: readonly MemoryGraphNode[]): Speck[] {
  const dust: Speck[] = []
  const random = sequence(8237)
  const jitter = () => random() + random() + random() - 1.5
  const count = Math.ceil((style === 'neural' ? 380 : 2100) / Math.max(1, nodes.length))
  for (const node of nodes) {
    const point = positions.get(graphNodeKey(node))!
    const color = starColor(node)
    const phase = random() * Math.PI * 2
    for (let i = 0; i < count; i++) {
      const distance = jitter() * (style === 'neural' ? 28 : 62)
      const direction = phase + distance * 0.024 + jitter() * 0.54
      const site = style === 'galaxy' ? spiral(255 * Math.sqrt(random()), i % 3, jitter() * 0.22) : point
      dust.push({
        x: site.x + (style === 'galaxy' ? jitter() * 9 : Math.cos(direction) * distance),
        y: site.y + (style === 'galaxy' ? jitter() * 12 : Math.sin(direction) * distance),
        z: site.z + jitter() * 26,
        color: style === 'galaxy' ? '#accaff' : color,
        size: 0.45 + random() ** 4 * 1.05, alpha: 0.12 + random() ** 2 * 0.42,
      })
    }
  }
  return dust
}

function bloom(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string, alpha: number) {
  const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius)
  gradient.addColorStop(0, color)
  gradient.addColorStop(0.32, color + '55')
  gradient.addColorStop(1, color + '00')
  ctx.fillStyle = gradient
  ctx.globalAlpha = alpha
  ctx.fillRect(x - radius, y - radius, 2 * radius, 2 * radius)
}

type Project = (point: Point3D) => { sx: number; sy: number; scale: number } | undefined

export function paintSky(ctx: CanvasRenderingContext2D, width: number, height: number, dust: readonly Speck[], project: Project, quiet: boolean) {
  ctx.save()
  ctx.fillStyle = '#030711'
  ctx.fillRect(0, 0, width, height)
  const random = sequence(631)
  ctx.fillStyle = '#bcd8ff'
  for (let i = 0; i < Math.min(1200, width * height / 610); i++) {
    ctx.globalAlpha = 0.06 + random() ** 3 * 0.42
    ctx.fillRect(random() * width, random() * height, 1, 1)
  }
  ctx.globalCompositeOperation = 'lighter'
  for (const speck of dust) {
    const p = project(speck)
    if (!p || p.sx < 0 || p.sy < 0 || p.sx > width || p.sy > height) continue
    const size = Math.max(0.52, Math.min(1.8, speck.size * p.scale))
    ctx.fillStyle = quiet ? '#b9cce5' : speck.color
    ctx.globalAlpha = speck.alpha * (quiet ? 0.45 : 1)
    ctx.fillRect(p.sx, p.sy, size, size)
  }
  ctx.restore()
}

export function showLink(edge: MemoryGraphEdge, mode: StarLinks, focus: string | undefined): boolean {
  return mode === 'all' || (mode === 'focus' && focus !== undefined && (edge.sourceId === focus || edge.targetId === focus))
}

export function paintStar(ctx: CanvasRenderingContext2D, item: ProjectedNode, quiet: boolean, highlight: boolean, dim: boolean, style: StarStyle) {
  const { sx, sy, radius, rz, node } = item
  const kind = graphNodeKind(node)
  const color = quiet && !highlight ? '#bbcadb' : starColor(node)
  const r = radius * (highlight ? 0.72 : 0.48)
  const intensity = dim ? 0.32 : Math.min(1, 0.86 - rz / 1100)
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  if (style !== 'neural' && !quiet) bloom(ctx, sx, sy, r * 21, color, 0.13 * intensity)
  bloom(ctx, sx, sy, r * 5.2, color, 0.65 * intensity)
  ctx.globalAlpha = intensity
  ctx.fillStyle = color
  ctx.beginPath()
  ctx.arc(sx, sy, r, 0, 2 * Math.PI)
  ctx.fill()
  ctx.globalCompositeOperation = 'source-over'
  ctx.fillStyle = '#fffdf7'
  ctx.beginPath()
  ctx.arc(sx, sy, r * 0.52, 0, 2 * Math.PI)
  ctx.fill()
  if (highlight || kind !== 'memory') {
    ctx.translate(sx, sy)
    ctx.strokeStyle = color
    ctx.lineWidth = highlight ? 1.6 : 1
    ctx.beginPath()
    const halo = radius + 4
    if (kind === 'space') ctx.roundRect(-halo, -halo * 0.8, 2 * halo, 1.6 * halo, 5)
    else if (kind === 'entity') {
      ctx.moveTo(0, -halo); ctx.lineTo(halo, 0); ctx.lineTo(0, halo); ctx.lineTo(-halo, 0); ctx.closePath()
    } else ctx.arc(0, 0, halo, 0, 2 * Math.PI)
    ctx.stroke()
  }
  ctx.restore()
}
