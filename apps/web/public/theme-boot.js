// The stored theme on <html> before the first frame: a classic script in <head> runs before the body is parsed, which
// the app's module script does not (the served CSP refuses inline scripts, so it is a file). It mirrors
// `PageTheme.apply` in src/web/theme.ts; the module repaints with the installation's `web.theme` once connected.
;(() => {
  try {
    const theme = JSON.parse(localStorage.getItem('notrecode.theme') ?? 'null')
    const modes = ['system', 'light', 'dark']
    const names = ['default', 'warm', 'contrast']
    if (theme === null || !modes.includes(theme.mode) || !names.includes(theme.name)) return
    const root = document.documentElement
    const scheme = theme.mode === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme.mode
    root.dataset.scheme = scheme
    root.dataset.schemeMode = theme.mode
    if (theme.name !== 'default') root.dataset.theme = theme.name
    root.style.colorScheme = scheme
  } catch {
    // Storage refused or a stale value: the module paints the default and the installation's choice.
  }
})()

// iOS home-screen app: the page never scrolls, rubber-bands or pinch-zooms as a whole; its panels scroll inside it.
;(() => {
  try {
    const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches
    if (!standalone || !/iPhone|iPad|iPod/.test(navigator.userAgent)) return
    const root = document.documentElement
    root.dataset.iosStandalone = ''
    // iOS 26 softens the first points under the status bar: the shell starts a little lower there.
    root.style.setProperty('--ios-top-extra', '24px')
    root.style.overscrollBehavior = 'none'
    root.style.touchAction = 'pan-x pan-y'
    addEventListener('gesturestart', event => event.preventDefault())
    // A window shorter than the screen (iOS 26 keeps a band under it) already clears the home indicator.
    const fit = () => {
      const portrait = innerHeight >= innerWidth
      const screenHeight = portrait ? Math.max(screen.height, screen.width) : Math.min(screen.height, screen.width)
      const gap = screenHeight - innerHeight
      if (gap > 20 && gap < 150) root.dataset.iosShort = ''
      else delete root.dataset.iosShort
    }
    fit()
    addEventListener('resize', fit)
    // The window can settle to its short height after this script ran, with no resize event (iOS 26+ home-screen app,
    // measured in the simulator: innerHeight 812 on a 874 screen, `fit` had marked nothing).
    for (const type of ['DOMContentLoaded', 'load', 'pageshow', 'orientationchange']) addEventListener(type, fit)
    for (const delay of [100, 500, 1500]) setTimeout(fit, delay)
  } catch {
    // An old WebKit without these APIs keeps the default behaviour.
  }
})()

// iPhone soft keyboard (Safari tab or home-screen app): iOS leaves the layout viewport at full height and scrolls the
// page to show the caret, which pushes the top bar off screen and hides a fixed menu under the keys. While the keyboard
// is up the shell is sized to what the person can see (`--app-height`, `data-keyboard`) and the page scroll is undone.
;(() => {
  try {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- narrowing: the listeners below close over the non-null viewport
    const view = visualViewport
    if (!/iPhone|iPod/.test(navigator.userAgent) || !view) return
    const root = document.documentElement
    // Safari tab and home-screen app differ: the tab's innerHeight shrinks with the keyboard, the app's may not. The
    // tallest visible height seen at this width is the keyboard-free one.
    let full = view.height
    let width = view.width
    const sync = () => {
      if (view.width !== width) {
        width = view.width
        full = view.height
      }
      full = Math.max(full, view.height)
      const open = full - view.height > 150
      if (open) {
        root.dataset.keyboard = ''
        root.style.setProperty('--app-height', `${Math.round(view.height)}px`)
        // The page cannot scroll, but iOS still pans the visible area inside it: the shell follows that pan.
        root.style.setProperty('--app-top', `${Math.round(view.offsetTop)}px`)
        if (scrollY !== 0) scrollTo(0, 0)
      } else {
        delete root.dataset.keyboard
        root.style.removeProperty('--app-height')
        root.style.removeProperty('--app-top')
      }
    }
    view.addEventListener('resize', sync)
    view.addEventListener('scroll', sync)
    sync()
  } catch {
    // An old WebKit without these APIs keeps the default behaviour.
  }
})()

// The page's first module, or one it imports, could not be fetched (the server went away between the page and its code): no
// code of the app runs then, so this script says so, waits until the server answers and loads the page again. Three
// reloads a minute at most: a build whose file is really missing stops there and leaves the link.
;(() => {
  const key = 'notrecode.start-reloads'
  const minute = 60_000
  const mayReload = () => {
    // oxlint-disable-next-line no-restricted-properties -- a plain script that runs because no module could load, so WallClock is out of reach
    const now = Date.now()
    try {
      const recent = JSON.parse(sessionStorage.getItem(key) ?? '[]').filter(at => now - at < minute)
      if (recent.length >= 3) return false
      sessionStorage.setItem(key, JSON.stringify([...recent, now]))
      return true
    } catch {
      // Without storage nothing counts the reloads, so none happens by itself.
      return false
    }
  }
  const say = words => {
    const app = document.getElementById('app')
    // The offline copy of the page already says what to do (`sw.js`).
    if (app === null || app.querySelector('[data-offline-shell]') !== null) return
    const line = document.createElement('p')
    line.setAttribute('role', 'status')
    line.dataset.startFailed = ''
    line.style.cssText = 'font:15px/1.6 system-ui,sans-serif;max-width:28rem;margin:20vh auto;padding:0 24px'
    const reload = document.createElement('a')
    reload.href = location.pathname + location.search
    reload.style.cssText = 'display:inline-block;padding:10px 0;color:inherit'
    reload.textContent = 'Reload the page'
    line.append(`${words} `, reload)
    app.replaceChildren(line)
  }
  const askAgain = pause =>
    setTimeout(async () => {
      const answers = await fetch('/', { cache: 'no-store' }).then(
        response => response.ok,
        () => false,
      )
      if (!answers) return askAgain(Math.min(pause * 2, 10_000))
      if (mayReload()) return location.reload()
      say('The page could not start: a part of its code is missing. If it stays this way, run `notre serve` again on the server.')
    }, pause)
  let failed = false
  addEventListener(
    'error',
    event => {
      if (failed || !(event.target instanceof HTMLScriptElement) || event.target.type !== 'module') return
      failed = true
      say('The server is not answering. The page starts by itself once it is back.')
      askAgain(500)
    },
    true,
  )
})()
