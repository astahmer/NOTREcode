/* oxlint-disable antislop/no-export-bag -- this module is the web test boot seam: `WebBoot` in the registry is what a checkout registers, and these are the harness helpers plugin tests call by name. */
import { registeredWebBoot } from './testing-registry.ts'

export type { Viewport } from './testing-registry.ts'

/**
 * The web test boot a plugin test drives: the real browser harness (`@notrecode/web-testing`), which spawns the checkout's
 * dev entry by path and runs Chromium against it. The implementation stays in `apps/web/test/web-boot.ts`; this contract
 * is what a plugin's `test/` holds on to, so it drives the real app without a dependency on the app (G6) or a cross-root
 * path (G12). The boot module is imported by URL on the first import of this subpath, so no package depends on the app.
 */
const bootModule = new URL('../../../apps/web/test/web-boot.ts', import.meta.url).href
await import(/* @vite-ignore */ bootModule)
const boot = registeredWebBoot()
if (boot === undefined) {
  throw new Error(
    'no web boot is registered for this test run: import `@notrecode/web-plugin/testing` from a checkout, whose `apps/web/test/web-boot.ts` registers one, or call `registerWebBoot` first.',
  )
}

export const platform = boot.platform
export const desktop = boot.desktop
export const phone = boot.phone
export const modKey = boot.modKey
export const openSession = boot.openSession
export const openLiveSession = boot.openLiveSession
export const liveTimeout = boot.liveTimeout
export const openThreads = boot.openThreads
export const openRowMenu = boot.openRowMenu
export const openSettings = boot.openSettings
export const settingsTab = boot.settingsTab
export const fill = boot.fill
export const press = boot.press
export const pressKey = boot.pressKey
export const click = boot.click
export const text = boot.text
export const composerValue = boot.composerValue
export const count = boot.count
export const seeText = boot.seeText
export const seeCount = boot.seeCount
export const seeAttached = boot.seeAttached
export const seeVisible = boot.seeVisible
export const openStatus = boot.openStatus
export const letGuestIn = boot.letGuestIn
export const foldContextColumn = boot.foldContextColumn
export const openFolds = boot.openFolds
export const pairedTools = boot.pairedTools
export const notreCli = boot.notreCli
export const stubCli = boot.stubCli
export const clearApprovalsChoice = boot.clearApprovalsChoice
export const scriptedTurns = boot.scriptedTurns
export const servedBundle = boot.servedBundle
export const builtCli = boot.builtCli
export const setupLeft: typeof boot.setupLeft = boot.setupLeft
export const runPageCommand = boot.runPageCommand
export const openPanel = boot.openPanel
export const paletteRow = boot.paletteRow
export const openMenu = boot.openMenu
export const pickOption = boot.pickOption
export const seeGone = boot.seeGone
export const waitStep = boot.waitStep
export const openPhonePanel = boot.openPhonePanel
export const pointAtServer = boot.pointAtServer
export const stopSupervisorOnClose = boot.stopSupervisorOnClose
export const writeScreenshotReported = boot.writeScreenshotReported
export const webmcpBrowser = boot.webmcpBrowser
export const checkout = boot.checkout
export const seePopoverContract = boot.seePopoverContract
export const servedSession = boot.servedSession
export const shootInto = boot.shootInto
export const startServe = boot.startServe
export const sceneCapture = boot.sceneCapture
export const paletteTools = boot.paletteTools
export const behindCheckout = boot.behindCheckout
export const git = boot.git
