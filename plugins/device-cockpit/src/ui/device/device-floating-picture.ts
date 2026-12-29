/* oxlint-disable antislop/no-export-bag -- the floating preview's one shape seam: the store of picture aspects, its publish, subscribe and forget steps are read by the floating view, its behavior and the tests; a class would only wrap them. */
import { floatingPictureAspect } from '../../domain/device-floating-layout.ts'
import type { LivePictureSource } from './live-screen-runtime.ts'

export const floatingPictureKey = (threadId: string, activeKey: string): string => `${threadId}|${activeKey}`

const shapes = new Map<string, number>()
const listeners = new Map<string, Set<(aspect: number) => void>>()

export const publishFloatingPictureSource = (key: string, source: LivePictureSource | null): void => {
  if (source === null) {
    return
  }
  const aspect = floatingPictureAspect(source.canvas.width, source.canvas.height, source.orientation)
  if (aspect === null || shapes.get(key) === aspect) {
    return
  }
  shapes.set(key, aspect)
  for (const listener of listeners.get(key) ?? []) {
    listener(aspect)
  }
}

export const subscribeFloatingPictureShape = (key: string, listener: (aspect: number) => void): (() => void) => {
  let set = listeners.get(key)
  if (set === undefined) {
    set = new Set()
    listeners.set(key, set)
  }
  set.add(listener)
  const current = shapes.get(key)
  if (current !== undefined) {
    listener(current)
  }
  return () => {
    set?.delete(listener)
    if (set !== undefined && set.size === 0) {
      listeners.delete(key)
    }
  }
}

export const forgetFloatingPictureShape = (key: string): void => {
  shapes.delete(key)
}
