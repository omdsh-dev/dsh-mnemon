import { describe, expect, it } from 'vitest'
import { corePose, coreRadius, orbitTable, rotateOrbit } from '../src/client/star-core.ts'

describe('star map core optics', () => {
  it('captures rays inside the photon sphere and lets rays escape outside it', () => {
    const data = orbitTable()
    expect(data).toHaveLength(1024 * 512 * 2)
    const sample = (b: number, phi: number) => {
      const at = 2 * (Math.round(1023 * b / 5) + 1024 * Math.round(511 * phi / (3 * Math.PI)))
      return (data[at]! * 256 + data[at + 1]!) / 65535
    }
    for (const b of [0.5, 0.9, 0.99, 1.01, 1.2, 3, 5]) {
      expect(sample(b, 0)).toBe(0)
      expect(sample(b, 3 * Math.PI)).toBe(b < 1 ? 1 : 0)
    }
    expect(sample(1.01, Math.PI)).toBeGreaterThan(0.57)
    expect(sample(1.01, 2 * Math.PI)).toBeGreaterThan(0.2)
    expect(sample(1.4, 2 * Math.PI)).toBe(0)
    expect(sample(1.4, Math.PI)).toBeGreaterThan(0.15)
  })

  it('responds to camera direction but not to zoom or unrelated state', () => {
    for (const lens of [false, true]) {
      const base = corePose({ yaw: 0, pitch: 0 }, lens)
      expect(corePose({ yaw: 0, pitch: 0 }, lens)).toEqual(base)
      expect(corePose({ yaw: 0.9, pitch: 0 }, lens).angle).not.toBe(base.angle)
      expect(Math.abs(corePose({ yaw: 0, pitch: 0.7 }, lens).elevation - base.elevation)).toBeGreaterThan(0.3)
      expect(Number.isFinite(corePose({ yaw: 5, pitch: 3 }, lens).elevation)).toBe(true)
      expect(Math.abs(corePose({ yaw: 5, pitch: 3 }, lens).elevation)).toBeLessThanOrEqual(1.48)
    }
  })

  it('keeps the core legible and bounded across viewport and zoom sizes', () => {
    for (const short of [310, 520, 880, 1800]) {
      const grown = [0.4, 0.85, 1.7, 2.6].map(scale => coreRadius(scale, short, false))
      expect(grown[0]!).toBeGreaterThanOrEqual(7)
      expect(grown[3]!).toBeLessThanOrEqual(short * 0.17)
      expect(grown[3]!).toBeGreaterThanOrEqual(grown[1]!)
      expect(coreRadius(0.2, short, false)).toBeLessThanOrEqual(grown[1]!)
      expect(coreRadius(0.85, short, true)).toBeGreaterThanOrEqual(coreRadius(0.85, short, false))
      expect(coreRadius(0.4, 880, true)).toBeGreaterThan(coreRadius(0.4, 880, false))
    }
  })

  it('rotates the galaxy around its vertical axis without changing radius or height', () => {
    const point = { x: 13, y: -8, z: 21 }
    expect(rotateOrbit(point, 0)).toEqual(point)
    const quarter = rotateOrbit(point, Math.PI / 2)
    expect(quarter.x).toBeCloseTo(-21)
    expect(quarter.y).toBe(-8)
    expect(quarter.z).toBeCloseTo(13)
    expect(Math.hypot(point.x, point.z)).toBeCloseTo(Math.hypot(quarter.x, quarter.z))
    const full = rotateOrbit(point, 2 * Math.PI)
    expect(full.x).toBeCloseTo(point.x)
    expect(full.z).toBeCloseTo(point.z)
  })
})
