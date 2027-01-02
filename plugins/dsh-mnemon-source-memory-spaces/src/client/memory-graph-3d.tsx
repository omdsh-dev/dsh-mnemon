import { css, MnemonTooltip, useT } from './presentation.ts'
import type { JSX } from 'react'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { type MemoryGraphEdge, type MemoryGraphNode, type MemoryGraphSnapshot } from '../contracts.ts'
import { short } from 'dsh-mnemon/client'
import { graphNodeKey, graphNodeKind, type MemoryGraphProps } from './memory-graph.tsx'
import { paintSky, paintStar, showLink, starDust, starPositions, type StarLinks, type StarStyle } from './star-map.ts'
import { paintMeteors, useStarMotion } from './star-motion.ts'
import { createHorizon, coreRadius, paintPlanet, rotateOrbit } from './star-core.ts'

export interface Point3D {
  x: number
  y: number
  z: number
}

export interface Camera3D {
  yaw: number
  pitch: number
  distance: number
}

export interface ProjectedNode {
  id: string
  node: MemoryGraphNode
  sx: number
  sy: number
  rz: number
  scale: number
  radius: number
}

const DEFAULT_CAMERA: Camera3D = { yaw: 0.42, pitch: 0.24, distance: 960 }
type StarCore = 'planet' | 'blackHole' | 'lens'
const GALAXY_MINUTES = { min: 2, max: 30, initial: 6 } as const
const MAX_VISIBLE_NODES = 60
const MAX_VISIBLE_EDGES = 240
const FOCAL_LENGTH = 820
const SPHERE_RADIUS = 310
const CATEGORY_ORDER = ['space', 'entity', 'preference', 'decision', 'fact', 'insight', 'context', 'general'] as const
const PROVIDER_COLORS: Record<string, string> = {
  'mnemon-native': '#64748b',
  openviking: '#3b82d0',
  honcho: '#c44fcf',
  mem0: '#8b5cf6',
  hindsight: '#0891b2',
  holographic: '#6366d9',
  retaindb: '#d08a28',
  byterover: '#0f9a83',
  supermemory: '#df4d72',
}
const CATEGORY_COLORS: Record<string, string> = {
  decision: '#ef8354',
  preference: '#a879e1',
  fact: '#4d7cfe',
  insight: '#19a77d',
  context: '#d8a624',
  entity: '#2b9db9',
  general: '#8290a8',
}
const EDGE_COLORS: Record<string, string> = {
  scope: '#708199',
  temporal: '#87909f',
  semantic: '#4d7cfe',
  causal: '#f07667',
  entity: '#25b383',
}
const EDGE_PRIORITY: Record<string, number> = { entity: 0, causal: 1, semantic: 2, temporal: 3, scope: 4 }

function hashString(value: string): number {
  let h = 2166136261
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function resolveColor(node: MemoryGraphNode): string {
  const kind = graphNodeKind(node)
  if (kind === 'space') return PROVIDER_COLORS[node.memoryProviderId ?? ''] ?? '#64748b'
  if (kind === 'entity') return '#2b9db9'
  return CATEGORY_COLORS[(node.category ?? 'general').toLowerCase()] ?? (node.color || '#8290a8')
}

function sliceVisibleGraph(graph: MemoryGraphSnapshot, selectedId: string | undefined): {
  nodes: MemoryGraphNode[]
  edges: MemoryGraphEdge[]
  neighborIds: Set<string>
} {
  const degree = new Map<string, number>()
  for (const edge of graph.edges) {
    degree.set(edge.sourceId, (degree.get(edge.sourceId) ?? 0) + 1)
    degree.set(edge.targetId, (degree.get(edge.targetId) ?? 0) + 1)
  }
  const directNeighbors = new Set<string>()
  if (selectedId !== undefined) {
    for (const edge of graph.edges) {
      if (edge.sourceId === selectedId) directNeighbors.add(edge.targetId)
      else if (edge.targetId === selectedId) directNeighbors.add(edge.sourceId)
    }
  }
  const score = (node: MemoryGraphNode): number => {
    const id = graphNodeKey(node)
    const kind = graphNodeKind(node)
    if (id === selectedId) return 10_000
    if (kind === 'space') return 5_000 + (degree.get(id) ?? 0)
    if (directNeighbors.has(id)) return 2_000 + (degree.get(id) ?? 0)
    return (kind === 'entity' ? 100 : 0) + (degree.get(id) ?? 0) * 10 + (node.importance ?? 3)
  }
  const nodes = [...graph.nodes]
    .sort((a, b) => score(b) - score(a) || graphNodeKey(a).localeCompare(graphNodeKey(b)))
    .slice(0, MAX_VISIBLE_NODES)
  const visibleSet = new Set(nodes.map(graphNodeKey))
  const edges = graph.edges
    .filter(edge => edge.sourceId !== edge.targetId && visibleSet.has(edge.sourceId) && visibleSet.has(edge.targetId))
    .sort((a, b) => (EDGE_PRIORITY[a.type ?? ''] ?? 9) - (EDGE_PRIORITY[b.type ?? ''] ?? 9))
    .slice(0, MAX_VISIBLE_EDGES)
  return { nodes, edges, neighborIds: directNeighbors }
}

export function compute3DLayout(nodes: readonly MemoryGraphNode[], edges: readonly MemoryGraphEdge[]): Map<string, Point3D> {
  const positions = new Map<string, Point3D>()
  if (nodes.length === 0) return positions

  const ids = nodes.map(graphNodeKey)
  const indexById = new Map(ids.map((id, idx) => [id, idx]))
  const categoryAnchors = new Map<string, Point3D>()
  CATEGORY_ORDER.forEach((cat, idx) => {
    const phi = Math.acos(1 - (2 * (idx + 0.5)) / CATEGORY_ORDER.length)
    const theta = Math.PI * (1 + Math.sqrt(5)) * idx
    const r = cat === 'space' ? 0 : 175
    categoryAnchors.set(cat, {
      x: r * Math.sin(phi) * Math.cos(theta),
      y: r * Math.sin(phi) * Math.sin(theta) * 0.78,
      z: r * Math.cos(phi),
    })
  })

  const spaces = nodes.filter(node => graphNodeKind(node) === 'space')
  const coords = nodes.map((node, i): Point3D => {
    const id = ids[i]!
    const kind = graphNodeKind(node)
    if (kind === 'space') {
      if (spaces.length === 1) return { x: 0, y: 0, z: 0 }
      const sIdx = spaces.indexOf(node)
      const angle = (sIdx / spaces.length) * Math.PI * 2
      return { x: Math.cos(angle) * 95, y: ((sIdx % 2) * 2 - 1) * 28, z: Math.sin(angle) * 95 }
    }
    const catKey = kind === 'entity' ? 'entity' : (node.category ?? 'general').toLowerCase()
    const anchor = categoryAnchors.get(catKey) ?? categoryAnchors.get('general')!
    const h = hashString(id)
    const u = ((h & 0xff) / 255) * 2 - 1
    const v = (((h >>> 8) & 0xff) / 255) * 2 - 1
    const w = (((h >>> 16) & 0xff) / 255) * 2 - 1
    return {
      x: anchor.x + u * 86,
      y: anchor.y + v * 72,
      z: anchor.z + w * 86,
    }
  })

  const velocities: Point3D[] = coords.map(() => ({ x: 0, y: 0, z: 0 }))
  const linkPairs = edges.flatMap(edge => {
    const s = indexById.get(edge.sourceId)
    const t = indexById.get(edge.targetId)
    if (s === undefined || t === undefined) return []
    const rest = edge.type === 'scope' ? 145 : edge.type === 'entity' ? 105 : 120
    return [{ s, t, rest }]
  })

  const iterations = Math.min(64, Math.max(24, Math.round(90 - nodes.length * 0.6)))
  const singleSpaceHub = spaces.length === 1 ? indexById.get(graphNodeKey(spaces[0]!)) : undefined

  for (let step = 0; step < iterations; step++) {
    const cooling = 1 - step / (iterations + 6)
    const forces: Point3D[] = coords.map(p => ({ x: -p.x * 0.018, y: -p.y * 0.018, z: -p.z * 0.018 }))

    for (let i = 0; i < coords.length; i++) {
      const a = coords[i]!
      for (let j = i + 1; j < coords.length; j++) {
        const b = coords[j]!
        const dx = a.x - b.x
        const dy = a.y - b.y
        const dz = a.z - b.z
        const distSq = dx * dx + dy * dy + dz * dz + 16
        const dist = Math.sqrt(distSq)
        const repulse = Math.min(28, 3600 / distSq) / dist
        const fx = dx * repulse
        const fy = dy * repulse
        const fz = dz * repulse
        forces[i]!.x += fx
        forces[i]!.y += fy
        forces[i]!.z += fz
        forces[j]!.x -= fx
        forces[j]!.y -= fy
        forces[j]!.z -= fz
      }
    }

    for (const link of linkPairs) {
      const a = coords[link.s]!
      const b = coords[link.t]!
      const dx = b.x - a.x
      const dy = b.y - a.y
      const dz = b.z - a.z
      const dist = Math.hypot(dx, dy, dz) || 1
      const stretch = (dist - link.rest) * 0.065
      const fx = (dx / dist) * stretch
      const fy = (dy / dist) * stretch
      const fz = (dz / dist) * stretch
      forces[link.s]!.x += fx
      forces[link.s]!.y += fy
      forces[link.s]!.z += fz
      forces[link.t]!.x -= fx
      forces[link.t]!.y -= fy
      forces[link.t]!.z -= fz
    }

    for (let i = 0; i < coords.length; i++) {
      if (i === singleSpaceHub) continue
      const vel = velocities[i]!
      const f = forces[i]!
      vel.x = (vel.x + f.x) * 0.72 * cooling
      vel.y = (vel.y + f.y) * 0.72 * cooling
      vel.z = (vel.z + f.z) * 0.72 * cooling
      const pos = coords[i]!
      pos.x += clamp(vel.x, -26, 26)
      pos.y += clamp(vel.y, -26, 26)
      pos.z += clamp(vel.z, -26, 26)
      const mag = Math.hypot(pos.x, pos.y, pos.z)
      if (mag > SPHERE_RADIUS) {
        const pull = SPHERE_RADIUS / mag
        pos.x *= pull
        pos.y *= pull
        pos.z *= pull
      }
    }
  }

  for (let i = 0; i < ids.length; i++) positions.set(ids[i]!, coords[i]!)
  return positions
}

export function project3DPoint(
  point: Point3D,
  camera: Camera3D,
  width: number,
  height: number,
): { sx: number; sy: number; rz: number; scale: number } | undefined {
  const cosY = Math.cos(camera.yaw)
  const sinY = Math.sin(camera.yaw)
  const cosP = Math.cos(camera.pitch)
  const sinP = Math.sin(camera.pitch)

  const yawX = point.x * cosY - point.z * sinY
  const yawZ = point.x * sinY + point.z * cosY
  const pitchY = point.y * cosP - yawZ * sinP
  const pitchZ = point.y * sinP + yawZ * cosP
  const depth = camera.distance + pitchZ
  if (depth <= 48) return undefined
  const scale = (FOCAL_LENGTH / depth) * (Math.min(width, height) / 520)
  return { sx: width / 2 + yawX * scale, sy: height / 2 + pitchY * scale, rz: pitchZ, scale }
}

export function pickProjectedNode(projected: readonly ProjectedNode[], x: number, y: number): MemoryGraphNode | undefined {
  for (let i = projected.length - 1; i >= 0; i--) {
    const item = projected[i]!
    const hitRadius = Math.max(12, item.radius + 6)
    if (Math.hypot(x - item.sx, y - item.sy) <= hitRadius) return item.node
  }
  return undefined
}

function readThemePalette(canvas: HTMLCanvasElement) {
  const style = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(canvas) : undefined
  const pick = (names: readonly string[], fallback: string) => {
    if (style === undefined) return fallback
    for (const name of names) {
      const value = style.getPropertyValue(name).trim()
      if (value !== '') return value
    }
    return fallback
  }
  return {
    bg: pick(['--dsw-alias-bg-layer-1', '--mn-layer-1'], '#ffffff'),
    surface: pick(['--dsw-alias-bg-module-platform', '--mn-fill'], 'rgba(128,128,128,0.12)'),
    text: pick(['--dsw-alias-label-primary', '--mn-text'], '#111827'),
    muted: pick(['--dsw-alias-label-secondary', '--mn-muted'], '#4b5563'),
    faint: pick(['--dsw-alias-label-tertiary', '--mn-faint'], '#9ca3af'),
    accent: pick(['--dsw-alias-state-business-primary', '--mn-accent'], '#4d7cfe'),
  }
}

type ThemePalette = ReturnType<typeof readThemePalette>

export const MemoryGraph3D = /* @__PURE__ */ memo(function MemoryGraph3D(props: MemoryGraphProps & { active?: boolean }): JSX.Element {
  const t = useT()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const paletteRef = useRef<ThemePalette | null>(null)
  const cameraRef = useRef<Camera3D>({ ...DEFAULT_CAMERA })
  const projectedRef = useRef<ProjectedNode[]>([])
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean } | null>(null)
  const skipNextClickRef = useRef(false)
  const drawRef = useRef<() => void>(() => undefined)
  const hoveredIdRef = useRef<string | undefined>(undefined)
  const [hoveredId, setHoveredId] = useState<string | undefined>(undefined)
  hoveredIdRef.current = hoveredId
  const [dragging, setDragging] = useState(false)
  const [stars, setStars] = useState(false)
  const [style, setStyle] = useState<StarStyle>('nebula')
  const [links, setLinks] = useState<StarLinks>('focus')
  const [spin, setSpin] = useState(false)
  const [core, setCore] = useState<StarCore>('planet')
  const [drift, setDrift] = useState(false)
  const [minutes, setMinutes] = useState<number>(GALAXY_MINUTES.initial)
  const [meteors, setMeteors] = useState(false)
  const [shower, setShower] = useState({ min: 12, max: 28, count: 1 })
  const horizonRef = useRef<ReturnType<typeof createHorizon> | null>(null)
  const moving = stars && props.active !== false && !dragging && props.selectedId === undefined
  const clear = hoveredId === undefined
  const motion = useStarMotion(canvasRef, drawRef, {
    spin: moving && spin && clear,
    drift: moving && drift && clear,
    flow: moving && (core === 'blackHole' || core === 'lens') && clear,
    meteors: moving && meteors,
    minutes,
    ...shower,
  })

  const { nodes: visibleNodes, edges: visibleEdges, neighborIds } = useMemo(
    () => sliceVisibleGraph(props.graph, props.selectedId),
    [props.graph, props.selectedId],
  )
  const baseLayout = useMemo(() => compute3DLayout(visibleNodes, visibleEdges), [visibleNodes, visibleEdges])
  const layout = useMemo(() => stars ? starPositions(style, baseLayout, visibleNodes) : baseLayout, [stars, style, baseLayout, visibleNodes])
  const dust = useMemo(() => stars ? starDust(style, layout, visibleNodes) : [], [stars, style, layout, visibleNodes])
  const focusId = props.selectedId ?? hoveredId
  const displayEdges = useMemo(() => stars ? visibleEdges.filter(edge => showLink(edge, links, focusId)) : visibleEdges,
    [stars, visibleEdges, links, focusId])
  const neighbors = useMemo(() => {
    if (!stars || props.selectedId !== undefined) return neighborIds
    const ids = new Set<string>()
    for (const edge of visibleEdges) {
      if (edge.sourceId === hoveredId) ids.add(edge.targetId)
      if (edge.targetId === hoveredId) ids.add(edge.sourceId)
    }
    return ids
  }, [stars, props.selectedId, hoveredId, visibleEdges, neighborIds])
  const nodeVisuals = useMemo(() => {
    const map = new Map<string, { kind: ReturnType<typeof graphNodeKind>; color: string; baseRadius: number; label: string }>()
    for (const node of visibleNodes) {
      const id = graphNodeKey(node)
      const kind = graphNodeKind(node)
      const baseRadius = kind === 'space' ? 11.5 : kind === 'entity' ? 8.2 : 5.2 + Math.min(3.5, (node.importance ?? 3) * 0.65)
      map.set(id, {
        kind,
        color: resolveColor(node),
        baseRadius,
        label: short(node.content.replace(/\s+/gu, ' '), kind === 'space' ? 24 : 20),
      })
    }
    return map
  }, [visibleNodes])
  const pickerNodes = useMemo(
    () => [...visibleNodes]
      .sort((a, b) => graphNodeKey(a).localeCompare(graphNodeKey(b)))
      .map(node => ({ key: graphNodeKey(node), label: short(node.content, 80) })),
    [visibleNodes],
  )

  const draw = useCallback(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    let ctx: CanvasRenderingContext2D | null = null
    try { ctx = canvas.getContext('2d') } catch { ctx = null }
    if (ctx === null) return

    const width = canvas.clientWidth > 0 ? canvas.clientWidth : 930
    const height = canvas.clientHeight > 0 ? canvas.clientHeight : 520
    const dpr = clamp(window.devicePixelRatio || 1, 1, 2)
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const palette = paletteRef.current ?? (paletteRef.current = readThemePalette(canvas))
    const camera = cameraRef.current
    const cam = stars ? { ...camera, yaw: camera.yaw + motion.current.yaw } : camera
    const orbit = motion.current.galaxy
    const project = (pt: Point3D) => project3DPoint(stars && orbit !== 0 ? rotateOrbit(pt, orbit) : pt, cam, width, height)
    const quiet = props.quiet === true

    ctx.clearRect(0, 0, width, height)
    if (stars) {
      paintSky(ctx, width, height, dust, project, quiet)
      if (meteors && moving && !motion.reduced) paintMeteors(ctx, motion.current.meteors)
      const short = Math.min(width, height)
      const radius = coreRadius((FOCAL_LENGTH / cam.distance) * (short / 520), short, core === 'lens')
      if (core === 'planet') paintPlanet(ctx, width / 2, height / 2, radius, motion.current.time, quiet ? 0.55 : 1, focusId !== undefined)
      else {
        horizonRef.current ??= createHorizon(() => drawRef.current())
        horizonRef.current.paint(ctx, width / 2, height / 2, radius, cam, motion.current.time, 0, quiet ? 0.55 : 1, focusId !== undefined, core === 'lens', dpr)
      }
    } else {
      ctx.fillStyle = palette.bg
      ctx.fillRect(0, 0, width, height)
    }

    const projectedById = new Map<string, ProjectedNode>()
    const projectedList: ProjectedNode[] = []
    for (const node of visibleNodes) {
      const id = graphNodeKey(node)
      const pt = layout.get(id)
      const visual = nodeVisuals.get(id)
      if (pt === undefined || visual === undefined) continue
      const p = project(pt)
      if (p === undefined) continue
      const radius = stars && visual.kind === 'memory' ? 3.5 + Math.pow(clamp(node.importance ?? 3, 1, 5) / 5, 1.6) * 6 : visual.baseRadius
      const item: ProjectedNode = { id, node, sx: p.sx, sy: p.sy, rz: p.rz, scale: p.scale, radius: clamp(radius * p.scale, 3.5, 22) }
      projectedById.set(id, item)
      projectedList.push(item)
    }

    const drawableEdges = displayEdges
      .flatMap(edge => {
        const s = projectedById.get(edge.sourceId)
        const tgt = projectedById.get(edge.targetId)
        return s === undefined || tgt === undefined ? [] : [{ edge, s, tgt, depth: (s.rz + tgt.rz) / 2 }]
      })
      .sort((a, b) => b.depth - a.depth)

    ctx.save()
    let dashed = false
    for (const { edge, s, tgt, depth } of drawableEdges) {
      const connected = focusId !== undefined && (edge.sourceId === focusId || edge.targetId === focusId)
      const depthAlpha = clamp(0.75 - depth / 1100, 0.25, 0.95)
      const wantDashed = !quiet && edge.type === 'scope'
      if (wantDashed !== dashed) {
        ctx.setLineDash(wantDashed ? [4, 5] : [])
        dashed = wantDashed
      }
      ctx.beginPath()
      ctx.strokeStyle = quiet ? (connected ? palette.accent : palette.faint) : (EDGE_COLORS[edge.type ?? ''] ?? palette.faint)
      ctx.lineWidth = (edge.type === 'entity' ? 1.4 : 1) * (connected ? 1.45 : 1)
      ctx.globalAlpha = quiet ? (connected ? 0.85 : focusId !== undefined ? 0.16 : 0.36) : (connected ? 0.9 : 0.48 * depthAlpha)
      ctx.moveTo(s.sx, s.sy)
      if (stars) {
        const bend = (hashString(s.id) % 2 ? -1 : 1) * (connected ? 0.18 : style === 'neural' ? 0.14 : 0.07)
        const midX = (s.sx + tgt.sx) / 2 - (tgt.sy - s.sy) * bend
        const midY = (s.sy + tgt.sy) / 2 + (tgt.sx - s.sx) * bend
        if (quiet) ctx.strokeStyle = connected ? '#cfeaff' : '#91accd'
        ctx.globalAlpha = connected ? 0.88 : focusId !== undefined ? 0.10 : depthAlpha * (style === 'neural' ? 0.64 : 0.36)
        ctx.lineWidth = connected ? 1.25 : 0.8
        ctx.quadraticCurveTo(midX, midY, tgt.sx, tgt.sy)
      } else ctx.lineTo(tgt.sx, tgt.sy)
      ctx.stroke()
    }
    ctx.restore()

    projectedList.sort((a, b) => b.rz - a.rz)
    projectedRef.current = projectedList

    if (stars) {
      for (const item of projectedList) {
        const highlight = item.id === focusId
        paintStar(ctx, item, quiet, highlight, focusId !== undefined && !highlight && !neighbors.has(item.id), style)
      }
      const focus = focusId === undefined ? undefined : projectedById.get(focusId)
      if (focus !== undefined) {
        ctx.save()
        ctx.font = '500 12px system-ui, sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        const label = nodeVisuals.get(focus.id)!.label
        const max = Math.max(1, width - 24)
        const half = Math.min(max, ctx.measureText(label).width) / 2 + 6
        const x = clamp(focus.sx, half, width - half)
        const y = clamp(focus.sy + focus.radius + 18, 11, height - 11)
        ctx.fillStyle = '#080f21ed'
        ctx.fillRect(x - half, y - 10, 2 * half, 20)
        ctx.fillStyle = '#f2f7ff'
        ctx.fillText(label, x, y, max)
        ctx.restore()
      }
      return
    }

    const sparse = visibleNodes.length <= 16
    const canMeasure = typeof ctx.measureText === 'function'
    for (const item of projectedList) {
      const { id, sx, sy, rz, radius } = item
      const visual = nodeVisuals.get(id)
      if (visual === undefined) continue
      const { kind, label } = visual
      const isSelected = props.selectedId === id
      const isHovered = hoveredId === id
      const isNeighbor = neighborIds.has(id)
      const dimmed = quiet && focusId !== undefined && !isSelected && !isHovered && !isNeighbor
      const depthAlpha = clamp(0.85 - rz / 950, 0.38, 1)
      const color = quiet ? (isSelected || isHovered ? palette.accent : palette.muted) : visual.color

      ctx.save()
      ctx.globalAlpha = dimmed ? 0.32 : depthAlpha

      if (isSelected || isHovered || kind !== 'memory') {
        ctx.beginPath()
        const halo = radius + (isSelected ? 5 : 3.5)
        if (kind === 'space') ctx.roundRect(sx - halo, sy - halo * 0.8, halo * 2, halo * 1.6, 5)
        else if (kind === 'entity') {
          ctx.moveTo(sx, sy - halo); ctx.lineTo(sx + halo, sy)
          ctx.lineTo(sx, sy + halo); ctx.lineTo(sx - halo, sy); ctx.closePath()
        } else ctx.arc(sx, sy, halo, 0, Math.PI * 2)
        ctx.fillStyle = color
        ctx.globalAlpha = dimmed ? 0.06 : (isSelected ? 0.16 : 0.1)
        ctx.fill()
        ctx.strokeStyle = color
        ctx.lineWidth = isSelected ? 2 : 1.25
        ctx.globalAlpha = dimmed ? 0.25 : (isSelected ? 0.95 : 0.52)
        ctx.stroke()
      }

      ctx.globalAlpha = dimmed ? 0.35 : depthAlpha
      ctx.beginPath()
      ctx.arc(sx, sy, kind === 'memory' ? radius : radius * 0.5, 0, Math.PI * 2)
      ctx.fillStyle = color
      ctx.fill()

      const showLabel = isSelected || isHovered || (!quiet && (sparse || kind === 'space'))
      if (showLabel) {
        ctx.font = `${isSelected || kind === 'space' ? 500 : 400} 11px system-ui, -apple-system, sans-serif`
        ctx.textAlign = 'center'
        ctx.textBaseline = 'top'
        const labelY = sy + radius + 5
        if ((isSelected || isHovered) && canMeasure) {
          const textWidth = ctx.measureText(label).width
          ctx.fillStyle = palette.bg
          ctx.globalAlpha = 0.88
          ctx.beginPath()
          ctx.roundRect(sx - textWidth / 2 - 5, labelY - 2, textWidth + 10, 16, 4)
          ctx.fill()
        }
        ctx.fillStyle = isSelected || isHovered ? palette.text : palette.muted
        ctx.globalAlpha = dimmed ? 0.4 : 0.95
        ctx.fillText(label, sx, labelY)
      }
      ctx.restore()
    }
  }, [hoveredId, focusId, layout, neighborIds, neighbors, nodeVisuals, props.quiet, props.selectedId, displayEdges, visibleNodes, stars, style, dust, motion, meteors, moving, core])

  drawRef.current = draw

  useEffect(() => {
    draw()
  }, [draw])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => drawRef.current())
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [])

  useEffect(() => () => {
    horizonRef.current?.dispose()
    horizonRef.current = null
  }, [])

  useEffect(() => {
    const observer = new MutationObserver(() => {
      paletteRef.current = null
      drawRef.current()
    })
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'style'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      cameraRef.current = {
        ...cameraRef.current,
        distance: clamp(cameraRef.current.distance + event.deltaY * 0.75, 340, 1650),
      }
      drawRef.current()
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [])

  const setCamera = (camera: Camera3D) => {
    cameraRef.current = camera
    drawRef.current()
  }

  const resetView = () => {
    motion.reset()
    setCamera(DEFAULT_CAMERA)
  }

  const canvasCoordinates = (clientX: number, clientY: number, element: HTMLCanvasElement) => {
    const rect = element.getBoundingClientRect()
    return { x: clientX - rect.left, y: clientY - rect.top }
  }

  const pickAt = (clientX: number, clientY: number, element: HTMLCanvasElement) => {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return
    const point = canvasCoordinates(clientX, clientY, element)
    const hit = pickProjectedNode(projectedRef.current, point.x, point.y)
    if (hit !== undefined) props.onSelect(hit)
    else props.onClearSelection?.()
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return
    skipNextClickRef.current = false
    dragRef.current = { pointerId: event.pointerId ?? 0, startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false }
    event.currentTarget.setPointerCapture?.(event.pointerId)
    setDragging(true)
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    const pointerId = event.pointerId ?? 0
    if (drag !== null && drag.pointerId === pointerId && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      const dx = event.clientX - drag.lastX
      const dy = event.clientY - drag.lastY
      drag.lastX = event.clientX
      drag.lastY = event.clientY
      if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= 5) drag.moved = true
      cameraRef.current = {
        ...cameraRef.current,
        yaw: cameraRef.current.yaw + dx * 0.0065,
        pitch: clamp(cameraRef.current.pitch + dy * 0.0055, -1.35, 1.35),
      }
      drawRef.current()
      return
    }
    if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return
    const point = canvasCoordinates(event.clientX, event.clientY, event.currentTarget)
    const hit = pickProjectedNode(projectedRef.current, point.x, point.y)
    const nextHovered = hit === undefined ? undefined : graphNodeKey(hit)
    if (hoveredIdRef.current !== nextHovered) setHoveredId(nextHovered)
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== (event.pointerId ?? 0)) return
    dragRef.current = null
    setDragging(false)
    event.currentTarget.releasePointerCapture?.(event.pointerId)
    skipNextClickRef.current = drag.moved
  }

  const onClick = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    if (skipNextClickRef.current) { skipNextClickRef.current = false; return }
    pickAt(event.clientX, event.clientY, event.currentTarget)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLCanvasElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); props.onClearSelection?.(); return }
    if (event.key === '0' || event.key === 'r' || event.key === 'R') { event.preventDefault(); resetView(); return }
    const yawStep = event.key === 'ArrowLeft' ? -0.18 : event.key === 'ArrowRight' ? 0.18 : 0
    const pitchStep = event.key === 'ArrowUp' ? -0.14 : event.key === 'ArrowDown' ? 0.14 : 0
    const zoomStep = event.key === '+' || event.key === '=' ? -120 : event.key === '-' || event.key === '_' ? 120 : 0
    if (yawStep === 0 && pitchStep === 0 && zoomStep === 0) return
    event.preventDefault()
    cameraRef.current = {
      yaw: cameraRef.current.yaw + yawStep,
      pitch: clamp(cameraRef.current.pitch + pitchStep, -1.35, 1.35),
      distance: clamp(cameraRef.current.distance + zoomStep, 340, 1650),
    }
    drawRef.current()
  }

  const adjustZoom = (delta: number) => {
    setCamera({ ...cameraRef.current, distance: clamp(cameraRef.current.distance + delta, 340, 1650) })
  }

  return (
    <>
      <div className={css.graphCanvasControls} data-orbit="" role="toolbar" aria-label={t('graph.orbitAria')}>
        <MnemonTooltip label={t('graph.orbitHint')} side="bottom"><span><i />{t('graph.orbitShort')}</span></MnemonTooltip>
        <MnemonTooltip label={t('graph.starHint')} side="bottom" maxWidth={320}><button type="button" aria-pressed={stars} data-active={stars || undefined} onClick={() => setStars(value => !value)}>{t('graph.starMap')}</button></MnemonTooltip>
        {props.onQuietChange !== undefined && <MnemonTooltip label={t('graph.quietHint')} side="bottom" maxWidth={320}><button type="button" aria-pressed={props.quiet === true} data-active={props.quiet || undefined} onClick={() => props.onQuietChange?.(!props.quiet)}>{t('graph.quietAction')}</button></MnemonTooltip>}
        <MnemonTooltip label={t('graph.zoomInAction')} side="bottom"><button type="button" aria-label={t('graph.zoomInAction')} onClick={() => adjustZoom(-160)}>+</button></MnemonTooltip>
        <MnemonTooltip label={t('graph.zoomOutAction')} side="bottom"><button type="button" aria-label={t('graph.zoomOutAction')} onClick={() => adjustZoom(160)}>−</button></MnemonTooltip>
        <button type="button" onClick={resetView}>{t('graph.resetViewAction')}</button>
      </div>
      <canvas
        ref={canvasRef}
        className={css.graphCanvas}
        role="img"
        tabIndex={0}
        data-view="3d"
        data-stars={stars ? style : undefined}
        data-core={stars ? core : undefined}
        data-quiet={props.quiet || undefined}
        data-dragging={dragging || undefined}
        data-hover={hoveredId !== undefined || undefined}
        aria-label={stars ? t('graph.starAria', { nodes: visibleNodes.length, edges: displayEdges.length }) : t('graph.aria3d', { nodes: props.graph.nodes.length, edges: props.graph.edges.length })}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onClick={onClick}
        onPointerCancel={event => { if (dragRef.current?.pointerId === event.pointerId) { dragRef.current = null; setDragging(false) } }}
        onPointerLeave={() => { if (dragRef.current === null && hoveredIdRef.current !== undefined) setHoveredId(undefined) }}
        onKeyDown={onKeyDown}
      />
      {stars && <div className={css.starOptions} role="group" aria-label={t('graph.starOptions')}>
        <label>{t('graph.starStyle')}<select value={style} onChange={event => setStyle(event.target.value as StarStyle)}>
          {(['nebula', 'galaxy', 'neural'] as const).map(value => <option key={value} value={value}>{t(`graph.${value}`)}</option>)}
        </select></label>
        <label>{t('graph.links')}<select value={links} onChange={event => setLinks(event.target.value as StarLinks)}>
          <option value="all">{t('graph.linksAll')}</option>
          <option value="focus">{t('graph.linksFocus')}</option>
          <option value="off">{t('graph.linksOff')}</option>
        </select></label>
        <label>{t('graph.core')}<select value={core} onChange={event => setCore(event.target.value as StarCore)}>
          {(['planet', 'blackHole', 'lens'] as const).map(value => <option key={value} value={value}>{t(`graph.${value}`)}</option>)}
        </select></label>
        <label><input type="checkbox" disabled={motion.reduced} checked={spin && !motion.reduced} onChange={event => setSpin(event.target.checked)} />{t('graph.spin')}</label>
        <label><input type="checkbox" disabled={motion.reduced} checked={drift && !motion.reduced} onChange={event => setDrift(event.target.checked)} />{t('graph.drift')}</label>
        {drift && !motion.reduced && <label>{t('graph.minutes')}
          <input type="range" min={GALAXY_MINUTES.min} max={GALAXY_MINUTES.max} value={minutes} onChange={event => setMinutes(clamp(event.target.valueAsNumber, GALAXY_MINUTES.min, GALAXY_MINUTES.max))} />
          <span aria-hidden="true">{minutes}</span>
        </label>}
        <label><input type="checkbox" disabled={motion.reduced} checked={meteors && !motion.reduced} onChange={event => setMeteors(event.target.checked)} />{t('graph.meteors')}</label>
        {!motion.reduced && props.selectedId !== undefined && (spin || meteors || drift || core !== 'planet') && <span role="status">{t('graph.motionPaused')}</span>}
        {motion.reduced ? <span>{t('graph.reducedMotion')}</span> : meteors && (['min', 'max', 'count'] as const).map(key => (
          <label key={key}>{t(key === 'min' ? 'graph.minGap' : key === 'max' ? 'graph.maxGap' : 'graph.perGroup')}
            <input type="range" min={1} max={key === 'count' ? 12 : 120} value={shower[key]} onChange={event => {
              const value = event.target.valueAsNumber
              setShower(prev => ({ ...prev, [key]: value,
                ...(key === 'min' && value > prev.max ? { max: value } : {}),
                ...(key === 'max' && value < prev.min ? { min: value } : {}),
              }))
            }} /><span aria-hidden="true">{shower[key]}</span>
          </label>
        ))}
      </div>}
      <label className={css.graphNodePicker}>
        <span>{t('graph.selectNodeAction')}</span>
        <select
          aria-label={t('graph.selectNodeAction')}
          value={props.selectedId ?? ''}
          disabled={visibleNodes.length === 0}
          onChange={event => {
            if (event.target.value === '') { props.onClearSelection?.(); return }
            const selected = visibleNodes.find(node => graphNodeKey(node) === event.target.value)
            if (selected !== undefined) props.onSelect(selected)
          }}
        >
          <option value="">{t('graph.noNodeSelected')}</option>
          {pickerNodes.map(item => (
            <option key={item.key} value={item.key}>{item.label}</option>
          ))}
        </select>
      </label>
    </>
  )
})
