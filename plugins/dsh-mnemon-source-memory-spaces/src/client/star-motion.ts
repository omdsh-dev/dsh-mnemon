import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

export interface ShootingStar {
  x: number
  y: number
  tailX: number
  tailY: number
  opacity: number
  head: number
}

export interface StarMotionOptions {
  spin: boolean
  drift: boolean
  flow: boolean
  meteors: boolean
  minutes: number
  min: number
  max: number
  count: number
}

const turn = 2 * Math.PI
const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, value))

export function motionStep(elapsedMs: number): number {
  return elapsedMs < 33 ? 0 : Math.min(elapsedMs, 70) / 1000
}

export function meteorGap(min: number, max: number, sample: number): number {
  const low = clamp(Math.min(min, max), 1, 120)
  const high = clamp(Math.max(min, max), 1, 120)
  return 1000 * (low + (high - low) * sample)
}

export function galaxyAngleStep(seconds: number, minutes: number): number {
  return seconds * turn / (60 * clamp(minutes, 2, 30))
}

export function makeShower(count: number, random: () => number) {
  let delay = 0
  return Array.from({ length: clamp(Math.round(count), 1, 12) }, (_, index) => {
    if (index > 0) delay += 80 + 140 * random()
    const angle = random() * turn
    const fraction = 0.5 + 0.5 * random()
    return {
      delay, fraction, cos: Math.cos(angle), sin: Math.sin(angle), left: random(), top: random(),
      duration: 930 + (fraction - 0.5) * 520 + random() * 260,
      tail: (0.12 + 0.08 * random()) / fraction, intensity: 0.75 + 0.21 * random(),
    }
  })
}

type Shower = Readonly<ReturnType<typeof makeShower>>

export function meteorFrame(shower: Shower, elapsed: number, width: number, height: number): ShootingStar[] {
  const stars: ShootingStar[] = []
  for (const shot of shower) {
    const progress = (elapsed - shot.delay) / shot.duration
    if (progress < 0 || progress >= 1) continue
    const span = shot.fraction / Math.max(Math.abs(shot.cos) / width, Math.abs(shot.sin) / height)
    const dx = span * shot.cos
    const dy = span * shot.sin
    const end = clamp((progress - 0.085) / 0.69)
    const x = (width - Math.abs(dx)) * shot.left - Math.min(0, dx) + dx * end
    const y = (height - Math.abs(dy)) * shot.top - Math.min(0, dy) + dy * end
    const fade = clamp((1 - progress) / 0.225)
    const tail = Math.min(end, shot.tail * fade)
    const opacity = shot.intensity * clamp(progress / 0.055) * fade ** 1.2
    stars.push({ x, y, tailX: x - dx * tail, tailY: y - dy * tail, opacity, head: opacity * clamp((0.875 - progress) / 0.1) })
  }
  return stars
}

export function paintMeteors(ctx: CanvasRenderingContext2D, stars: readonly ShootingStar[]): void {
  for (const star of stars) {
    const dx = star.x - star.tailX
    const dy = star.y - star.tailY
    const length = Math.hypot(dx, dy)
    ctx.save()
    ctx.translate(star.x, star.y)
    ctx.globalCompositeOperation = 'lighter'
    if (length > 0) {
      ctx.rotate(Math.atan2(dy, dx))
      const trail = ctx.createLinearGradient(-length, 0, 0, 0)
      trail.addColorStop(0, '#5487fa00')
      trail.addColorStop(0.65, '#84baff88')
      trail.addColorStop(1, '#e7f6ff')
      ctx.fillStyle = trail
      ctx.globalAlpha = star.opacity
      ctx.beginPath()
      ctx.moveTo(-length, 0)
      ctx.lineTo(0, -0.85)
      ctx.lineTo(0, 0.85)
      ctx.fill()
    }
    const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, 9)
    glow.addColorStop(0, '#fffaf3')
    glow.addColorStop(0.15, '#cceaff')
    glow.addColorStop(0.35, '#80baff44')
    glow.addColorStop(1, '#5487fa00')
    ctx.globalAlpha = star.head
    ctx.fillStyle = glow
    ctx.fillRect(-9, -9, 18, 18)
    ctx.restore()
  }
}

export function useStarMotion(
  canvas: { readonly current: HTMLCanvasElement | null },
  draw: { readonly current: () => void },
  { spin, drift, flow, meteors, minutes, min, max, count }: StarMotionOptions,
) {
  const current = useRef<{ yaw: number; galaxy: number; time: number; meteors: readonly ShootingStar[] }>(
    { yaw: 0, galaxy: 0, time: 0, meteors: [] },
  ).current
  const options = useRef({ spin, drift, flow, meteors, minutes, min, max, count })
  const update = useRef<(restart: boolean) => void>(() => undefined)
  const media = useMemo(() => typeof window === 'undefined' ? undefined : window.matchMedia?.('(prefers-reduced-motion: reduce)'), [])
  const [reduced, setReduced] = useState(media?.matches ?? false)
  const reset = useCallback(() => {
    current.yaw = 0
    current.galaxy = 0
    current.time = 0
    current.meteors = []
    update.current(true)
  }, [current])

  useEffect(() => {
    const element = canvas.current
    if (!element) return
    let visible = typeof IntersectionObserver !== 'function'
    let frame: number | undefined
    let timer: number | undefined
    let last = 0
    let start = 0
    let shower: Shower = []

    const tick = (now: number) => {
      frame = undefined
      const seconds = motionStep(now - last)
      if (seconds) {
        const o = options.current
        if (o.spin) current.yaw = (current.yaw + seconds * 0.028) % turn
        if (o.drift) current.galaxy = (current.galaxy + galaxyAngleStep(seconds, o.minutes)) % turn
        if (o.flow) current.time += seconds
        last = now
        if (shower.length) {
          current.meteors = meteorFrame(shower, Math.max(0, now - start), element.clientWidth, element.clientHeight)
          if (!current.meteors.length) shower = []
        }
        draw.current()
      }
      schedule()
    }

    function schedule() {
      const { spin, drift, flow, meteors, min, max } = options.current
      if (meteors && !shower.length && timer === undefined) {
        timer = window.setTimeout(() => {
          timer = undefined
          shower = makeShower(options.current.count, Math.random)
          start = performance.now()
          schedule()
        }, meteorGap(min, max, Math.random()))
      }
      if ((spin || drift || flow || shower.length) && frame === undefined) frame = window.requestAnimationFrame(tick)
    }

    function sync(restart = false) {
      const active = visible && !document.hidden && !media?.matches
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      frame = undefined
      if (!active || restart || !options.current.meteors) {
        window.clearTimeout(timer)
        timer = undefined
        shower = []
        if (current.meteors.length) {
          current.meteors = []
          draw.current()
        }
      }
      last = performance.now()
      if (active) schedule()
    }

    const onVisibility = () => sync()
    const onMotion = () => {
      setReduced(media?.matches ?? false)
      sync()
    }
    const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
      const entry = entries.at(-1)
      visible = !!entry?.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0
      sync()
    }, { threshold: 0.001 }) : undefined
    update.current = sync
    observer?.observe(element)
    document.addEventListener('visibilitychange', onVisibility)
    media?.addEventListener('change', onMotion)
    onMotion()
    return () => {
      update.current = () => undefined
      visible = false
      observer?.disconnect()
      document.removeEventListener('visibilitychange', onVisibility)
      media?.removeEventListener('change', onMotion)
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [canvas, current, draw, media])

  useEffect(() => {
    const reschedule = min !== options.current.min || max !== options.current.max
    options.current = { spin, drift, flow, meteors, minutes, min, max, count }
    update.current(reschedule && !current.meteors.length)
  }, [current, spin, drift, flow, meteors, minutes, min, max, count])

  return useMemo(() => ({ current, reduced, reset } as const), [current, reduced, reset])
}
