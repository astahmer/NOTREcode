import type { BrowserType } from 'playwright-core'

/**
 * Chrome's DevTools as files. They are inside the Chromium program Playwright installs and nowhere else on the machine:
 * a Chromium opened for a moment hands them out, from the page they are at home in, and closes again.
 */

const home = 'devtools://devtools/bundled/'

/**
 * Which way the files below are changed. It is in the name of the copy and so in its address, because a browser keeps
 * what it read there for a year: a change to `withoutTopLevelAwait` takes the next number.
 */
export const devToolsEdition = 2

/**
 * The two files of DevTools that wait at their top level, and the same said without waiting. An older WebKit (Safari, the
 * macOS app; 26.0 does, 27.2 no longer) answers an `import()` of a module that depends on such a file before that module ran, and nearly all of
 * DevTools depends on the first: it stopped at `undefined is not an object (evaluating 'new s.InspectorMain…')`.
 */
export const topLevelAwaits: ReadonlyArray<{ readonly path: string; readonly awaited: RegExp; readonly instead: string }> = [
  {
    // Chooses between the browser's half and Node's; there is only the browser here, and its half imports nothing.
    path: 'core/platform/platform.js',
    awaited: /^(.*=)await\(async\(\)=>\{if\(\w+\)return\(await import\("(\.\/browser\/browser\.js)"\)\)((?:\.\w+)+);.*?\}\)\(\)/su,
    instead: 'import*as notrecodeHost from"$2";$1notrecodeHost$3',
  },
  {
    // The colours of JSON in one editor: an editor has none until they are there.
    path: 'panels/application/preloading/components/components.js',
    awaited: /(\w+)=await (\w+\.CodeHighlighter\.languageFromMIME\("application\/json"\))/u,
    instead: '$1=($2.then(language=>{$1=language}),[])',
  },
]

/** One file of DevTools as it is kept. A file with nothing to change, or one a later Chromium wrote otherwise, stays as it came. */
export const withoutTopLevelAwait = (path: string, code: string) => {
  const change = topLevelAwaits.find(file => file.path === path)
  return change === undefined ? code : code.replace(change.awaited, change.instead)
}

/** Every file of DevTools, by its path, in base64. `folder` is the profile of the Chromium that is opened for it, `env` its environment. */
export const readDevTools = async (chromium: BrowserType, { folder, env }: { readonly folder: string; readonly env: Record<string, string | undefined> }) => {
  // The full program: the headless shell, which draws the threads' pages, carries no DevTools.
  const context = await chromium.launchPersistentContext(folder, {
    headless: true,
    channel: 'chromium',
    env,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  })
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    await page.goto(`${home}devtools_app.html`, { waitUntil: 'commit' })

    return await page.evaluate(async (root: string) => {
      // The words are loaded by a name made up at run time, so no file names them.
      const found = new Set(['devtools_app.html', 'core/i18n/locales/en-US.json'].map(path => root + path))
      const files: Array<{ readonly path: string; readonly base64: string }> = []
      const named = /["'`(]((?:\.{1,2}\/|Images\/|entrypoints\/)?[\w@./-]+\.(?:js|css|avif|svg|png|json|html|wasm|gif|webp|woff2|md))["'`)]/gu
      const read = async (url: string) => {
        // A name in the code that is no file of its own (a style that was built in) is not there.
        const answer = await fetch(url).catch(() => undefined)
        if (answer?.ok !== true) return []
        const bytes = new Uint8Array(await answer.arrayBuffer())
        let binary = ''
        for (let at = 0; at < bytes.length; at += 32_768) binary += String.fromCharCode(...bytes.subarray(at, at + 32_768))
        files.push({ path: url.slice(root.length), base64: btoa(binary) })
        if (!/\.(?:js|css|html)$/u.test(url)) return []
        return [...new TextDecoder().decode(bytes).matchAll(named)].map(([, name = '']) => new URL(name, url).href)
      }
      let next = [...found]
      while (next.length > 0) {
        const names: Array<string> = []
        for (let at = 0; at < next.length; at += 32) names.push(...(await Promise.all(next.slice(at, at + 32).map(read))).flat())
        next = [...new Set(names)].filter(url => url.startsWith(root) && !found.has(url))
        for (const url of next) found.add(url)
      }

      return files
    }, home)
  } finally {
    await context.close()
  }
}
