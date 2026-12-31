/* oxlint-disable notrecode/no-module-state -- the Playwright sidecar runs in its own child process, never in a reloaded server */
/**
 * The Playwright sidecar: one OS process owning one thread's browser and its tabs, driven by JSON lines on stdin and
 * answered on stdout. The supervisor (src/supervisor.ts) spawns it with the profile directory it made, and it dies with
 * the session's scope.
 *
 *   node --no-warnings sidecar.ts <profile directory>
 *   notre __browser-sidecar <profile directory>      (a shipped bundle, re-entering itself)
 *
 * Its first request says which browser: one it launches in that profile, or one that already runs, reached over the
 * Chrome DevTools Protocol. In a browser it did not start it touches only the tabs it opened itself.
 *
 * Plain Node and Playwright on purpose — this file runs in a child, before any Effect runtime or kernel exists, which is
 * why it reads `process` directly. It never opens the person's browser profile: the directory is the one it is given.
 */
import { Match, Schema } from 'effect'
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core'
import { webHostOf } from './address.ts'
import { isNear, openCapture } from './capture.ts'
import { makeDevToolsBridge } from './devtools-bridge.ts'
import { devToolsEdition, readDevTools, withoutTopLevelAwait } from './devtools-files.ts'
import {
  type BrowserInputEvent,
  type BrowserPlace,
  type BrowserTarget,
  type PictureCodec,
  type SidecarBody,
  type SidecarEvent,
  type SidecarReply,
  type VideoCodec,
  SidecarRequest,
} from './protocol.ts'
import { startOnCard } from './graphics.ts'
import { merged } from './input-events.ts'
import { makeMotion } from './motion.ts'
import { makeOnTheWay } from './on-the-way.ts'
import { makePictureFlow } from './picture-flow.ts'
import { playwrightVersion } from './playwright-version.ts'
import { addTabVideo, openTabVideo } from './tab-video.ts'
import { openEncoder } from './video.ts'

/** A chatty page cannot grow a snapshot's console or network buffer past this. */
const BUFFER_CAP = 100
/** Longest text kept for one console line or accessible name. */
const TEXT_CAP = 160
/** Longest address or title a tab reports. */
const ADDRESS_CAP = 2048
/**
 * The JPEG quality of a page at rest, and of a busy one on a sharp screen. At two pixels per CSS pixel, 15 keeps text as
 * readable as 70 does and weighs what a picture of one pixel per CSS pixel does; a Chrome reached over CDP can have that
 * one pixel only.
 */
const FRAME_QUALITY = { Launch: { calm: 70, busy: 15 }, Connect: { calm: 70, busy: 40 } }
/**
 * The JPEG quality of what a video is made from. The flaws of a lesser one move about under a page that scrolls: from 80
 * the same video weighs fifteen times what it does from 100, and takes twice as long to make. A Chrome on another machine
 * has a link to cross first, which carries two or three times as many of 80.
 */
const VIDEO_QUALITY = { near: 100, far: 80 }
/** How long the encoder stays open once nobody looks: who hides the page for a moment finds it again. */
const ENCODER_IDLE = 10_000
/** How long pictures stay JPEGs after an encoder failed: twice as long each time. */
const VIDEO_PAUSE = { first: 15_000, most: 300_000 }
/** Pixels per CSS pixel the browser started here draws with, as a Retina screen has. */
const PIXEL_RATIO = 2
/** How often the front tab's title is read while somebody looks. */
const TITLE_GAP = 1000
/** How long after a person's click or key a move to another host counts as theirs, as a browser's own user activation does. */
const PERSON_ACT = 5000
/** How long a browser may take to close itself. A frozen one never does: leaving this process then kills it. */
const CLOSE_CAP = 3000

/** The last argument in both forms above: a bundle's command line has the hidden command before it. */
const profileDir = process.argv.slice(2).at(-1)
/** Where a single-file `notre` finds the package it cannot carry; the supervisor names it. */
const packagesDir = process.env.NOTRECODE_BROWSER_PACKAGES ?? ''
const consoleEntries: Array<{ kind: string; text: string }> = []
const networkEntries: Array<{ url: string; method: string; status: number }> = []

/** What one request can answer: the values the supervisor decodes again, never a payload of its own choice. */
type SnapshotNode = { readonly ref: string; readonly role: string; readonly name: string }
type SnapshotValue = { readonly generation: number; readonly url: string; readonly title: string; readonly nodes: ReadonlyArray<SnapshotNode> }
type SidecarValue =
  | null
  | SnapshotValue
  | { readonly base64: string }
  | { readonly endpoint: string }
  | { readonly version: string }
  | ReadonlyArray<{ readonly kind: string; readonly text: string }>
  | ReadonlyArray<{ readonly url: string; readonly method: string; readonly status: number }>

interface Tab {
  readonly id: string
  readonly page: Page
  title: string
  loading: boolean
}

let target: BrowserTarget = { _tag: 'Launch' }
let video = false
let gpu = false
/** Set for a browser this process attached to: it is left running, only what was opened in it is closed. */
let attached: Browser | undefined
/** A Chrome reached over CDP can be on another machine. */
let isFar = false
let context: BrowserContext | undefined
let opening: Promise<BrowserContext> | undefined
let tabs: ReadonlyArray<Tab> = []
let active: Tab | undefined
let nextTab = 0
let size = { width: 1280, height: 800 }
let generation = 0
let personActedAt = Number.NEGATIVE_INFINITY
/** Hosts a `navigate` named, or a person went to: the guard asked a person about each one off this machine before the request came here. */
const named = new Set<string>()

const say = (line: SidecarReply | SidecarEvent) => {
  process.stdout.write(`${JSON.stringify(line)}\n`)
}

const clip = (text: string) => text.replaceAll(/\s+/gu, ' ').trim().slice(0, TEXT_CAP)

/** A failure no new snapshot helps with: it carries the step that does. */
class Refusal extends Error {
  readonly hint: string
  constructor(message: string, hint: string) {
    super(message)
    this.hint = hint
  }
}

type Playwright = typeof import('playwright-core')

/**
 * Loaded when a browser opens: a build leaves the package outside itself. A checkout and an installed bundle have it in
 * their `node_modules`; a single-file `notre` has none, so it is read from the folder the hint below installs it in.
 */
const loadPlaywright = (): Promise<Playwright> =>
  import('playwright-core').catch(() =>
    import(`${packagesDir}/node_modules/playwright-core/index.mjs`).catch(() => {
      const installed = `npx --yes playwright-core@${playwrightVersion} install --no-remove chromium`
      throw new Refusal(
        'this installation has no browser driver yet (the playwright-core package)',
        `With the person's yes, run \`npm install --prefix '${packagesDir}' playwright-core@${playwrightVersion} && ${installed}\` on the machine NOTREcode runs on, then navigate again.`,
      )
    }),
  )

/** The environment as it came, for each Chromium: `launch` moves this process's own temporary folder. */
const systemEnv = { ...process.env }

/**
 * Playwright's own answer names `npx playwright install`: another version than this one outside a checkout, and it removes
 * the browsers other projects use. This step installs exactly the version loaded here and keeps the others.
 */
const notStarted = (cause: unknown, { what, next } = { what: 'the browser program of this thread’s browser', next: 'navigate again' }) => {
  const said = cause instanceof Error ? cause.message : String(cause)
  const path = /Executable doesn't exist at ([^\r\n]+)/u.exec(said)?.[1]
  if (path === undefined) {
    // Playwright's message is the whole command and a stack; the program's own last word says why.
    const why = /FATAL:[^\]]*\] ?([^\r\n]+)/u.exec(said)?.[1] ?? said.split('\n')[0] ?? ''
    return new Refusal(`${what} did not start: ${why.trim().slice(0, 300)}`, `Put right what Chromium names here, then ${next}.`)
  }
  return new Refusal(
    `${what} is not installed: ${path.trim()}`,
    `With the person's yes, run \`npx --yes playwright-core@${playwrightVersion} install --no-remove chromium\` on the machine NOTREcode runs on, then ${next}.`,
  )
}

/** The browser started here has what it takes to make the video of its own pages. */
let isTabVideo = false

const launch = async ({ video, gpu }: { readonly video: boolean; readonly gpu: boolean }) => {
  if (profileDir === undefined) throw new Error('the sidecar needs the profile directory as its last argument')
  // Playwright's own working folder goes with the profile, also when this process is killed. The browser keeps the system's.
  process.env.TMPDIR = profileDir
  const { chromium } = await loadPlaywright()
  const start = ({ args = [], ...tabVideo }: { readonly channel?: string; readonly ignoreDefaultArgs?: Array<string>; readonly args?: Array<string> } = {}) =>
    chromium.launchPersistentContext(profileDir, {
      ...tabVideo,
      headless: true,
      viewport: size,
      deviceScaleFactor: PIXEL_RATIO,
      acceptDownloads: false,
      serviceWorkers: 'block',
      args: [
        // A capture has the pixels of the window, which only this sets: the page's own ratio above changes nothing in it.
        `--force-device-scale-factor=${PIXEL_RATIO}`,
        ...args,
      ],
      env: systemEnv,
      // `end` answers them: Playwright's own handlers close the browser and leave this process running for nothing.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    })
  if (video) {
    try {
      const { args, ignoreDefaultArgs } = await addTabVideo(`${profileDir}/live-view`)
      const startFull = (drawing: ReadonlyArray<string>) => start({ channel: 'chromium', ignoreDefaultArgs, args: [...args, ...drawing] })
      const opened = (gpu ? await startOnCard(startFull) : undefined) ?? (await startFull([]))
      isTabVideo = true
      return opened
    } catch {
      // Only the small Chromium is there: a second one makes the video of its pictures.
    }
  }
  return start().catch(error => {
    throw notStarted(error)
  })
}

const connect = async (endpoint: string, fresh: boolean) => {
  const { chromium } = await loadPlaywright()
  // The endpoint can hold a token, and Playwright's own message repeats it: only its host is named.
  const browser = await chromium.connectOverCDP(endpoint, { timeout: 15_000 }).catch(() => {
    const host = URL.canParse(endpoint) ? new URL(endpoint).host : 'the address given'
    throw new Refusal(
      `no browser answered the DevTools protocol at ${host}`,
      'Start that browser with `--remote-debugging-port=9222` (and a `--user-data-dir` of its own), check the tunnel to it if it is on another machine, then open the page again.',
    )
  })
  attached = browser
  browser.on('disconnected', () => browserGone('the browser it was attached to went away'))
  const own = fresh ? undefined : browser.contexts()[0]
  return own ?? browser.newContext({ viewport: size, acceptDownloads: false, serviceWorkers: 'block' })
}

let ending: Promise<void> | undefined

/** The browser went on its own, by a crash or by someone's hand: this process has nothing left to drive and says why. */
const browserGone = (why: string) => {
  if (ending !== undefined) return
  process.stderr.write(`${why}\n`)
  process.exit(1)
}

const place = (): BrowserPlace => ({
  tabs: tabs.map(tab => ({ id: tab.id, url: tab.page.url().slice(0, ADDRESS_CAP), title: tab.title.slice(0, TEXT_CAP) })),
  active: active?.id ?? '',
  loading: active?.loading ?? false,
  ...size,
})

let told = ''
const tellPlace = () => {
  const now = place()
  const text = JSON.stringify(now)
  if (text === told) return
  told = text
  say({ event: 'place', place: now })
}

let watching = false
/** Somebody who looks has a screen that shows a sharp picture. */
let sharp = false
type TabVideo = Awaited<ReturnType<typeof openTabVideo>>
interface Cast {
  readonly page: Page
  readonly width: number
  readonly height: number
  readonly ratio: number
  readonly quality: number
  /** The encoder that takes the pictures from the page itself; without one they come as JPEGs. */
  readonly by: TabVideo | undefined
  stop?: () => Promise<void>
}
let cast: Cast | undefined

const motion = makeMotion()
let light = false
let calmTimer: NodeJS.Timeout | undefined

let wanted: PictureCodec = 'jpeg'
/** Made by a second Chromium out of JPEGs, or by the page's own browser. */
type OpenEncoder = { readonly tab: TabVideo; readonly by: TabVideo } | { readonly tab: undefined; readonly by: Awaited<ReturnType<typeof openEncoder>> }
let encoder: OpenEncoder | undefined
/** This machine made no video, or too slowly, for what else it had to do: pictures are JPEGs until this one has rung. */
let videoTimer: NodeJS.Timeout | undefined
let videoPause = VIDEO_PAUSE.first
let encoderTimer: NodeJS.Timeout | undefined

const flow = makePictureFlow({
  send: frame => say({ event: 'frame', frame }),
  isCalm: () => motion.left(performance.now()) === 0,
  onEncoderFailed: error => void dropEncoder(error),
})

const closeEncoder = async () => {
  // oxlint-disable-next-line antislop/no-passthrough-variable -- nobody else may use it while it closes
  const open = encoder
  encoder = undefined
  if (open === undefined) return
  flow.use(undefined)
  // The page's last picture went with it.
  if (open.tab !== undefined) flow.forget()
  await open.by.close().catch(() => undefined)
}

const noVideo = (error: unknown) => {
  clearTimeout(videoTimer)
  videoTimer = setTimeout(() => {
    videoTimer = undefined
    void syncEncoder()
  }, videoPause)
  videoPause = Math.min(videoPause * 2, VIDEO_PAUSE.most)
  // Playwright's message is the whole command and a stack.
  say({ event: 'videoOff', why: (error instanceof Error ? error.message : String(error)).split('\n')[0]?.slice(0, 300) ?? '' })
}

const dropEncoder = async (error: unknown) => {
  if (ending !== undefined) return
  // The page's own browser failed at it: from now on a second one does it.
  if (encoder?.tab === undefined) noVideo(error)
  else isTabVideo = false
  await syncEncoder()
}

const makeTabVideo = async (codec: VideoCodec): Promise<OpenEncoder | undefined> => {
  if (!isTabVideo || context === undefined) return undefined
  try {
    const tab = await openTabVideo(context, { codec, onGone: () => void dropEncoder('the encoder stopped') })
    return { tab, by: tab }
  } catch {
    isTabVideo = false
    return undefined
  }
}

const makeVideo = async (codec: VideoCodec): Promise<OpenEncoder> => {
  const { chromium } = await loadPlaywright()
  const by = await openEncoder(chromium, {
    folder: `${profileDir}/encoder`,
    env: systemEnv,
    codec,
    onGone: () => void dropEncoder('the encoder stopped'),
  })
  return { tab: undefined, by }
}

const moveEncoder = async () => {
  const codec = watching && videoTimer === undefined && wanted !== 'jpeg' ? wanted : undefined
  const isSame = codec === encoder?.by.codec && (encoder?.tab === undefined || isTabVideo)
  if (isSame || ending !== undefined) return
  await closeEncoder()
  if (codec !== undefined) {
    try {
      const opened = (await makeTabVideo(codec)) ?? (await makeVideo(codec))
      encoder = opened
      flow.use(opened.by)
    } catch (error) {
      noVideo(error)
    }
  }
  await weigh()
  await syncCast()
}

let encoderLine: Promise<void> = Promise.resolve()
/** One move of the encoder at a time. Until it is open, and when it does not open, pictures go as JPEG. */
const syncEncoder = () => {
  encoderLine = encoderLine.then(moveEncoder)
  return encoderLine
}

/**
 * A busy page comes as fast as it can, and as good as it gets once it is still. Without an encoder that takes a lighter
 * JPEG; a capture starts anew in a frame's time.
 */
const weigh = async (): Promise<void> => {
  const left = motion.left(performance.now())
  const isLight = sharp && encoder === undefined && left > 0
  const isChanged = isLight !== light
  light = isLight
  clearTimeout(calmTimer)
  if (left > 0) calmTimer = setTimeout(() => void weigh(), left)
  else flow.calmed()
  if (isChanged) await syncCast()
}

/** The capture follows the front tab, its size and how good its pictures are: Chromium scales pictures to the size a capture started with. */
const moveCast = async () => {
  const page = watching ? active?.page : undefined
  const ratio = sharp ? PIXEL_RATIO : 1
  const by = encoder?.tab
  const quality = encoder === undefined ? FRAME_QUALITY[target._tag][light ? 'busy' : 'calm'] : VIDEO_QUALITY[isFar ? 'far' : 'near']
  const isSame =
    cast?.page === page && cast?.width === size.width && cast.height === size.height && cast.ratio === ratio && cast.quality === quality && cast.by === by
  if (isSame) return
  const stop = cast?.stop
  cast = undefined
  await stop?.()
  if (page === undefined || page.isClosed()) {
    flow.forget()
    return
  }
  const mine: Cast = { page, ...size, ratio, quality, by }
  cast = mine
  const pixels = mine.width * mine.height * ratio * ratio
  if (by !== undefined) {
    const capture = await by
      .show(page, {
        ...size,
        ratio,
        onPicture: isNew => {
          if (cast !== mine) return
          motion.came(performance.now())
          if (isNew) flow.came({ width: mine.width, height: mine.height, pixels })
          void weigh()
        },
      })
      .catch((error: unknown) => {
        if (!page.isClosed() && encoder?.tab === by) void dropEncoder(error)
        throw error
      })
    mine.stop = capture.stop
    return
  }
  const capture = await openCapture(page, {
    width: size.width * ratio,
    height: size.height * ratio,
    quality,
    onPicture: picture => {
      if (cast !== mine) return
      motion.came(performance.now())
      flow.came({ ...picture, pixels })
      void weigh()
    },
  })
  mine.stop = capture.stop
}

/** How long until a capture that did not start is tried again: twice as long each time, from the first on once one did. */
const CAST_AGAIN = { first: 30, most: 2000 }
let castTimer: NodeJS.Timeout | undefined
let castPause = CAST_AGAIN.first
let castLine: Promise<void> = Promise.resolve()
/** One move of the capture at a time: a tab, a size and a viewer can change together. */
const syncCast = () => {
  castLine = castLine.then(moveCast).then(
    () => {
      castPause = CAST_AGAIN.first
    },
    () => {
      cast = undefined
      clearTimeout(castTimer)
      // Chromium captures no page that is just moving to another site, and says nothing once it could.
      castTimer = setTimeout(() => void syncCast(), castPause)
      castPause = Math.min(castPause * 2, CAST_AGAIN.most)
    },
  )
  return castLine
}

const refreshTitle = async (tab: Tab) => {
  tab.title = await tab.page.title().catch(() => tab.title)
  tellPlace()
}

/**
 * A script renames its page without an event Playwright reports, and Chromium's own `targetInfoChanged` skips some: the
 * front tab's title is read again after each act, and each second while somebody looks.
 */
let readingTitle = false
const followTitle = () => {
  if (active === undefined || readingTitle) return
  // A page that is busy answers late: it is asked once, not once a second.
  readingTitle = true
  void refreshTitle(active).finally(() => {
    readingTitle = false
  })
}
let titleTimer: NodeJS.Timeout | undefined

const remember = <A>(entries: Array<A>, entry: A) => {
  entries.push(entry)
  if (entries.length > BUFFER_CAP) entries.shift()
}

const select = async (tab: Tab | undefined) => {
  active = tab
  if (tab !== undefined) {
    // A popup has its own size until it is shown here.
    await tab.page.setViewportSize(size).catch(() => undefined)
    await tab.page.bringToFront().catch(() => undefined)
  }
  tellPlace()
  await syncCast()
}

/** Follows one page of ours: its tab, its console and requests, and the popups it opens. */
const adopt = (page: Page): Tab => {
  const known = tabs.find(tab => tab.page === page)
  if (known !== undefined) return known
  nextTab += 1
  const tab: Tab = { id: `t${nextTab}`, page, title: '', loading: false }
  tabs = [...tabs, tab]
  page.on('console', message => remember(consoleEntries, { kind: message.type(), text: clip(message.text()) }))
  page.on('pageerror', error => remember(consoleEntries, { kind: 'pageerror', text: clip(String(error)) }))
  page.on('response', response =>
    remember(networkEntries, { url: response.url().slice(0, ADDRESS_CAP), method: response.request().method(), status: response.status() }),
  )
  const settle = (loading: boolean) => {
    tab.loading = loading
    void refreshTitle(tab)
  }
  page.on('requestfailed', request => {
    remember(networkEntries, { url: request.url().slice(0, ADDRESS_CAP), method: request.method(), status: 0 })
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) settle(false)
  })
  page.on('request', request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) settle(true)
  })
  page.on('load', () => settle(false))
  page.on('framenavigated', frame => {
    if (frame !== page.mainFrame()) return
    const host = webHostOf(page.url())
    if (host !== undefined && performance.now() - personActedAt < PERSON_ACT) named.add(host.name)
    void refreshTitle(tab)
  })
  page.on('domcontentloaded', () => void refreshTitle(tab))
  page.on('popup', popup => void select(adopt(popup)))
  page.on('crash', () => {
    // A crashed page answers nothing any more, so its tab goes; the next call gets a new one.
    remember(consoleEntries, { kind: 'pageerror', text: `the page ${clip(page.url())} crashed and its tab was closed` })
    void page.close().catch(() => undefined)
  })
  page.on('close', () => {
    tabs = tabs.filter(each => each !== tab)
    if (cast?.page === page) cast = undefined
    void (active === tab ? select(tabs.at(-1)) : Promise.resolve(tellPlace()))
  })
  return tab
}

const openContext = () => {
  opening ??= (async () => {
    const opened = target._tag === 'Launch' ? await launch({ video, gpu }) : await connect(target.endpoint, target.fresh)
    context = opened
    if (target._tag === 'Launch') opened.on('close', () => browserGone('the browser stopped'))
    return opened
  })()
  // A browser that did not open is asked for again by the next request, not remembered as broken.
  opening.catch(() => {
    opening = undefined
  })
  return opening
}

const currentTab = async () => {
  if (active !== undefined) return active
  const opened = await openContext()
  // A launched browser starts with one empty page; in one that was running, every page there is somebody's.
  const first = target._tag === 'Launch' ? opened.pages()[0] : undefined
  const page = first ?? (await opened.newPage())
  // Asked of a page of ours that is still empty.
  if (target._tag === 'Connect') isFar = !(await isNear(page).catch(() => false))
  const tab = adopt(page)
  await select(tab)
  return tab
}

const currentPage = async () => (await currentTab()).page

/** Refs are minted per snapshot (`g<generation>e<n>`), so a ref from an older snapshot matches no element: it is stale. */
const readSnapshot = async () => {
  const open = await currentPage()
  generation += 1
  const nodes = await open.evaluate((current: number) => {
    const implicit = (tagName: string, type: string | null) => {
      if (tagName === 'input') return type === 'checkbox' ? 'checkbox' : 'textbox'
      if (tagName === 'a') return 'link'
      if (tagName === 'button') return 'button'
      if (tagName === 'select') return 'combobox'
      if (tagName === 'textarea') return 'textbox'
      return 'generic'
    }
    const selector = 'a[href], button, input, select, textarea, [role]'
    return Array.from(document.querySelectorAll(selector))
      .slice(0, 200)
      .map((element, index) => {
        const ref = `g${current}e${index + 1}`
        element.setAttribute('data-notrecode-ref', ref)
        const tag = element.tagName.toLowerCase()
        const role = element.getAttribute('role') ?? implicit(tag, element.getAttribute('type'))
        const labelled = element.getAttribute('aria-label')
        const text = element instanceof HTMLElement ? element.innerText : element.textContent
        const name = (labelled ?? text ?? element.getAttribute('placeholder') ?? '').replaceAll(/\s+/gu, ' ').trim().slice(0, 160)
        return { ref, role, name }
      })
  }, generation)
  return { generation, url: open.url(), title: await open.title(), nodes }
}

const targetOf = async (ref: string) => {
  if (!/^g\d+e\d+$/u.test(ref)) throw new Error(`ref ${ref} is not a ref a snapshot minted; take a new snapshot`)
  const open = await currentPage()
  const locator = open.locator(`[data-notrecode-ref="${ref}"]`).first()
  if ((await locator.count()) === 0) throw new Error(`ref ${ref} is stale or unknown: the page changed, take a new snapshot`)
  return locator
}

/** A redirect, a link or a script can take the page to another host: one that nobody approved is left again, and not shown. */
const checkPlace = async () => {
  const page = active?.page
  const address = page?.url() ?? ''
  if (page === undefined || address === '' || /^(?:about|chrome-error):/u.test(address)) return
  const host = webHostOf(address)
  if (host !== undefined && (host.local || named.has(host.name))) return
  await page.goto('about:blank').catch(() => undefined)
  consoleEntries.length = 0
  throw new Refusal(
    `the page went to ${address.slice(0, ADDRESS_CAP)}, which nobody approved, so the browser left it for an empty page`,
    'Open that address with `browser.navigate`: it asks a person first. Or navigate back to your own page.',
  )
}

const hostToOpen = (url: string) => {
  const host = webHostOf(url)
  if (host === undefined) throw new Refusal(`this browser does not open ${url}`, 'Give an address that starts with http:// or https://.')
  return host
}

const pressed = new Set<string>()

const keyDown = async (page: Page, key: string) => {
  try {
    await page.keyboard.down(key)
    pressed.add(key)
  } catch {
    // A key this keyboard layout has no place for (é, ß, 漢) still types its character; a key with only a name does nothing.
    if ([...key].length === 1) await page.keyboard.insertText(key)
  }
}

/** With four a page follows the hand frame by frame; with two or three it still skips some, and more bring nothing. */
const wheel = makeOnTheWay(4)

const act = (page: Page, event: BrowserInputEvent): Promise<void> =>
  Match.valueTags(event, {
    Move: ({ x, y }) => page.mouse.move(x, y),
    Down: async ({ x, y, button, clicks }) => {
      await page.mouse.move(x, y)
      await page.mouse.down({ button, clickCount: clicks })
    },
    Up: async ({ x, y, button, clicks }) => {
      await page.mouse.move(x, y)
      await page.mouse.up({ button, clickCount: clicks })
    },
    Wheel: ({ x, y, dx, dy }) =>
      wheel.give(async () => {
        await Promise.all([page.mouse.move(x, y), page.mouse.wheel(dx, dy)])
      }),
    KeyDown: ({ key }) => keyDown(page, key),
    KeyUp: async ({ key }) => {
      if (pressed.delete(key)) await page.keyboard.up(key)
    },
    Text: ({ text }) => page.keyboard.insertText(text),
  })

const tabNamed = (id: string) => {
  const tab = tabs.find(each => each.id === id)
  if (tab === undefined) throw new Refusal(`this browser has no tab ${id}`, `Name one it has: ${tabs.map(each => each.id).join(', ') || 'none is open'}.`)
  return tab
}

const nodeFiles = () => import('node:fs/promises')

/** The name of the copy, and of its address: which DevTools they are, and which way they were changed. */
const devToolsCopy = `${playwrightVersion}-${devToolsEdition}`

/**
 * Chrome's DevTools as files, in this installation's home: copied out of Chromium the first time somebody opens them, and
 * again for each new version. The folder takes its name last, so one that is there is whole.
 */
const copyDevTools = async () => {
  const { access, mkdir, readdir, rename, rm, writeFile } = await nodeFiles()
  const folder = `${packagesDir}/devtools`
  const copy = `${folder}/${devToolsCopy}`
  const isThere = () =>
    access(copy).then(
      () => true,
      () => false,
    )
  if (await isThere()) return
  const { chromium } = await loadPlaywright()
  const files = await readDevTools(chromium, { folder: `${profileDir}/devtools`, env: systemEnv }).catch(error => {
    throw notStarted(error, { what: 'the full Chromium, which carries Chrome’s DevTools,', next: 'open DevTools again' })
  })
  const part = `${folder}/.part-${process.pid}`
  try {
    for (const { path, base64 } of files) {
      const file = `${part}/${path}`
      await mkdir(file.slice(0, file.lastIndexOf('/')), { recursive: true })
      const bytes = Buffer.from(base64, 'base64')
      await writeFile(file, path.endsWith('.js') ? withoutTopLevelAwait(path, bytes.toString('utf8')) : bytes)
    }
    // Another thread's sidecar can have copied the same files meanwhile.
    await rename(part, copy).catch(async error => {
      if (!(await isThere())) throw error
    })
  } finally {
    await rm(part, { recursive: true, force: true })
  }
  // The copies of earlier versions, by the name this function gave them; anything else in the folder is not its own.
  const earlier = (await readdir(folder)).filter(name => /^\d+\.\d+\.\d+(?:-\d+)?$/u.test(name) && name !== devToolsCopy)
  for (const name of earlier) await rm(`${folder}/${name}`, { recursive: true, force: true })
}

/** The DevTools windows open on this browser's tabs, by the name each gave itself. */
const inspectors = new Map<string, { readonly session: CDPSession; readonly bridge: ReturnType<typeof makeDevToolsBridge> }>()

const inspect = async (window: string, tab: Tab) => {
  if (packagesDir === '')
    throw new Refusal(
      'this installation has no folder to keep Chrome’s DevTools in',
      'Set `NOTRECODE_HOME` to a folder NOTREcode can write in, then restart the server.',
    )
  await copyDevTools()
  const session = await tab.page.context().newCDPSession(tab.page)
  const bridge = makeDevToolsBridge({
    session,
    say: text => say({ event: 'devtools', window, text }),
    onPersonActs: () => {
      personActedAt = performance.now()
    },
  })
  session.on('event', ({ method, params }) => bridge.fromPage({ method, params: { ...params } }))
  session.on('close', () => {
    if (inspectors.delete(window)) say({ event: 'devtools', window, text: null })
  })
  inspectors.set(window, { session, bridge })
}

const dispatch = async (request: SidecarBody): Promise<SidecarValue> => {
  switch (request.method) {
    case 'open':
      target = request.target
      video = request.video
      gpu = request.gpu
      await currentTab()
      return null
    case 'navigate': {
      const host = hostToOpen(request.url)
      const open = await currentPage()
      named.add(host.name)
      // The page's own load event, never a timer: a caller whose navigate returned has a page it can snapshot.
      await open.goto(request.url, { waitUntil: 'load', timeout: 20_000 })
      return null
    }
    case 'visit': {
      const host = hostToOpen(request.url)
      const open = await currentPage()
      named.add(host.name)
      personActedAt = performance.now()
      await open.goto(request.url, { waitUntil: 'commit', timeout: 20_000 })
      return null
    }
    case 'snapshot':
      return readSnapshot()
    case 'click': {
      const found = await targetOf(request.ref)
      await found.click({ timeout: 10_000 })
      followTitle()
      return null
    }
    case 'fill': {
      const found = await targetOf(request.ref)
      await found.fill(request.value, { timeout: 10_000 })
      followTitle()
      return null
    }
    case 'input': {
      if (request.events.some(event => event._tag !== 'Move' && event._tag !== 'Wheel')) personActedAt = performance.now()
      const open = await currentPage()
      if (request.events.some(event => event._tag !== 'Move')) {
        motion.acted(performance.now())
        await weigh()
      }
      for (const event of request.events) {
        // A click or a key means the page as the wheel left it.
        if (event._tag !== 'Wheel' && event._tag !== 'Move') await wheel.answered()
        await act(open, event)
      }
      return null
    }
    case 'history': {
      const open = await currentPage()
      if (request.person) personActedAt = performance.now()
      if (request.step === 'back') await open.goBack({ waitUntil: 'commit', timeout: 20_000 })
      if (request.step === 'forward') await open.goForward({ waitUntil: 'commit', timeout: 20_000 })
      if (request.step === 'reload') await open.reload({ waitUntil: 'commit', timeout: 20_000 })
      return null
    }
    case 'newTab': {
      const opened = await openContext()
      await select(adopt(await opened.newPage()))
      return null
    }
    case 'selectTab':
      await select(tabNamed(request.tab))
      return null
    case 'closeTab':
      await tabNamed(request.tab).page.close()
      return null
    case 'viewport':
      size = { width: request.width, height: request.height }
      await (await currentPage()).setViewportSize(size)
      tellPlace()
      await syncCast()
      return null
    case 'watch': {
      flow.allow(request)
      const isSame = watching === request.on && sharp === request.sharp && wanted === request.codec
      if (isSame) return null
      watching = request.on
      sharp = request.sharp
      wanted = request.codec
      clearInterval(titleTimer)
      titleTimer = watching ? setInterval(followTitle, TITLE_GAP) : undefined
      clearTimeout(encoderTimer)
      if (watching) void syncEncoder()
      else encoderTimer = setTimeout(() => void syncEncoder(), ENCODER_IDLE)
      await weigh()
      await syncCast()
      return null
    }
    case 'screenshot': {
      const open = await currentPage()
      return { base64: (await open.screenshot({ type: 'png', scale: 'css' })).toString('base64') }
    }
    case 'inspect':
      await inspect(request.window, tabNamed(request.tab))
      return { version: devToolsCopy }
    case 'inspecting': {
      const bridge = inspectors.get(request.window)?.bridge
      for (const text of request.messages) bridge?.fromWindow(text)
      return null
    }
    case 'inspected': {
      const session = inspectors.get(request.window)?.session
      inspectors.delete(request.window)
      await session?.detach().catch(() => undefined)
      return null
    }
    case 'console':
      return [...consoleEntries]
    case 'network':
      return [...networkEntries]
    case 'close':
      return null
    default:
      throw new Error('unknown sidecar method')
  }
}

/** Ends what this process opened: the whole browser it launched, or only its own tabs in one that was running before. */
const close = async () => {
  const opened = tabs.map(tab => tab.page)
  tabs = []
  active = undefined
  const encoderClosed = closeEncoder()
  if (attached === undefined) {
    await Promise.all([context?.close(), encoderClosed])
    return
  }
  await encoderClosed
  await Promise.all(opened.map(page => page.close().catch(() => undefined)))
  if (target._tag === 'Connect' && target.fresh) await context?.close().catch(() => undefined)
}

/** Closes the browser and leaves. Playwright kills the whole process group of a browser it launched when this process exits. */
const end = () => {
  ending ??= Promise.race([close().catch(() => undefined), new Promise<void>(resolve => setTimeout(resolve, CLOSE_CAP))])
  return ending
}

const agentCalls: ReadonlySet<SidecarBody['method']> = new Set(['navigate', 'click', 'fill', 'snapshot', 'screenshot', 'console', 'network'])
const windowCalls: ReadonlySet<SidecarBody['method']> = new Set(['inspect', 'inspecting', 'inspected'])

/** An agent's call is checked for where the page is before and after, and waits for the one before it. */
const isAgents = (body: SidecarBody) => agentCalls.has(body.method) || ('person' in body && !body.person)

const laneOf = (body: SidecarBody) => {
  if (windowCalls.has(body.method)) return 'devtools'
  return isAgents(body) ? 'agent' : 'person'
}

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(SidecarRequest))

/**
 * An agent's calls run one after the other, and a person's in another line: their click never waits for an agent's page to
 * load. DevTools has the third, so that it answers while a page it stopped at a breakpoint holds the other two up.
 */
const lines = { agent: Promise.resolve(), person: Promise.resolve(), devtools: Promise.resolve() }
let buffer = ''
/** The person's events still in line, up to the next request of another kind: a page slower than their hand takes them merged. */
let gathered: Array<BrowserInputEvent> = []

const answer = async ({ id, body }: SidecarRequest) => {
  try {
    const checked = isAgents(body)
    if (checked && body.method !== 'navigate') await checkPlace()
    const value = await dispatch(body)
    // Again after it: what was read from a page that has moved on since is not answered.
    if (checked) await checkPlace()
    if (body.method === 'close') {
      await end()
      say({ id, ok: true, value: null })
      process.exit(0)
    }
    say({ id, ok: true, value })
  } catch (error) {
    say({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof Refusal ? { hint: error.hint } : {}),
    })
  }
}

/** Takes whatever `batch` holds once its turn comes; the requests behind it that added to it find it empty. */
const useGathered = (id: number, batch: Array<BrowserInputEvent>) => {
  lines.person = lines.person.then(() => answer({ id, body: { method: 'input', events: merged(batch.splice(0)) } }))
}

const accept = (line: string) => {
  const decoded = decode(line)
  if (decoded._tag === 'None') {
    say({ id: 0, ok: false, error: 'the sidecar reads one JSON request per line; this line is not one' })
    return
  }
  const request = decoded.value
  // Never behind a page that does not load: whoever closes a browser wants it gone now, and pictures of a stuck page go on.
  if (request.body.method === 'close' || request.body.method === 'watch') {
    void answer(request)
    return
  }
  const lane = laneOf(request.body)
  if (request.body.method === 'input') {
    gathered.push(...request.body.events)
    useGathered(request.id, gathered)
    return
  }
  if (lane === 'person') gathered = []
  lines[lane] = lines[lane].then(() => answer(request))
}

/** Serves the requests on stdin until they end. Exported, so a bundle re-enters it as `notre __browser-sidecar`. */
export const runSidecar = () => {
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    buffer += chunk
    let at = buffer.indexOf('\n')
    while (at >= 0) {
      const line = buffer.slice(0, at).trim()
      buffer = buffer.slice(at + 1)
      if (line.length > 0) accept(line)
      at = buffer.indexOf('\n')
    }
  })

  // The parent is gone (a closed scope, a crash) or asks to stop: take the browser down too instead of orphaning Chromium.
  const leave = async () => {
    await end()
    process.exit(0)
  }
  process.stdin.on('end', leave)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, leave)
}

// A source checkout runs this file; a bundle loads it as an entry and calls `runSidecar` itself.
if (process.argv[1]?.endsWith('sidecar.ts') === true) runSidecar()
