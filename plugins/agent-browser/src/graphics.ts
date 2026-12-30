import type { BrowserContext } from 'playwright-core'

/**
 * Lets the graphics card draw the pages. Without a screen Chromium draws on the processor, also on a machine that has a
 * card, unless it is told which driver to use. Only Linux needs this, and there a card is a file that an account may open.
 */

/**
 * OpenGL, straight from the driver. On the card this was measured on, Vulkan draws fewer pictures than the processor. Videos
 * are still decoded by the processor: a page that reads a picture the card decoded gets a black one.
 */
const onCard = ['--use-angle=gl-egl', '--ignore-gpu-blocklist', '--disable-accelerated-video-decode']

/** Whether this account may open a card listed in `folder`. */
const hasCard = async (folder: string) => {
  // oxlint-disable-next-line no-restricted-imports -- the sidecar's child has no Effect runtime
  const { access, constants, readdir } = await import('node:fs/promises')
  const names = await readdir(folder).catch(() => [])
  const usable = await Promise.all(
    names
      .filter(name => name.startsWith('renderD'))
      .map(name =>
        access(`${folder}/${name}`, constants.R_OK | constants.W_OK).then(
          () => true,
          () => false,
        ),
      ),
  )
  return usable.includes(true)
}

const graphicsOf = async (context: BrowserContext) => {
  const session = await context.browser()?.newBrowserCDPSession()
  const info = await session?.send('SystemInfo.getInfo')
  await session?.detach()
  return info?.gpu
}

/** Whether the pages of this browser go through OpenGL now, instead of Chromium's own way to draw on the processor. */
export const isDrawnOnCard = async (context: BrowserContext) => {
  const graphics = await graphicsOf(context)
  return String(graphics?.featureStatus?.gpu_compositing).startsWith('enabled')
}

/**
 * Starts a browser whose pages the card draws, or answers `undefined`: there is no card, the browser does not start with it,
 * or the system's driver has none behind it and draws on the processor, which Chromium does faster itself.
 */
export const startOnCard = async (start: (args: ReadonlyArray<string>) => Promise<BrowserContext>, folder = '/dev/dri') => {
  if (!(await hasCard(folder))) return undefined
  const context = await start(onCard).catch(() => undefined)
  if (context === undefined) return undefined
  const graphics = await graphicsOf(context).catch(() => undefined)
  const renderer = String(graphics?.auxAttributes?.glRenderer ?? '')
  if (renderer !== '' && !/llvmpipe|softpipe|swrast|SwiftShader/iu.test(renderer)) return context
  await context.close()
  return undefined
}
