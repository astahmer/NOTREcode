import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { composerValue, fill, notreCli, platform, press, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * DSH's `@` list (owner round 3, r3-img16/17): Skills first, then threads, folders and files under one head with the
 * narrowing hint, then agents and the Backlog. A folder row carries › and a pick steps into it; `@b:` narrows to backlog
 * items and inserts the item's token. `NOTRECODE_SCREENSHOTS=1` writes `artifacts/web-thread-ux/mentions-*.png`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const field = '#message-draft'
const menu = '#mentions'

const heads = (page: Page) => Effect.promise(() => page.locator(`${menu} > p`).evaluateAll(found => found.map(head => head.textContent ?? '')))
const draft = (page: Page) => Effect.promise(() => composerValue(page.locator(field)))

describe('web: the @ list in DSH sections', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'heads skills, threads and files, agents and backlog; steps into a folder; inserts a backlog item',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          // The session runs as this repository, so `@` has real folders and files to offer.
          const project = path.resolve(import.meta.dirname, '..', '..', '..')
          const { open, home, paths, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Hi.'] }]), { devArgs: ['--project', project] })
          const skill = path.join(home, 'skills', 'release-notes')
          yield* fs.makeDirectory(skill, { recursive: true })
          yield* fs.writeFileString(path.join(skill, 'SKILL.md'), '---\nname: release-notes\ndescription: Write release notes by area.\n---\nGroup by area.\n')

          // The backlog plugin is off by default: on, with one item, through the product's own commands.
          yield* notreCli(home, ['plugins', 'enable', 'backlog'])
          yield* notreCli(home, ['backlog', 'create', '--title', 'Ship the attachment strip', '--status', 'todo'])
          const page = yield* open(desktop)
          yield* fill(page, field, 'First')
          yield* press(page, field, 'Enter')
          yield* seeText(page, '#messages', 'Hi.')

          // A bare `@`: DSH's heads, in its order, and the hint naming the prefixes.
          yield* fill(page, field, '@')
          yield* seeText(page, menu, 'Ship the attachment strip')
          // The list fills source by source: its heads are read once every source answered.
          yield* Effect.promise(() =>
            page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('aria-busy') === 'false', menu, { timeout: 10_000 }),
          )
          assert.deepStrictEqual(yield* heads(page), [
            'Skills',
            'Threads and files',
            'Narrow it: @t: threads, @f: files, @p: projects, @agent: agents, @skill: skills, @b: backlog items',
            'Projects',
            'Agents',
            'Backlog',
          ])
          yield* seeText(page, `${menu} [data-mention="skill"]`, 'release-notes')
          yield* paths.shoot(page, 'web-thread-ux/mentions-sections-desktop.png')

          // A folder carries › and a pick steps into it: the mention stays open on the folder and lists what it holds.
          yield* fill(page, field, '@f:apps/')
          const web = page.locator(`${menu} [data-mention="folder"]`, { hasText: 'web/' })
          yield* Effect.promise(() => web.waitFor({ timeout: 10_000 }))
          yield* Effect.promise(() => web.click())
          yield* Effect.promise(() =>
            page.waitForFunction(selector => document.querySelector<HTMLTextAreaElement>(selector)?.value === '@file:apps/web/', field, { timeout: 10_000 }),
          )
          yield* seeText(page, `${menu} [data-mention="file"]`, 'package.json')
          yield* paths.shoot(page, 'web-thread-ux/mentions-folder-desktop.png')

          // `@b:` narrows to the backlog, and Enter inserts the item's token.
          yield* fill(page, field, 'fix @b:attach')
          yield* seeText(page, `${menu} [data-mention="backlog"]`, 'Ship the attachment strip')
          assert.deepStrictEqual(yield* heads(page), ['Backlog'])
          yield* press(page, field, 'Enter')
          yield* Effect.promise(() =>
            page.waitForFunction(selector => /^fix @backlog:[0-9a-z]{4,5} $/u.test(document.querySelector<HTMLTextAreaElement>(selector)?.value ?? ''), field, {
              timeout: 10_000,
            }),
          )
          assert.match(yield* draft(page), /^fix @backlog:/u)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
