/**
 * The page-wide save a full reload runs before it navigates (the open thread's reading place). The app's reload paths call
 * `saveBeforeReload`; a mounted view registers its save through `registerReloadSave`.
 */
type ReloadSave = () => void

declare global {
  // oxlint-disable-next-line no-var -- the global reload paths and the mounted plugin share; no module may own it
  var __notrecodeReloadSave: ReloadSave | undefined
}

/** Registers the mounted view's save for the page's next programmatic reload. */
export const registerReloadSave = (save: ReloadSave): void => {
  globalThis.__notrecodeReloadSave = save
}

/** Runs the registered reload save, if any, before the page reloads. */
export const saveBeforeReload = (): void => {
  globalThis.__notrecodeReloadSave?.()
}
