import { readFileSync } from './node-sync.ts'
import { fileURLToPath } from './node-sync.ts'

const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))))

const fakeLiveH264Fixture = fixture('live-test-pattern.h264')
export const fakeLiveJpegFixture = fixture('live-test-pattern.jpg')
export const fakeScreenshotPngFixture = fixture('screenshot.png')

export const FAKE_LIVE_WIDTH = 300
export const FAKE_LIVE_HEIGHT = 650
export const FAKE_LIVE_CODEC = 'avc1.42C01F'
export const FAKE_LIVE_FRAME_INTERVAL_MS = 33

export interface FakeH264AccessUnit {
  readonly kind: 'key' | 'delta'
  readonly nalTypes: ReadonlyArray<number>
  readonly start: number
  readonly end: number
}

const startCodes = (bytes: Uint8Array): ReadonlyArray<{ readonly at: number; readonly size: number }> => {
  const starts: Array<{ readonly at: number; readonly size: number }> = []
  let index = 0
  while (index + 3 < bytes.length) {
    if (bytes[index] === 0 && bytes[index + 1] === 0 && bytes[index + 2] === 1) {
      starts.push({ at: index, size: 3 })
      index += 3
    } else if (bytes[index] === 0 && bytes[index + 1] === 0 && bytes[index + 2] === 0 && bytes[index + 3] === 1) {
      starts.push({ at: index, size: 4 })
      index += 4
    } else {
      index += 1
    }
  }
  return starts
}

const splitFakeH264AccessUnits = (bytes: Uint8Array): ReadonlyArray<FakeH264AccessUnit> => {
  const starts = startCodes(bytes)
  const nals = starts.map((start, position) => {
    const end = starts[position + 1]?.at ?? bytes.length
    const type = (bytes[start.at + start.size] ?? 0) & 0x1f
    return { ...start, end, type }
  })
  const units: Array<{ start: number; end: number; nalTypes: Array<number> }> = []
  let current: { start: number; end: number; nalTypes: Array<number> } | null = null
  for (const nal of nals) {
    if (nal.type === 9) {
      if (current !== null) {
        units.push(current)
      }
      current = { start: nal.at, end: nal.end, nalTypes: [nal.type] }
    } else {
      current ??= { start: nal.at, end: nal.end, nalTypes: [] }
      current.nalTypes.push(nal.type)
      current.end = nal.end
    }
  }
  if (current !== null) {
    units.push(current)
  }
  return units.map(unit => ({
    kind: unit.nalTypes.includes(5) ? 'key' : 'delta',
    nalTypes: unit.nalTypes,
    start: unit.start,
    end: unit.end,
  }))
}

export const fakeH264Frames = splitFakeH264AccessUnits(fakeLiveH264Fixture).map(unit => ({
  kind: unit.kind,
  payload: fakeLiveH264Fixture.slice(unit.start, unit.end),
}))
