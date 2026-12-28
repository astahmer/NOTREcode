import { invokeOperation } from '@notrecode/kernel-test/child'
import type { seeText, Viewport } from '@notrecode/web-plugin/testing'
import { Effect, Schema } from 'effect'

/** What the browser tests of a visual review share: the pictures they show and a thread that asks about them. */

export type Page = Parameters<typeof seeText>[0]

export const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
export const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

export const Created = Schema.Struct({ id: Schema.String })
export const Asked = Schema.Struct({ questionId: Schema.String })
const accounts = [
  ['Work laptop', 'macOS, this machine', 'Connected'],
  ['Home server', 'Linux, 192.168.1.20', 'Offline'],
  ['Phone', 'Paired in March', 'Connected'],
  ['Build machine', 'Linux, 24 cores', 'Connected'],
  ['Studio', 'macOS, shared with two people', 'Connected'],
] as const

/** The machines page as a screenshot of it reads: `gap` is one change, `since` another; `heading` and `from` make another page of it. */
export const machinesMock = (input: {
  readonly gap: number
  readonly since: boolean
  readonly wide: boolean
  readonly heading?: string
  readonly from?: number
}) =>
  `<body style="margin:0;background:#fff;color:#1c1c1f;font:15px/1.4 system-ui,sans-serif;display:flex">
${input.wide ? `<nav style="width:220px;padding:24px 16px;border-right:1px solid #e4e4e7;min-height:100vh;box-sizing:border-box;color:#52525b">${['Threads', 'Questions', 'Machines', 'Plugins', 'Settings'].map(name => `<p style="margin:0 0 14px${name === 'Machines' ? ';color:#1c1c1f;font-weight:600' : ''}">${name}</p>`).join('')}</nav>` : ''}
<main style="flex:1;padding:24px"><h1 style="margin:0 0 4px;font-size:20px">${input.heading ?? 'Machines'}</h1><p style="margin:0 0 16px;color:#666">Where your agents run.</p>
${accounts
  .slice(input.from ?? 0)
  .map(
    ([name, about, state]) =>
      `<div style="display:flex;justify-content:space-between;align-items:center;padding:${input.gap}px 0;border-top:1px solid #ddd"><span>${name}<br><small style="color:#666">${about}</small></span><span style="color:#666">${state === 'Offline' && input.since ? '<b style="color:#a13d00">Offline since 09:12</b>' : state}</span></div>`,
  )
  .join('')}</main></body>`

export const wide = { width: 1280, height: 800 }
export const tall = { width: 390, height: 844 }

/** The three settings layouts the large question compares, drawn as finished product screens at 320 px wide. */
const settingsCss = `
*{box-sizing:border-box}
html,body{margin:0;background:var(--notre-color-bg);color:var(--notre-color-fg)}
body{font:11px/1.35 system-ui,-apple-system,sans-serif}
h1{margin:0;font-size:14px;line-height:1.2;font-weight:650;letter-spacing:-0.01em}
p{margin:0}
.row{display:flex;align-items:center;justify-content:space-between;gap:6px;min-height:27px;padding:4px 0;border-top:1px solid var(--notre-color-border)}
.row:first-child{border-top:0}
.label{min-width:0;overflow-wrap:anywhere;color:var(--notre-color-fg)}
.val{display:inline-flex;align-items:center;gap:3px;flex:none;max-width:52%;color:var(--notre-color-fg-muted);white-space:nowrap}
.sub{color:var(--notre-color-fg-muted);margin-bottom:6px}
.swatch{display:inline-block;width:10px;height:10px;border-radius:3px;border:1px solid var(--notre-color-border);background:var(--notre-color-bg-raised)}
.swatch.on{border-color:var(--notre-color-accent);background:var(--notre-color-accent)}
.switch{position:relative;display:inline-block;width:22px;height:12px;border:1px solid var(--notre-color-border);border-radius:999px;background:var(--notre-color-bg-raised)}
.switch::after{content:"";position:absolute;top:1px;left:1px;width:8px;height:8px;border-radius:999px;background:var(--notre-color-fg-muted)}
.switch.on{border-color:var(--notre-color-accent);background:var(--notre-color-accent-subtle)}
.switch.on::after{left:11px;background:var(--notre-color-accent)}
`

const settingsRows = [
  ['Theme', 'System ›'],
  ['Accent color', '<span class="swatch on"></span><span class="swatch"></span><span class="swatch"></span>'],
  ['Density', 'Comfortable ›'],
  ['Text size', 'Medium ›'],
  ['Sidebar width', 'Compact ›'],
  ['Reduce motion', '<span class="switch"></span>'],
  ['High contrast', '<span class="switch on"></span>'],
  ['Language', 'English ›'],
] as const

const settingsRow = ([label, value]: (typeof settingsRows)[number]) =>
  `<div class="row"><span class="label">${label}</span><span class="val">${value}</span></div>`

export const settingsSidebarPage = () => `<!doctype html><style>${settingsCss}
.shell{display:grid;grid-template-columns:108px minmax(0,1fr);min-height:100%}
.side{padding:12px 8px;border-right:1px solid var(--notre-color-border);background:var(--notre-color-bg-muted)}
.brand{margin:0 0 10px 4px;font-size:12px;font-weight:650}
.item{padding:5px 6px;border-radius:4px;font-size:10px;color:var(--notre-color-fg-muted);overflow-wrap:anywhere}
.item.active{background:var(--notre-color-accent-subtle);color:var(--notre-color-accent);font-weight:600}
main{padding:12px 10px}
.rows{margin-top:8px}
</style><body><div class="shell"><aside class="side"><div class="brand">Settings</div><nav aria-label="Settings sections">
<div class="item active">Appearance</div><div class="item">General</div><div class="item">Alerts</div><div class="item">Privacy</div><div class="item">Shortcuts</div><div class="item">Accounts</div><div class="item">Advanced</div><div class="item">About</div>
</nav></aside><main><h1>Appearance</h1><p class="sub">How the app looks and feels.</p><div class="rows">${settingsRows.map(settingsRow).join('')}</div></main></div></body>`

export const settingsTabsPage = () => `<!doctype html><style>${settingsCss}
.page{display:flex;flex-direction:column;min-height:100%}
header{padding:12px 12px 0;border-bottom:1px solid var(--notre-color-border);background:var(--notre-color-bg-muted)}
.tabs{display:flex;gap:12px;margin-top:10px;font-size:10px}
.tab{padding:0 0 7px;border-bottom:2px solid transparent;color:var(--notre-color-fg-muted);white-space:nowrap}
.tab.active{border-bottom-color:var(--notre-color-accent);color:var(--notre-color-fg);font-weight:600}
main{padding:8px 12px 12px}
</style><body><div class="page"><header><h1>Settings</h1><nav class="tabs" aria-label="Settings tabs"><span class="tab active">Appearance</span><span class="tab">General</span><span class="tab">Alerts</span><span class="tab">Privacy</span></nav></header><main>${settingsRows.map(settingsRow).join('')}</main></div></body>`

export const settingsSearchPage = () => `<!doctype html><style>${settingsCss}
.page{padding:12px}
.search{display:flex;align-items:center;gap:6px;height:28px;margin:8px 0 4px;padding:0 8px;border:1px solid var(--notre-color-border);border-radius:5px;background:var(--notre-color-bg-raised);color:var(--notre-color-fg-muted)}
.search input{flex:1;min-width:0;height:24px;padding:0;border:0;outline:0;background:transparent;color:var(--notre-color-fg)}
.search input::placeholder{color:var(--notre-color-fg-muted)}
.group{margin:8px 0 2px;font-size:9px;font-weight:650;letter-spacing:.06em;text-transform:uppercase;color:var(--notre-color-fg-muted)}
</style><body><div class="page"><h1>Settings</h1><div class="search" role="search"><span aria-hidden="true">⌕</span><input aria-label="Search settings" placeholder="Search settings"></div><div class="group">All settings</div>${settingsRows.map(settingsRow).join('')}</div></body>`

export const pictureOf = (page: Page, html: string, size: { readonly width: number; readonly height: number }) =>
  Effect.promise(async () => {
    const browser = page.context().browser()
    if (browser === null) throw new Error('the session has no browser to draw the pictures with')
    const tab = await browser.newPage({ viewport: size })
    await tab.setContent(html)
    const bytes = await tab.screenshot()
    await tab.close()

    return bytes.toString('base64')
  })

/** The owner's own calls on the server behind `page`, and the pictures they store there. */
export const ownerOf = Effect.fn('review owner calls')(function* (page: Page) {
  const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
  const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
  if (server === null || token === null) return yield* Effect.die('the page carries no server address or token')
  const call = <S extends Schema.Codec<unknown, unknown>>(operation: string, input: Schema.Json, answer: S) =>
    Effect.flatMap(Effect.orDie(invokeOperation({ server, token, operation, input })), body => Schema.decodeUnknownEffect(Schema.fromJsonString(answer))(body))
  const stored = (name: string, mock: Omit<Parameters<typeof machinesMock>[0], 'wide'>, size: typeof wide = wide) =>
    Effect.flatMap(pictureOf(page, machinesMock({ ...mock, wide: size === wide }), size), base64 =>
      call('artifacts.put', { base64, name: `${name}.png` }, Created),
    )

  return { call, stored }
})
