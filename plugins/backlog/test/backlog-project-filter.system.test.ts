import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { openSession, platform, runPageCommand, seeText, seeVisible, shootInto } from '@notrecode/web-plugin/testing'

/**
 * The board's project filter in Chromium, at 1280 and 390 px: a card names its project, the header keeps one project's
 * items, the link keeps the choice, the item page moves an item to another project, and a board opened from a chosen
 * project's bubble starts on it. The move is a version its history puts back, and two open boards keep a project each.
 *
 * Screenshots under `plugins/backlog/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const Item = Schema.Struct({ id: Schema.String, project: Schema.NullOr(Schema.String) })

interface NewItem {
  readonly title: string
  readonly project?: string
  readonly priority?: 'high'
  readonly tags?: ReadonlyArray<string>
}

describe('web: the board’s project filter', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps one project’s items at 1280 and 390, the item page changes an item’s project, and a board opened from a project starts on it',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const shoot = shootInto({ directory: path.join(import.meta.dirname, '..', 'artifacts') })
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'backlog-project-filter-' })
          const website = path.join(root, 'website')
          const viewer = path.join(root, 'scene-viewer')
          yield* Effect.forEach([website, viewer], folder => fs.makeDirectory(folder))
          const session = yield* openSession(JSON.stringify([]), { devArgs: ['--project', website], env: { NOTRECODE_WEB_OWNER: '1' } })
          yield* session.invoke('plugins.enable', { id: 'backlog' })
          yield* session.invoke('projects.add', { path: website })
          yield* session.invoke('projects.add', { path: viewer })
          const create = (input: NewItem) =>
            session.invoke('backlog.create', { status: 'todo', ...input }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Item)))
          const pricing = yield* create({ title: 'New pricing page', project: website, priority: 'high' })
          yield* create({ title: 'Draw shadows under moving objects', project: viewer, tags: ['rendering'] })
          yield* create({ title: 'Renew the domain name' })

          for (const viewport of [
            { name: 'desktop', width: 1280, height: 800 },
            { name: 'phone', width: 390, height: 844, touch: true },
          ]) {
            const page = yield* session.openAt(viewport, '/?view=backlog.board')
            const card = (title: string) => page.locator('#backlog-column-todo').getByText(title, { exact: true })
            yield* seeVisible(page, '#backlog-project', 30_000)
            yield* Effect.promise(() => card('Renew the domain name').waitFor({ timeout: 10_000 }))
            yield* seeVisible(page, `[data-item-project="${viewer}"]`, 10_000)
            const field = yield* Effect.promise(() => page.locator('#backlog-project').boundingBox())
            assert.isNotNull(field)
            assert.isAtMost(field.x + field.width, viewport.width, 'the filter stays inside the header')
            yield* shoot(page, `backlog-${viewport.name}-14-projects.png`)

            yield* Effect.promise(() => page.locator('#backlog-project').click())
            yield* Effect.promise(() => page.getByRole('option', { name: 'website', exact: true }).click())
            yield* Effect.promise(() => card('Renew the domain name').waitFor({ state: 'detached', timeout: 10_000 }))
            assert.strictEqual(yield* Effect.promise(() => card('Draw shadows under moving objects').count()), 0)
            // The link follows the cards by a moment, so wait for it instead of reading it once.
            yield* Effect.promise(() => page.waitForURL(url => decodeURIComponent(url.href).includes(`project=${website}`), { timeout: 10_000 }))
            yield* shoot(page, `backlog-${viewport.name}-15-one-project.png`)
            yield* Effect.promise(() => page.reload())
            yield* Effect.promise(() => card('New pricing page').waitFor({ timeout: 30_000 }))
            assert.strictEqual(yield* Effect.promise(() => card('Renew the domain name').count()), 0, 'a reload keeps the filter')

            yield* Effect.promise(() => card('New pricing page').click())
            yield* seeVisible(page, '#backlog-item-project', 10_000)
            // The Project row lines up with its neighbours: icon, words, and both level with the row's own name.
            const places = yield* Effect.promise(() =>
              page.locator('#backlog-properties').evaluate(properties =>
                ['priority', 'estimate', 'due', 'project'].map(kind => {
                  const value = properties.querySelector(kind === 'project' ? '[data-project-chip]' : `#backlog-prop-row-${kind}`)
                  const icon = value?.firstElementChild?.getBoundingClientRect()
                  const words = document.createRange()
                  if (value?.childNodes[1] !== undefined) words.selectNodeContents(value.childNodes[1])
                  const text = words.getBoundingClientRect()
                  const name = [...properties.querySelectorAll('span')]
                    .find(each => each.textContent?.toLowerCase().startsWith(kind) === true && each.children.length === 0)
                    ?.getBoundingClientRect()
                  const middle = (box: DOMRect | undefined) => (box === undefined ? -1 : box.top + box.height / 2)
                  return { kind, icon: icon?.left ?? -1, width: icon?.width ?? -1, text: text.left, level: middle(text) - middle(name) }
                }),
              ),
            )
            const project = places.find(place => place.kind === 'project')
            for (const place of places) {
              const against = `${place.kind} on ${viewport.name}: ${JSON.stringify(places)}`
              assert.isAbove(place.icon, 0, against)
              assert.closeTo(place.icon, project?.icon ?? -1, 0.5, `the icon of ${against}`)
              assert.closeTo(place.width, project?.width ?? -1, 0.5, `the icon's size of ${against}`)
              assert.closeTo(place.text, project?.text ?? -1, 0.5, `the words of ${against}`)
              assert.closeTo(place.level, project?.level ?? -99, 0.5, `the height of ${against}`)
            }
            yield* shoot(page, `backlog-${viewport.name}-16-item-project.png`)
            if (viewport.name === 'desktop') {
              yield* Effect.promise(() => page.locator('#backlog-item-project').click())
              yield* Effect.promise(() => page.locator(`#backlog-item-project-popup [data-folder-option="pick:${viewer}"]`).click())
              yield* Effect.promise(() => page.locator('#backlog-item-project').getByText('scene-viewer').waitFor({ timeout: 10_000 }))
              const moved = (yield* Schema.decodeUnknownEffect(Schema.Struct({ item: Item }))(yield* session.invoke('backlog.get', { id: pricing.id }))).item
              assert.strictEqual(moved.project, viewer)

              // The move is a version: the item's history names both projects and puts the earlier one back.
              const restore = page.locator('#backlog-history [id^="backlog-restore-"][id$="-project"]')
              yield* Effect.promise(() => restore.filter({ hasText: 'Restore website' }).click())
              yield* Effect.promise(() => page.locator('#backlog-item-project').getByText('website').waitFor({ timeout: 10_000 }))
              const back = (yield* Schema.decodeUnknownEffect(Schema.Struct({ item: Item }))(yield* session.invoke('backlog.get', { id: pricing.id }))).item
              assert.strictEqual(back.project, website, 'the restore moved it back')
            }
            yield* Effect.promise(() => page.locator('#backlog-history').getByText('Project · website').first().click())
            yield* Effect.promise(() => page.locator('#backlog-history').getByText('Restore scene-viewer').waitFor({ timeout: 10_000 }))
            yield* shoot(page, `backlog-${viewport.name}-17-project-history.png`)
            yield* Effect.promise(() => page.close())
          }

          // Two boards side by side: each keeps its own project, under its own name in the link, also after a reload.
          const both = yield* session.openAt({ name: 'desktop', width: 1280, height: 800 }, '/')
          yield* runPageCommand({ page: both, command: 'page.panel.open', input: { kind: 'backlog.board' } })
          yield* seeVisible(both, '#backlog-project', 30_000)
          const first = yield* Effect.sync(() => new URL(both.url()).searchParams.get('panel') ?? '')
          assert.notStrictEqual(first, '', 'the link names the board in front')
          yield* runPageCommand({ page: both, command: 'page.layout.move', input: { panel: first, to: { _tag: 'Root', edge: 'right' }, copy: true } })
          const boards = both.locator('#backlog')
          yield* Effect.promise(() => boards.nth(1).locator('#backlog-project').waitFor({ timeout: 10_000 }))
          const pick = (board: number, name: string) =>
            Effect.promise(async () => {
              await boards.nth(board).locator('#backlog-project').click()
              await both.getByRole('option', { name, exact: true }).click()
              await boards.nth(board).locator('#backlog-project').getByText(name).waitFor({ timeout: 10_000 })
            })
          const named = Effect.sync(() =>
            [...new URL(both.url()).searchParams].filter(([name]) => /^p\.backlog\.board\..+\.project$/u.test(name)).map(([, value]) => value),
          )
          const shown = (board: number, title: string) => boards.nth(board).getByText(title, { exact: true })
          yield* pick(1, 'website')
          yield* Effect.promise(() => shown(1, 'Renew the domain name').waitFor({ state: 'detached', timeout: 10_000 }))
          assert.strictEqual(yield* Effect.promise(() => shown(0, 'Renew the domain name').count()), 1, 'the other board still shows every item')
          assert.deepStrictEqual(yield* named, [website])
          yield* pick(0, 'scene-viewer')
          yield* Effect.promise(() => shown(0, 'New pricing page').waitFor({ state: 'detached', timeout: 10_000 }))
          assert.strictEqual(yield* Effect.promise(() => shown(1, 'New pricing page').count()), 1, 'and the first pick stays')
          assert.sameMembers(yield* named, [website, viewer])
          yield* shoot(both, 'backlog-desktop-18-two-boards.png')
          // The name stays readable in half a page, and the layout is saved before the reload that must bring both back.
          const half = yield* Effect.promise(() => boards.nth(0).locator('#backlog-project').boundingBox())
          assert.isAtLeast(half?.width ?? 0, 150, 'the filter keeps room for a name')
          const [pane, more] = yield* Effect.promise(() => Promise.all([boards.nth(0).boundingBox(), boards.nth(0).locator('#backlog-more').boundingBox()]))
          assert.isNotNull(pane)
          assert.isNotNull(more)
          assert.isAtMost(more.x + more.width, pane.x + pane.width, 'and every header button stays inside the board')
          yield* Effect.promise(() => both.locator('[data-wb-root][data-wb-saved="true"]').waitFor({ state: 'attached', timeout: 20_000 }))
          yield* Effect.promise(() => both.reload())
          yield* Effect.promise(() => shown(0, 'Draw shadows under moving objects').waitFor({ timeout: 30_000 }))
          yield* Effect.promise(() => shown(1, 'New pricing page').waitFor({ timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => shown(0, 'New pricing page').count()), 0, 'a reload keeps the first board on its project')
          assert.strictEqual(yield* Effect.promise(() => shown(1, 'Draw shadows under moving objects').count()), 0, 'and the second on its own')
          yield* Effect.promise(() => both.close())

          // A narrow trigger can shorten a project name. Reopening the filter must reveal the whole selected option.
          const longName = 'customer-communications-dashboard'
          const folder = path.join(root, longName)
          yield* fs.makeDirectory(folder)
          yield* session.invoke('projects.add', { path: folder })
          yield* create({ title: 'Review notification copy', project: folder })
          const phone = yield* session.openAt({ name: 'phone', width: 390, height: 844, touch: true }, '/?view=backlog.board')
          yield* seeVisible(phone, `[data-item-project="${folder}"]`, 30_000)
          yield* Effect.promise(async () => {
            const trigger = phone.locator('#backlog-project')
            const option = phone.locator(`[data-select-option="backlog-project"][data-value="${folder}"]`)
            await trigger.click()
            await option.click()
            const value = trigger.getByText(longName, { exact: true })
            await value.waitFor()
            assert.isTrue(await value.evaluate(node => node.scrollWidth > node.clientWidth), 'the chosen name overflows the trigger value')
            await trigger.click()
            const label = option.getByText(longName, { exact: true })
            await label.waitFor()
            const fits = await label.evaluate(node => {
              const range = document.createRange()
              range.selectNodeContents(node)
              const text = range.getBoundingClientRect()
              const row = node.closest('[data-select-option]')?.getBoundingClientRect()
              return row !== undefined && text.left >= Math.max(0, row.left) && text.right <= Math.min(window.innerWidth, row.right)
            })
            assert.isTrue(fits, 'the open project list shows the full name within the phone screen')
            await phone.close()
          })

          // The page on a project (its bubble chosen): the board opens on that project's items.
          yield* session.invoke('plugins.enable', { id: 'bubblify' })
          const page = yield* session.openAt({ name: 'desktop', width: 1280, height: 800 }, '/')
          yield* runPageCommand({ page, command: 'page.layout.projectscope', input: { on: true } })
          const bubble = `[data-bubblify="rail"] [data-project-bubble="${viewer}"]`
          yield* seeVisible(page, bubble, 30_000)
          yield* Effect.promise(() => page.locator(bubble).click())
          yield* runPageCommand({ page, command: 'page.panel.open', input: { kind: 'backlog.board' } })
          yield* seeText(page, '#backlog-project', 'scene-viewer')
          yield* Effect.promise(() => page.locator('#backlog-column-todo').getByText('Draw shadows under moving objects', { exact: true }).waitFor())
          assert.strictEqual(yield* Effect.promise(() => page.locator('#backlog-column-todo').getByText('New pricing page', { exact: true }).count()), 0)
          assert.deepStrictEqual(session.pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // One dev process and one Chromium, opened at two widths.
      120_000,
    )
  })
})
