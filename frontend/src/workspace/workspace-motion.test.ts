import { describe, expect, it } from 'vitest'
import { workspaceMotionFrame } from './workspace-motion'

describe('workspace motion timing', () => {
  it.each([true, false])('uses one bounded, monotonic clock for direction %s', opening => {
    let previous = workspaceMotionFrame(0, opening)
    expect(previous).toMatchObject({ geometry: 0, ink: 0, siblings: 0, light: 0 })
    for (let i = 1; i <= 100; i++) {
      const current = workspaceMotionFrame(i / 100, opening)
      expect(current.geometry).toBeGreaterThanOrEqual(previous.geometry)
      expect(current.ink).toBeGreaterThanOrEqual(previous.ink)
      expect(current.siblings).toBeGreaterThanOrEqual(previous.siblings)
      expect(current.light).toBeGreaterThanOrEqual(0)
      expect(current.light).toBeLessThanOrEqual(1)
      if (current.ink > .1) expect(current.geometry).toBeGreaterThan(.94)
      previous = current
    }
    expect(previous.geometry).toBe(1)
    expect(previous.ink).toBe(1)
    expect(previous.siblings).toBe(1)
    expect(previous.light).toBeCloseTo(0)
    // The true destination content grows in on the same timeline; there
    // must not be a separate, post-morph appearance.
    expect(workspaceMotionFrame(.83, opening).ink).toBeGreaterThan(.3)
    expect(workspaceMotionFrame(.83, opening).ink).toBeLessThan(.95)
  })
})
