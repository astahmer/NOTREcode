import { Option, Schema } from 'effect'
import type { BrowserContext, Page } from 'playwright-core'
import { isDrawnOnCard } from './graphics.ts'
import { type VideoCodec, videoCodecs } from './protocol.ts'

/**
 * The page's own browser makes the video of it. A capture for a program outside it goes through a JPEG, text in a message
 * and a second Chromium that opens the JPEG again; here the picture goes from the page to the encoder as it was drawn, for
 * less than half the work. Chromium lets only an extension capture a tab without asking a person, and only the full one
 * loads extensions: this one is written into the profile of a browser that this plugin starts itself, never into another's.
 */

/** Chromium derives the id from the key, so the id is the same in every profile. The private half was thrown away: nothing is signed. */
const extension = {
  id: 'mkjecoljhbbpedaicahldggmpnohfpla',
  key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAz7R6uPZOj6QlOrK75Ok3ckUGRRkz5hqFoOdbDX30hpMW0wspwauQ2XxBmDgMowdE3CFp1Aqtv2UOgmAxeWvgbO3KuAznUbpFntswe3N+4Y3LvHxUht5M6186FaskYc2w8JRLeBZc6Z5qVwuOkykqVMfvHN/zb4wO/53O8Tq3E58XpMD50fqY7vU24mYl3LAoIijYh/0dDtX1Vs1DcGLmZUYghuBTwtia5yTbFdHmCDKyb/93+l52j0CBnp8u6n39Eiivxr6Lc5p4aVzgVn8e9/UjyfRTB4quWbMUGcSDjyFGsll+Vcf5c0z7qQJOswKtdXN1zSpogY/nM/YgqpeklQIDAQAB',
}
const PAGE = 'pictures.html'

/** Writes the extension into `folder`, a new one, and answers what a full Chromium needs to load it. */
export const addTabVideo = async (folder: string) => {
  // oxlint-disable-next-line no-restricted-imports -- this child has no Effect runtime
  const { mkdir, writeFile } = await import('node:fs/promises')
  await mkdir(folder, { recursive: true })
  const manifest = {
    manifest_version: 3,
    name: 'NOTREcode live view',
    version: '1',
    key: extension.key,
    // `debugger` attaches to nothing: it only tells which tab a page of the DevTools protocol is.
    permissions: ['tabCapture', 'debugger'],
  }
  await writeFile(`${folder}/manifest.json`, JSON.stringify(manifest))
  await writeFile(`${folder}/${PAGE}`, '<!doctype html><title>Live view</title>')

  return {
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [`--load-extension=${folder}`, `--disable-extensions-except=${folder}`, `--allowlisted-extension-id=${extension.id}`],
  }
}

/** What an extension may call beside a page, as far as it is used here. */
declare const chrome: {
  readonly debugger: { readonly getTargets: () => Promise<ReadonlyArray<{ readonly id: string; readonly tabId?: number }>> }
  readonly tabCapture: { readonly getMediaStreamId: (options: { readonly targetTabId: number }) => Promise<string> }
}
/** In Chromium, and not yet in TypeScript's own list. */
declare const MediaStreamTrackProcessor: new (options: { readonly track: MediaStreamTrack; readonly maxBufferSize: number }) => {
  readonly readable: ReadableStream<VideoFrame>
}
/** Set in the extension's page: `told` by the protocol, `pictures` by `inPage`. */
declare const told: (text: string) => void

interface Asked {
  readonly target: string
  /** Of the page, in CSS pixels. */
  readonly width: number
  readonly height: number
  readonly ratio: number
  /** How Chromium writes the colours of these pictures. */
  readonly colours: 'bt601' | 'bt709'
  /** Which capture this is: a picture says of which one it is. */
  readonly number: number
}

/** Runs in the extension's page, so it reaches nothing of this file but its arguments. */
const inPage = async ({ codec, name }: { readonly codec: VideoCodec; readonly name: string }) => {
  interface Shown extends Asked {
    readonly picture: VideoFrame
  }
  interface Capture {
    readonly shown: MediaStreamTrack
    readonly frame: HTMLIFrameElement
  }
  const settings = (width: number, height: number): VideoEncoderConfig => ({
    codec: name,
    width,
    height,
    framerate: 60,
    latencyMode: 'realtime',
    bitrateMode: 'quantizer',
    // A page is mostly text that scrolls: a third lighter, and half as heavy after a gap.
    contentHint: 'text',
  })
  /** How long the first picture of a tab may take, and how often it is asked for until then. */
  const FIRST = 10_000
  const AGAIN = 50
  /** How long a capture may take to start before another one is asked for beside it, then twice as long each time. */
  const START = 250
  /** So many refusals are no matter of time: of a tab that changed its process just then, Chromium keeps a dead capture for good. */
  const REFUSALS = 3
  const { supported } = await VideoEncoder.isConfigSupported(settings(1280, 800))
  if (supported !== true) throw new Error(`this Chromium makes no ${codec} video`)
  const waiting: Array<{ readonly done: (made: { readonly data: string; readonly key: boolean }) => void; readonly fail: (error: unknown) => void }> = []
  const encoder = new VideoEncoder({
    output: chunk => {
      const bytes = new Uint8Array(chunk.byteLength)
      chunk.copyTo(bytes)
      waiting.shift()?.done({ data: bytes.toBase64(), key: chunk.type === 'key' })
    },
    error: error => {
      for (const each of waiting.splice(0)) each.fail(error)
    },
  })
  let newest: Shown | undefined
  /** How many wait for the first picture: it is theirs, and not said to be there. */
  let expected = 0
  /** Whether the newest one was said to be there, and nobody asked for it yet. */
  let isOffered = false
  const first = Promise.withResolvers<void>()
  let current: Capture | undefined
  let size = ''
  let count = 0

  /**
   * Of a page the processor drew, Chromium makes these pictures with the colours of BT.601 and says BT.709, which shows red
   * as orange. An AV1 picture carries what is said of it, so it has to be put right; of a VP9 one the viewer is told beside it.
   */
  const withItsColours = async (picture: VideoFrame, colours: Asked['colours'], timestamp: number) => {
    if (codec !== 'av1' || colours === 'bt709' || picture.format === null) return new VideoFrame(picture, { timestamp })
    const bytes = new Uint8Array(picture.allocationSize())
    const layout = await picture.copyTo(bytes)
    return new VideoFrame(bytes, {
      format: picture.format,
      codedWidth: picture.visibleRect?.width ?? picture.codedWidth,
      codedHeight: picture.visibleRect?.height ?? picture.codedHeight,
      layout,
      timestamp,
      colorSpace: { matrix: 'smpte170m', primaries: 'bt709', transfer: 'bt709', fullRange: false },
    })
  }

  const stop = () => {
    current?.shown.stop()
    current?.frame.remove()
    current = undefined
  }

  const follow = async (shown: MediaStreamTrack, asked: Asked, arrived: () => void) => {
    const reader = new MediaStreamTrackProcessor({ track: shown, maxBufferSize: 1 }).readable.getReader()
    for (;;) {
      const { value: picture, done } = await reader.read()
      if (done) return
      if (current?.shown !== shown) {
        picture.close()
        continue
      }
      newest?.picture.close()
      newest = { ...asked, picture }
      told(JSON.stringify({ number: asked.number, isNew: !isOffered && expected === 0 }))
      isOffered = true
      first.resolve()
      arrived()
    }
  }

  /** Chromium's own names for them: the standard has none for a tab. */
  const constraintsFor = async ({ target, width, height, ratio }: Asked) => {
    const tab = (await chrome.debugger.getTargets()).find(({ id }) => id === target)?.tabId
    if (tab === undefined) throw new Error('this browser has no such tab')
    const video: MediaTrackConstraints = {}
    Object.assign(video, {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: await chrome.tabCapture.getMediaStreamId({ targetTabId: tab }),
        minWidth: width * ratio,
        maxWidth: width * ratio,
        minHeight: height * ratio,
        maxHeight: height * ratio,
        maxFrameRate: 60,
      },
    })
    return video
  }

  /**
   * The picture of a tab, taken in a new frame each time: asked again in the same one, `getUserMedia` often never answers
   * while the tab moves to another site. The first of several frames to answer is taken, the others go.
   */
  const capture = async (asked: Asked) => {
    const opened = Promise.withResolvers<Capture>()
    const frames = new Set<HTMLIFrameElement>()
    let refused = 0
    const ask = async () => {
      const frame = document.createElement('iframe')
      frames.add(frame)
      document.body.append(frame)
      const devices = frame.contentWindow?.navigator.mediaDevices
      const [shown] = (await devices?.getUserMedia({ video: await constraintsFor(asked) }))?.getVideoTracks() ?? []
      if (shown === undefined) throw new Error('the capture of the tab is empty')
      opened.resolve({ shown, frame })
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const askAgain = (wait: number) => {
      void ask().catch((error: unknown) => {
        refused += 1
        if (refused === REFUSALS) opened.reject(error)
      })
      timer = setTimeout(() => askAgain(wait * 2), wait)
    }
    askAgain(START)
    const end = setTimeout(() => opened.reject(new Error('the capture of the tab did not start')), FIRST)
    try {
      const taken = await opened.promise
      frames.delete(taken.frame)
      return taken
    } finally {
      clearTimeout(timer)
      clearTimeout(end)
      for (const frame of frames) frame.remove()
    }
  }

  const start = async (asked: Asked) => {
    stop()
    const taken = await capture(asked)
    const { shown } = taken
    current = taken
    isOffered = false
    const arrived = Promise.withResolvers<void>()
    const timer = setTimeout(() => arrived.reject(new Error('the tab gave no picture')), FIRST)
    // Of a page that stands still, Chromium sometimes misses the one picture there is. It gives it again to who comes new.
    const asking = setInterval(() => {
      const again = shown.clone()
      new MediaStreamTrackProcessor({ track: again, maxBufferSize: 1 }).readable.cancel().finally(() => again.stop())
    }, AGAIN)
    shown.addEventListener('ended', () => arrived.reject(new Error('the capture of the tab ended')))
    void follow(shown, asked, arrived.resolve)
    try {
      await arrived.promise
    } finally {
      clearTimeout(timer)
      clearInterval(asking)
    }
  }

  const encodeNewest = async (key: boolean, quantizer: number) => {
    expected += 1
    await first.promise
    expected -= 1
    if (newest === undefined) throw new Error('there is no picture to encode')
    const { picture, width, height, colours } = newest
    isOffered = false
    count += 1
    const now = `${picture.displayWidth}x${picture.displayHeight} ${colours}`
    const isNew = now !== size
    size = now
    const own = picture.clone()
    const frame = await withItsColours(own, colours, count * 16_667)
    own.close()
    if (isNew) encoder.configure(settings(frame.displayWidth, frame.displayHeight))
    const made = new Promise<{ readonly data: string; readonly key: boolean }>((done, fail) => waiting.push({ done, fail }))
    encoder.encode(frame, { keyFrame: key || isNew, [codec]: { quantizer } })
    frame.close()
    return { made, width, height, colours }
  }

  let line: Promise<unknown> = Promise.resolve()
  const encode = async (key: boolean, quantizer: number) => {
    const turn = line.then(() => encodeNewest(key, quantizer))
    line = turn.catch(() => undefined)
    const { made, ...shown } = await turn
    return { ...(await made), ...shown }
  }

  return { start, stop, encode }
}

const Picture = Schema.Struct({ data: Schema.String, key: Schema.Boolean, width: Schema.Int, height: Schema.Int, colours: Schema.Literals(['bt601', 'bt709']) })
/** What the hidden page answers, and what it says unasked. */
const Message = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Int),
    method: Schema.optional(Schema.String),
    params: Schema.optional(Schema.Struct({ payload: Schema.optional(Schema.String) })),
    error: Schema.optional(Schema.Struct({ message: Schema.String })),
    result: Schema.optional(
      Schema.Struct({
        // A picture, or what is left of an error or of nothing: read once it is known which.
        result: Schema.optional(Schema.Struct({ value: Schema.optional(Schema.Unknown) })),
        exceptionDetails: Schema.optional(
          Schema.Struct({ text: Schema.String, exception: Schema.optional(Schema.Struct({ description: Schema.optional(Schema.String) })) }),
        ),
      }),
    ),
  }),
)
const Told = Schema.fromJsonString(Schema.Struct({ number: Schema.Int, isNew: Schema.Boolean }))
const readPicture = Schema.decodeUnknownOption(Picture)
const readMessage = Schema.decodeUnknownOption(Message)
const readTold = Schema.decodeUnknownOption(Told)

/**
 * A page of the extension that nobody sees: not a tab, so neither a person nor an agent finds it among theirs.
 * Playwright does not know it either, hence the protocol by hand.
 */
const openHidden = async (context: BrowserContext, { onTold, onGone }: { readonly onTold: (text: string) => void; readonly onGone: () => void }) => {
  const browser = context.browser()
  if (browser === null) throw new Error('this browser lets nobody open a hidden page')
  const root = await browser.newBrowserCDPSession()
  const { targetId } = await root.send('Target.createTarget', { url: 'about:blank', hidden: true, background: true })
  const { sessionId } = await root.send('Target.attachToTarget', { targetId })
  const asked = new Map<number, { readonly done: (made: typeof Picture.Type | undefined) => void; readonly fail: (error: Error) => void }>()
  let count = 0
  let isOpen = true

  const gone = () => {
    if (!isOpen) return
    isOpen = false
    for (const { fail } of asked.values()) fail(new Error('the page that makes the video is gone'))
    asked.clear()
    onGone()
  }
  root.on('Target.detachedFromTarget', left => {
    if (left.sessionId === sessionId) gone()
  })
  root.on('Target.receivedMessageFromTarget', said => {
    if (said.sessionId !== sessionId) return
    const message = Option.getOrUndefined(readMessage(said.message))
    if (message?.method === 'Inspector.targetCrashed') gone()
    if (message?.method === 'Runtime.bindingCalled') onTold(message.params?.payload ?? '')
    if (message?.id === undefined) return
    const waiting = asked.get(message.id)
    asked.delete(message.id)
    const { exceptionDetails: thrown, result } = message.result ?? {}
    const why = message.error?.message ?? thrown?.exception?.description ?? thrown?.text
    if (why === undefined) waiting?.done(Option.getOrUndefined(readPicture(result?.value)))
    else waiting?.fail(new Error(why))
  })
  const send = (method: string, params: Record<string, string | boolean> = {}) => {
    if (!isOpen) return Promise.reject(new Error('the page that makes the video is gone'))
    const id = (count += 1)
    const { promise, resolve, reject } = Promise.withResolvers<typeof Picture.Type | undefined>()
    asked.set(id, { done: resolve, fail: reject })
    root.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) }).catch(reject)
    return promise
  }

  return {
    send,
    evaluate: (expression: string) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }),
    close: async () => {
      isOpen = false
      for (const { fail } of asked.values()) fail(new Error('the page that makes the video was closed'))
      asked.clear()
      await root.send('Target.closeTarget', { targetId }).catch(() => undefined)
      await root.detach().catch(() => undefined)
    },
  }
}

const targetOf = async (page: Page) => {
  const session = await page.context().newCDPSession(page)
  const { targetInfo } = await session.send('Target.getTargetInfo')
  // Not waited for: a page that hangs answers it only once it goes on.
  void session.detach().catch(() => undefined)
  return targetInfo.targetId
}

/** Makes the video in the browser of `context`, which `addTabVideo` prepared. `show` says of which page, one at a time. */
export const openTabVideo = async (context: BrowserContext, { codec, onGone }: { readonly codec: VideoCodec; readonly onGone: () => void }) => {
  let number = 0
  let onPicture: ((isNew: boolean) => void) | undefined
  const hidden = await openHidden(context, {
    onGone,
    onTold: text => {
      const said = Option.getOrUndefined(readTold(text))
      if (said?.number === number) onPicture?.(said.isNew)
    },
  })
  try {
    // Answered once the page is there: what an empty one was told before is lost with it.
    await hidden.send('Page.navigate', { url: `chrome-extension://${extension.id}/${PAGE}` })
    await hidden.send('Runtime.enable')
    await hidden.send('Runtime.addBinding', { name: 'told' })
    await hidden.evaluate(`(${inPage.toString()})(${JSON.stringify({ codec, name: videoCodecs[codec] })}).then(made => { globalThis.pictures = made })`)
  } catch (error) {
    await hidden.close()
    throw error
  }

  return {
    codec,
    /** The page as it looks by then, also when nothing changed since the one before. */
    encode: async ({ key, quantizer }: { readonly key: boolean; readonly quantizer: number }) => {
      const made = await hidden.evaluate(`pictures.encode(${key}, ${quantizer})`)
      if (made === undefined) throw new Error('the page that makes the video answered without a picture')
      return made
    },
    /** `onPicture` is called for each picture, with `isNew` when the one before was asked for. */
    show: async (
      page: Page,
      how: { readonly width: number; readonly height: number; readonly ratio: number; readonly onPicture: (isNew: boolean) => void },
    ) => {
      const mine = (number += 1)
      onPicture = how.onPicture
      // Asked each time: after three crashes of its graphics process, Chromium goes over to the processor.
      const colours = (await isDrawnOnCard(context)) ? 'bt709' : 'bt601'
      const asked: Asked = { target: await targetOf(page), width: how.width, height: how.height, ratio: how.ratio, colours, number: mine }
      await hidden.evaluate(`pictures.start(${JSON.stringify(asked)})`)
      return {
        stop: async () => {
          if (number === mine) onPicture = undefined
          await hidden.evaluate('pictures.stop()').catch(() => undefined)
        },
      }
    },
    close: hidden.close,
  }
}
