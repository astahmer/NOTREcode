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
  } catch {
    // An old WebKit without these APIs keeps the default behaviour.
  }
})()
