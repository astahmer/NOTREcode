// The stored theme on <html> before the first frame: a classic script in <head> runs before the body is parsed, which
// the app's module script does not (the served CSP refuses inline scripts, so it is a file). It mirrors
// `PageTheme.apply` in packages/web-plugin/src/theme.ts; the module repaints with the installation's `web.theme` once connected.
;(() => {
  try {
    const theme = JSON.parse(localStorage.getItem('notrecode.theme') ?? 'null')
    const modes = ['system', 'light', 'dark']
    if (theme === null || !modes.includes(theme.mode) || typeof theme.name !== 'string') return
    const root = document.documentElement
    const scheme = theme.mode === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme.mode
    root.dataset.scheme = scheme
    root.dataset.schemeMode = theme.mode
    if (theme.name !== 'default') root.dataset.theme = theme.name
    root.style.colorScheme = scheme
    // A plugin's theme: its rules as painted last, kept only for the theme they name (`cachedCss`).
    const css = localStorage.getItem('notrecode.theme.css')
    if (css === null || !css.includes(`[data-theme="${theme.name}"]`)) return
    document.head.append(Object.assign(document.createElement('style'), { id: 'notre-theme-contributed', textContent: css }))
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

// Soft keyboard on a touch screen: `<html>` carries `data-keyboard` while the visible part is much shorter than it is
// at this width, and `data-keyboard-down` while the keyboard is known to be away. iOS focuses a field the page picked
// (New's composer) with no keyboard, and the phone bar must stay on screen then (`phone-nav.ts`). iPhone Safari leaves
// the layout viewport at full height and scrolls the page to show the caret, so there the shell is sized to what the
// person can see (`--app-height`, `--app-top`) and the page scroll is undone; Android resizes the page itself. A pinch
// zoom shrinks the visible part too without being a keyboard, so heights and width compare at scale 1.
;(() => {
  try {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- narrowing: the listeners below close over the non-null viewport
    const view = visualViewport
    const iphone = /iPhone|iPod/.test(navigator.userAgent)
    if (!view || ((navigator.maxTouchPoints ?? 0) === 0 && !iphone)) return
    const root = document.documentElement
    // Safari tab and home-screen app differ: the tab's innerHeight shrinks with the keyboard, the app's may not. The
    // tallest visible height seen at this width is the keyboard-free one.
    let full = view.height * view.scale
    let width = Math.round(view.width * view.scale)
    // A turn of the phone while the keyboard is up: the first height at the new width is the short one, so the
    // keyboard-free height is unknown until the page grows by more than 150 there.
    let unknown = 0
    const sync = () => {
      const height = view.height * view.scale
      const screenWidth = Math.round(view.width * view.scale)
      if (screenWidth !== width) {
        width = screenWidth
        full = height
        unknown = root.dataset.keyboard !== undefined || unknown !== 0 ? height : 0
      } else if (unknown !== 0 && height - unknown > 150) {
        unknown = 0
        full = height
      }
      if (unknown !== 0) {
        delete root.dataset.keyboard
        delete root.dataset.keyboardDown
        if (iphone) {
          root.style.removeProperty('--app-height')
          root.style.removeProperty('--app-top')
        }
        return
      }
      full = Math.max(full, height)
      const open = full - height > 150
      if (open) {
        root.dataset.keyboard = ''
        delete root.dataset.keyboardDown
        if (iphone) {
          root.style.setProperty('--app-height', `${Math.round(view.height)}px`)
          // The page cannot scroll, but iOS still pans the visible area inside it: the shell follows that pan.
          root.style.setProperty('--app-top', `${Math.round(view.offsetTop)}px`)
          if (scrollY !== 0) scrollTo(0, 0)
        }
      } else {
        delete root.dataset.keyboard
        root.dataset.keyboardDown = ''
        if (iphone) {
          root.style.removeProperty('--app-height')
          root.style.removeProperty('--app-top')
        }
      }
    }
    view.addEventListener('resize', sync)
    view.addEventListener('scroll', sync)
    // The keyboard can go while the page is hidden, with no resize told to it.
    addEventListener('pageshow', sync)
    document.addEventListener('visibilitychange', sync)
    sync()
  } catch {
    // An old WebKit without these APIs keeps the default behaviour.
  }
})()

// Code of the page that could not be fetched (the server went away between the page and its code). Two jobs, one question
// to the server. The count: each load that was cut off (`notrecode:code-missed`, `chunk-tries.ts`) is told to the server
// once it answers, which writes it in its log. The start: when the first module, or code the start needs
// (`notrecode:start-cut`, `entry.ts`), did not arrive, the page says so and loads again once the server answers, which
// also takes a newer build when the old file is gone. Never over a field the person may have typed in, and three times
// in ten minutes at most for one file, waiting longer each time: then it stops and leaves the link.
;(() => {
  const key = 'notrecode.start-reloads'
  const tenMinutes = 10 * 60_000
  const waits = [0, 2000, 8000]
  let missed = 0
  let asking = false
  /** The file that stopped the start, once one did. */
  let cut
  /** How long to wait before the next reload for this file, noted as done; nothing once its reloads are spent. */
  const nextReload = () => {
    // oxlint-disable-next-line no-restricted-properties -- a plain script that runs because no module could load, so WallClock is out of reach
    const now = Date.now()
    try {
      const recent = JSON.parse(sessionStorage.getItem(key) ?? '[]').filter(each => now - each.at < tenMinutes)
      const wait = waits[recent.filter(each => each.file === cut).length]
      if (wait !== undefined) sessionStorage.setItem(key, JSON.stringify([...recent, { at: now, file: cut }]))
      return wait
    } catch {
      // Without storage nothing counts the reloads, so none happens by itself.
      return undefined
    }
  }
  const holdsFields = app => app.querySelector('input, textarea, [contenteditable]') !== null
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
    app.querySelector('[data-start-failed]')?.remove()
    if (holdsFields(app)) app.prepend(line)
    else app.replaceChildren(line)
  }
  const startAgain = () => {
    const app = document.getElementById('app')
    if (app !== null && holdsFields(app)) return say('The server answers again. Reload the page once you have kept what you typed.')
    const wait = nextReload()
    if (wait === undefined) return say('The page could not start: a part of its code is missing. Run `notre serve` again on the server, then reload the page.')
    setTimeout(() => location.reload(), wait)
  }
  const ask = pause =>
    setTimeout(async () => {
      // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: more loads can be cut off while the server is asked
      const told = missed
      const answers = await fetch(`/?code-missed=${told}`, { method: 'HEAD', cache: 'no-store' }).then(
        response => response.ok,
        () => false,
      )
      if (!answers) return ask(Math.min(pause * 2, 10_000))
      missed -= told
      asking = false
      if (cut !== undefined) return startAgain()
      if (missed > 0) askSoon()
    }, pause)
  const askSoon = () => {
    if (asking) return
    asking = true
    ask(500)
  }
  const startCut = file => {
    if (cut !== undefined) return
    cut = file
    say('A part of the page could not be fetched. The page starts by itself once the server answers.')
    askSoon()
  }
  addEventListener('notrecode:code-missed', () => {
    missed += 1
    // The tries take seconds: a page that shows nothing yet says why. What the app draws takes the line's place.
    if (document.getElementById('app')?.childElementCount === 0) say('A part of the page could not be fetched. Trying again…')
    askSoon()
  })
  addEventListener('notrecode:start-cut', event => {
    // Taken: the page needs no words of its own.
    event.preventDefault()
    // Chromium and Firefox name the file in the error; Safari does not, and its cut starts then share one count.
    startCut(/\/assets\/[\w.-]+/.exec(event.detail)?.[0] ?? '')
  })
  addEventListener(
    'error',
    event => {
      if (!(event.target instanceof HTMLScriptElement) || event.target.type !== 'module') return
      missed += 1
      startCut(event.target.src)
    },
    true,
  )
})()
