import { expect, it } from '@effect/vitest'
import { type Encoder, makePictureFlow, type Source } from '../src/picture-flow.ts'
import type { BrowserFrame } from '../src/protocol.ts'
import { quantizers } from '../src/video.ts'

const source = (name: string, pixels = 256_000): Source => ({ jpeg: Buffer.from(name), width: 640, height: 400, pixels })
/** The picture a frame holds whole. */
const nameIn = (data: string) => Buffer.from(data, 'base64').toString()

/** An encoder that answers when the test says so, with what it was asked as the picture. */
const encoderByHand = (letters = 0) => {
  const asked: Array<{ readonly jpeg?: Buffer; readonly key: boolean; readonly quantizer: number }> = []
  const answers: Array<() => void> = []
  const encoder: Encoder = {
    codec: 'av1',
    encode: picture => {
      asked.push(picture)
      return new Promise(resolve =>
        answers.push(() => resolve({ data: (picture.jpeg?.toString() ?? 'again').padEnd(letters, '.'), key: picture.key, colours: 'jpeg' })),
      )
    },
  }
  const answer = async () => {
    answers.shift()?.()
    await Promise.resolve()
    await Promise.resolve()
  }

  return { encoder, asked, answer }
}

const flowOf = () => {
  const frames: Array<BrowserFrame> = []
  const page = { calm: false }
  const failures: Array<unknown> = []
  const flow = makePictureFlow({ send: frame => frames.push(frame), isCalm: () => page.calm, onEncoderFailed: error => failures.push(error) })
  return { flow, frames, page, failures }
}

it('keeps pictures back without credit, and sends the newest one, once, when there is some', () => {
  const { flow, frames } = flowOf()
  flow.came(source('a'))
  flow.came(source('b'))
  expect(frames).toEqual([])
  flow.allow({ upTo: 1, keys: 0 })
  expect(frames.map(({ data, held }) => [nameIn(data), held])).toEqual([['b', true]])
  flow.allow({ upTo: 5, keys: 0 })
  expect(frames).toHaveLength(1)
})

it('sends a page that stands still again to somebody who comes later', () => {
  const { flow, frames } = flowOf()
  flow.allow({ upTo: 4, keys: 0 })
  flow.came(source('a'))
  flow.allow({ upTo: 4, keys: 1 })
  expect(frames.map(({ data, key }) => [nameIn(data), key])).toEqual([
    ['a', true],
    ['a', true],
  ])
})

it('starts a video with a picture that stands by itself, and encodes two at once with the newest one after them', async () => {
  const { flow, frames } = flowOf()
  const { encoder, asked, answer } = encoderByHand()
  flow.use(encoder)
  flow.allow({ upTo: 10, keys: 0 })
  for (const name of ['a', 'b', 'c', 'd']) flow.came(source(name))
  expect(asked.map(({ jpeg, key }) => [jpeg?.toString(), key])).toEqual([
    ['a', true],
    ['b', false],
  ])
  await answer()
  await answer()
  await answer()
  expect(frames.map(({ data, key }) => [data, key])).toEqual([
    ['a', true],
    ['b', false],
    ['d', false],
  ])
})

it('gets coarser when the link has no room, and finer while it has', async () => {
  const { flow, page } = flowOf()
  const { encoder, asked, answer } = encoderByHand()
  flow.use(encoder)
  flow.allow({ upTo: 1, keys: 0 })
  flow.came(source('first'))
  await answer()
  let upTo = 1
  const show = async (isHeld: boolean) => {
    if (!isHeld) flow.allow({ upTo: (upTo += 1), keys: 0 })
    flow.came(source('next'))
    if (isHeld) flow.allow({ upTo: (upTo += 1), keys: 0 })
    await answer()
  }
  for (let time = 0; time < 5; time += 1) await show(true)
  const coarse = asked.at(-1)?.quantizer ?? 0
  expect(coarse).toBeGreaterThan(quantizers.start)
  for (let time = 0; time < 100; time += 1) await show(false)
  expect(asked.at(-1)?.quantizer).toBe(quantizers.fine)
  expect(page.calm).toBe(false)
})

it('lets a larger page weigh more before it gets coarser', async () => {
  const after = async (pixels: number) => {
    const { flow } = flowOf()
    const { encoder, asked, answer } = encoderByHand(200_000)
    flow.use(encoder)
    flow.allow({ upTo: 100, keys: 0 })
    for (let time = 0; time < 20; time += 1) {
      flow.came(source('next', pixels))
      await answer()
    }
    return asked.at(-1)?.quantizer
  }
  expect(await after(2_000_000)).toBeGreaterThan(quantizers.start)
  expect(await after(7_000_000)).toBeLessThan(quantizers.start)
})

it('sends the last picture once more, nearly without loss, when the page calms down', async () => {
  const { flow, frames, page } = flowOf()
  const { encoder, asked, answer } = encoderByHand()
  flow.use(encoder)
  flow.allow({ upTo: 10, keys: 0 })
  flow.came(source('a'))
  await answer()
  expect(asked).toHaveLength(1)
  page.calm = true
  flow.calmed()
  await answer()
  flow.calmed()
  expect(asked.slice(1)).toEqual([{ key: false, quantizer: quantizers.fine }])
  expect(frames.map(({ data }) => data)).toEqual(['a', 'again'])
})

it('sends the size of the picture an encoder took from the page itself, and nothing whole from it', async () => {
  const { flow, frames } = flowOf()
  flow.allow({ upTo: 3, keys: 0 })
  flow.use({ codec: 'av1', encode: ({ key }) => Promise.resolve({ data: 'newer', key, colours: 'bt601', width: 800, height: 600 }) })
  flow.came({ width: 640, height: 400, pixels: 256_000 })
  await Promise.resolve()
  await Promise.resolve()
  expect(frames).toEqual([{ codec: 'av1', data: 'newer', key: true, colours: 'bt601', width: 800, height: 600, held: false }])
  flow.use(undefined)
  expect(frames).toHaveLength(1)
})

it('goes on with whole pictures, and loses no credit, when the encoder fails', async () => {
  const { flow, frames, failures } = flowOf()
  flow.allow({ upTo: 1, keys: 0 })
  flow.use({ codec: 'av1', encode: () => Promise.reject(new Error('gone')) })
  flow.came(source('a'))
  await Promise.resolve()
  await Promise.resolve()
  expect(failures).toHaveLength(1)
  flow.use(undefined)
  expect(frames.map(({ codec, data }) => [codec, nameIn(data)])).toEqual([['jpeg', 'a']])
})
