/* oxlint-disable antislop/no-export-bag -- the live display geometry helpers are shared by the live view, the floating layout and tests; a namespace class would only add a level between them. */
import type { LiveScreenInfo } from './device-live.ts'
import type { DevicePlatform } from './device-values.ts'

export const PORTRAIT_ASPECT = {
  ios: 9 / 19.5,
  android: 9 / 20,
} satisfies Readonly<Record<DevicePlatform, number>>

export interface LiveDisplayLayout {
  readonly frameWidth: number
  readonly frameHeight: number
  readonly canvasCssWidth: number
  readonly canvasCssHeight: number
  readonly canvasLeft: number
  readonly canvasTop: number
  readonly rotationDegrees: 0 | 90 | 180 | 270
  readonly quarterTurns: 0 | 1 | 2 | 3
}

export interface LiveSize {
  readonly width: number
  readonly height: number
}

export interface LiveRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

const finitePositive = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0)

const clampUnit = (value: number): number => {
  if (!Number.isFinite(value)) {
    return 0
  }
  return Math.min(1, Math.max(0, value))
}

export const liveScreenAspect = (platform: DevicePlatform, screen: LiveScreenInfo | null): number => {
  if (screen === null) {
    return PORTRAIT_ASPECT[platform]
  }
  const quarterTurns = screen.quarterTurns % 4
  const shownWidth = quarterTurns % 2 === 1 ? screen.height : screen.width
  const shownHeight = quarterTurns % 2 === 1 ? screen.width : screen.height
  return shownWidth > 0 && shownHeight > 0 ? shownWidth / shownHeight : PORTRAIT_ASPECT[platform]
}

export const fitLiveFrame = (availableWidth: number, availableHeight: number, aspect: number): LiveSize => {
  const width = finitePositive(availableWidth)
  const height = finitePositive(availableHeight)
  const usableAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : PORTRAIT_ASPECT.ios
  if (width === 0 || height === 0) {
    return { width: 0, height: 0 }
  }
  const heightFromWidth = width / usableAspect
  if (heightFromWidth <= height) {
    return { width, height: heightFromWidth }
  }
  return { width: height * usableAspect, height }
}

export const liveDisplayLayout = (
  availableWidth: number,
  availableHeight: number,
  platform: DevicePlatform,
  screen: LiveScreenInfo | null,
): LiveDisplayLayout => {
  const frame = fitLiveFrame(availableWidth, availableHeight, liveScreenAspect(platform, screen))
  const quarterTurns = (((screen?.quarterTurns ?? 0) % 4) + 4) % 4
  if (quarterTurns === 0) {
    return {
      frameWidth: frame.width,
      frameHeight: frame.height,
      canvasCssWidth: frame.width,
      canvasCssHeight: frame.height,
      canvasLeft: 0,
      canvasTop: 0,
      rotationDegrees: 0,
      quarterTurns: 0,
    }
  }
  if (quarterTurns === 2) {
    return {
      frameWidth: frame.width,
      frameHeight: frame.height,
      canvasCssWidth: frame.width,
      canvasCssHeight: frame.height,
      canvasLeft: 0,
      canvasTop: 0,
      rotationDegrees: 180,
      quarterTurns: 2,
    }
  }
  const canvasCssWidth = frame.height
  const canvasCssHeight = frame.width
  return {
    frameWidth: frame.width,
    frameHeight: frame.height,
    canvasCssWidth,
    canvasCssHeight,
    canvasLeft: (frame.width - frame.height) / 2,
    canvasTop: (frame.height - frame.width) / 2,
    rotationDegrees: quarterTurns === 1 ? 90 : 270,
    quarterTurns: quarterTurns === 1 ? 1 : 3,
  }
}

export const livePointerNormalised = (clientX: number, clientY: number, rect: LiveRect) => ({
  x: finitePositive(rect.width) === 0 ? 0 : clampUnit((clientX - rect.left) / rect.width),
  y: finitePositive(rect.height) === 0 ? 0 : clampUnit((clientY - rect.top) / rect.height),
})
