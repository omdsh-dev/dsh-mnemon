import { describe, expect, it } from 'vitest'
import { galaxyAngleStep, makeShower, meteorFrame, meteorGap, motionStep } from '../src/client/star-motion.ts'

describe('star map motion', () => {
  it('skips early frames and limits rotation after a stall', () => {
    expect(motionStep(1000 / 60)).toBe(0)
    expect(motionStep(1000 / 30)).toBeCloseTo(1 / 30)
    expect(motionStep(60_000)).toBe(0.07)
  })

  it('converts the bounded interval from seconds to a randomized delay in milliseconds', () => {
    expect(meteorGap(12, 28, 0.25)).toBe(16_000)
    expect(meteorGap(28, 12, 0.25)).toBe(16_000)
    expect(meteorGap(4, 4, 0.9)).toBe(4000)
    expect(meteorGap(0, 180, 0)).toBe(1000)
    expect(meteorGap(0, 180, 1)).toBe(120_000)
  })

  it('turns the galaxy once per selected minutes and clamps the period', () => {
    expect(galaxyAngleStep(6, 6)).toBeCloseTo(Math.PI * 2 / 60)
    expect(galaxyAngleStep(360, 6)).toBeCloseTo(Math.PI * 2)
    expect(galaxyAngleStep(0, 6)).toBe(0)
    const bounded = (minutes: number) => galaxyAngleStep(120, minutes)
    expect(bounded(1)).toBeCloseTo(bounded(2))
    expect(bounded(90)).toBeCloseTo(bounded(30))
    expect(bounded(20)).toBeGreaterThan(0)
    expect(bounded(20)).toBeLessThan(bounded(10))
  })

  it('staggers one to twelve stars and waits for the last trail', () => {
    expect(makeShower(0, () => 0)).toHaveLength(1)
    expect(makeShower(99, () => 0)).toHaveLength(12)
    const shower = makeShower(3, () => 0.5)
    expect(shower.map(shot => shot.delay)).toEqual([0, 150, 300])
    const frame = (elapsed: number) => meteorFrame(shower, elapsed, 800, 600)
    const end = Math.max(...shower.map(shot => shot.delay + shot.duration))
    expect(frame(100)).toHaveLength(1)
    expect(frame(600)).toHaveLength(3)
    expect(frame(end - 1)).toHaveLength(1)
    expect(frame(end)).toEqual([])
    expect(frame(end + 60_000)).toEqual([])
  })

  it('samples the heading and crossing distance independently for each star', () => {
    let sample = 0
    const shower = makeShower(12, () => sample++ / 96)
    expect(new Set(shower.map(shot => Math.atan2(shot.sin, shot.cos))).size).toBe(12)
    expect(new Set(shower.map(shot => shot.fraction)).size).toBe(12)
  })

  it.each([[320, 850], [5120, 1440], [800, 800]])('crosses 50–100%% of a %i by %i viewport in any direction', (width, height) => {
    const turn = Math.PI * 2
    const corner = Math.atan2(height, width)
    for (const angle of [0, corner, turn / 4, turn / 3, turn / 2, Math.PI + corner, turn * 0.75, turn * 0.9]) {
      for (const fraction of [0.5, 0.75, 1]) {
        const samples = [angle / turn, 2 * fraction - 1, 0.2, 0.8]
        const shower = makeShower(1, () => samples.shift() ?? 0.5)
        const frame = (progress: number) => meteorFrame(shower, progress * shower[0]!.duration, width, height)[0]!
        const from = frame(0.06)
        const to = frame(0.78)
        const dx = to.x - from.x
        const dy = to.y - from.y
        const length = Math.hypot(dx, dy)
        expect(Math.max(Math.abs(dx) / width, Math.abs(dy) / height)).toBeCloseTo(fraction, 8)
        expect(dx / length).toBeCloseTo(Math.cos(angle), 8)
        expect(dy / length).toBeCloseTo(Math.sin(angle), 8)
        for (const star of [from, to]) {
          expect(star.head).toBeGreaterThan(0.7)
          expect(Math.abs(star.x - width / 2)).toBeLessThanOrEqual(width / 2 + 1e-8)
          expect(Math.abs(star.y - height / 2)).toBeLessThanOrEqual(height / 2 + 1e-8)
        }
      }
    }
  })

  it('fades the head before the trailing light disappears', () => {
    const shower = makeShower(1, () => 0)
    const frame = (progress: number) => meteorFrame(shower, progress * shower[0]!.duration, 960, 540)[0]!
    expect(frame(0).opacity).toBe(0)
    expect(frame(0.5).x).toBeGreaterThan(frame(0.5).tailX)
    expect(frame(0.9).head).toBe(0)
    expect(frame(0.9).opacity).toBeGreaterThan(0)
    expect(frame(0.9).tailX).toBeGreaterThan(frame(0.8).tailX)
  })
})
