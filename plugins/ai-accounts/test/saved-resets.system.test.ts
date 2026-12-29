import { assert, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { liveTimeout, notreCli, openLiveSession, platform, seeAttached, seeText } from '@notrecode/web-plugin/testing'
import { SavedResetCard } from '../src/panel-contracts.ts'

const artifacts = new URL('../artifacts', import.meta.url).pathname

/**
 * Stands in for Codex under its own name, first on the PATH of the session: a sign-in, one week and two saved resets.
 * It ends at any other request, so this test can never use a reset, not even an invented one.
 */
const codex = `#!/usr/bin/env node
const day = 86400
const now = Math.floor(Date.now() / 1000)
if (process.argv[2] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0) }
if (process.argv[2] !== 'app-server') process.exit(1)
const side = process.env.CODEX_HOME.includes('codex-side')
const answers = {
  initialize: {},
  'account/rateLimits/read': {
    accountId: process.env.CODEX_HOME,
    rateLimits: {
      limitId: 'codex', planType: 'plus',
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: now + 3 * 3600 },
      secondary: { usedPercent: side ? 31 : 62, windowDurationMins: 10080, resetsAt: now + 4 * day },
    },
    rateLimitResetCredits: {
      availableCount: 2,
      credits: [7, 19].map(days => ({ id: 'invented-' + days, status: 'available', resetType: 'codexRateLimits', expiresAt: now + days * day })),
    },
  },
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  const lines = buffer.split('\\n')
  buffer = lines.pop()
  for (const line of lines.filter(Boolean)) {
    const { id, method } = JSON.parse(line)
    if (method === 'initialized') continue
    if (!(method in answers)) process.exit(1)
    console.log(JSON.stringify({ id, result: answers[method] }))
  }
})
`
/** Loaded into the server before anything else: an invented reset is announced, the tracker is never asked, every other request goes on. */
const standIn = `const real = globalThis.fetch
const day = 86400000
const announced = {
  id: 'invented', status: 'scheduled', reset_type: 'regular', text: 'Invented', source: { url: 'https://x.com/invented' },
  announced_at: new Date().toISOString(), scheduled_for: new Date(Date.now() + 2 * day).toISOString(),
}
const body = JSON.stringify({ data: { latest_reset: null, scheduled_reset: announced, active_watch: null } })
globalThis.fetch = (input, init) =>
  String(input?.url ?? input).startsWith('https://codex-resets.com/') ? Promise.resolve(new Response(body, { headers: { 'content-type': 'application/json' } })) : real(input, init)
`
const decodeCard = Schema.decodeUnknownEffect(SavedResetCard)
const automatic = (account: string) => `#saved-automatic-${account}`

const toCard = (page: Page) =>
  Effect.promise(() => page.locator('[data-settings-section="Saved resets"]').evaluate(element => element.scrollIntoView({ block: 'start' })))

/** The account's Usage on a page nobody used before: a reload would find the drawer and the panel of the last visit. */
const openUsage = Effect.fn(function* (page: Page, account: string) {
  yield* Effect.promise(async () => {
    if ((page.viewportSize()?.width ?? 0) < 600) await page.locator('#open-sidebar').first().click()
    await page.locator(`[data-account-chip="${account}"]`).click()
    await page.locator('[data-part="account-settings"]').click()
    await page.locator(`[data-account-open="${account}"]`).first().click()
    await page.locator('[data-tab="usage"]').click()
  })
  yield* seeAttached(page, automatic(account))
  yield* toCard(page)
})

it.layer(platform, { excludeTestServices: true })(it => {
  it.effect(
    'one switch on the account, kept on the next visit, and an agent can only ask',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'saved-resets-' })
        yield* fs.writeFileString(path.join(folder, 'codex'), codex)
        yield* fs.chmod(path.join(folder, 'codex'), 0o700)
        const tracker = path.join(folder, 'tracker.mjs')
        yield* fs.writeFileString(tracker, standIn)
        const { env } = globalThis.process
        // The server is this process, or a child that starts with this environment when the pictures are taken.
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const before = { fetch: globalThis.fetch, options: env['NODE_OPTIONS'] }
            env['NODE_OPTIONS'] = [before.options, `--import=${tracker}`].filter(Boolean).join(' ')
            return before
          }),
          before =>
            Effect.sync(() => {
              globalThis.fetch = before.fetch
              if (before.options === undefined) delete env['NODE_OPTIONS']
              else env['NODE_OPTIONS'] = before.options
            }),
        )
        const session = yield* openLiveSession(JSON.stringify([{ text: ['Hi.'] }]), {
          artifacts,
          env: { NOTRECODE_WEB_OWNER: '1', PATH: `${folder}:${env['PATH'] ?? ''}` },
        })
        // Over the session's own `fetch`, which refuses every address outside this machine.
        yield* Effect.promise(() => import(/* @vite-ignore */ tracker))
        yield* session.invoke('accounts.add', { id: 'codex-mine', kind: 'codex', displayName: 'Codex Mine' })
        yield* session.invoke('accounts.add', { id: 'codex-side', kind: 'codex', displayName: 'Codex Side' })
        yield* notreCli(session.home, ['accounts', 'update', 'codex-side', '--maximum-window', 'weekly', '--maximum-percent', '40'])
        yield* notreCli(session.home, ['config', 'set', 'codex-resets.savedResets', 'true'])
        yield* notreCli(session.home, ['plugins', 'enable', 'codex-resets'])
        for (const account of ['codex-mine', 'codex-side']) {
          yield* session.invoke('accounts.status', { account })
          yield* session.invoke('accounts.quota', { account })
        }
        // The plugin is live once its first answer is a card.
        const saved = yield* session
          .invoke('codexResets.available', { account: 'codex-mine' })
          .pipe(Effect.flatMap(decodeCard), Effect.retry(Schedule.max([Schedule.spaced('250 millis'), Schedule.recurs(80)])))
        assert.deepInclude(saved, { availableCount: 2, automatic: false, minutes: 5, requested: false })
        assert.include(saved.identity, session.home, 'the stand-in answered for the scratch profile')

        const views = [
          { name: 'desktop-light', width: 1280, height: 800, touch: false, colorScheme: 'light' },
          { name: 'phone-light', width: 390, height: 844, touch: true, colorScheme: 'light' },
          { name: 'desktop-dark', width: 1280, height: 800, touch: false, colorScheme: 'dark' },
          { name: 'phone-dark', width: 390, height: 844, touch: true, colorScheme: 'dark' },
        ] as const
        const usage = Effect.fn(function* (view: (typeof views)[number], account: string) {
          const page = yield* session.open(view)
          yield* openUsage(page, account)

          return page
        })
        /** Scrolled to its end, the card's last line stands above the round New button. */
        const clearOfNew = (page: Page) =>
          page.evaluate(() => {
            const top = document.querySelector('#phone-nav-new')?.getBoundingClientRect().top ?? Infinity
            const card = document.querySelector('[data-settings-section="Saved resets"]')

            return card?.lastElementChild ? card.lastElementChild.getBoundingClientRect().bottom <= top : false
          })
        const shoot = Effect.fn(function* (state: string, account: string, prepare: (page: Page) => Promise<void> = async () => {}) {
          for (const view of views.filter(each => each.colorScheme === 'light' || state === 'on')) {
            const page = yield* usage(view, account)
            yield* Effect.promise(() => prepare(page))
            // What it opened made the card longer.
            yield* toCard(page)
            // Only the pages of the pictures have a layout to measure.
            if (env['NOTRECODE_SCREENSHOTS'] === '1') assert.isTrue(yield* Effect.promise(() => clearOfNew(page)))
            yield* session.paths.shoot(page, `saved-resets/${state}-${view.name}.png`)
            yield* Effect.promise(() => page.close())
          }
        })
        yield* shoot('off', 'codex-mine')
        yield* shoot('confirm', 'codex-mine', async page => {
          await page.locator('[data-reset="ask"]').click()
          await page.getByText('A free reset is announced. Use a saved one anyway?').waitFor()
        })

        const mine = yield* usage(views[0], 'codex-mine')
        yield* seeText(mine, '[data-settings-section="Saved resets"]', '2 saved resets, the first expires')
        yield* Effect.promise(() => mine.locator(automatic('codex-mine')).click())
        yield* seeAttached(mine, `${automatic('codex-mine')}[aria-checked="true"]:not([disabled])`)
        yield* Effect.promise(() => mine.close())
        const again = yield* usage(views[0], 'codex-mine')
        yield* seeAttached(again, `${automatic('codex-mine')}[aria-checked="true"]`)
        yield* Effect.promise(() => again.close())
        yield* shoot('on', 'codex-mine')

        const side = yield* usage(views[0], 'codex-side')
        yield* seeText(side, '[data-settings-section="Saved resets"]', 'maximum is reached')
        yield* Effect.promise(() => side.close())
        yield* shoot('maximum', 'codex-side')

        const ask = { account: 'codex-side', identity: saved.identity.replace('codex-mine', 'codex-side'), credit: saved.next?.credit, action: 'request' }
        yield* notreCli(session.home, ['ops', 'run', 'codexResets.saved', JSON.stringify(ask)])
        const asked = yield* usage(views[0], 'codex-side')
        yield* seeText(asked, '[data-settings-section="Saved resets"]', 'An agent asks to use one saved reset.')
        yield* seeAttached(asked, `${automatic('codex-side')}[aria-checked="false"]`)
        yield* Effect.promise(() => asked.close())
        yield* shoot('request', 'codex-side')
      }),
    liveTimeout,
  )
})
