import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import { fill, openSession, platform, pressKey, seeAttached, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The Team panel on the real app (`plans/04-federation-multiplayer.md`, chunk E): a scratch JJ repository with a github remote, a team
 * created on it, one thread shared at `team`, and one comment — then the panel's roster, its feed row, the invite code
 * and the comment box. At 1280 and 390 px, with the phone's buttons measured at the 44 px touch target.
 * Screenshots under `plugins/team/artifacts/` (desktop 1280 and phone 390) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify([{ text: ['Nothing to run here.'] }])
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const title = 'Team scratch thread'
const phone = (viewport: Viewport) => viewport.width < 768

/**
 * A real JJ repository with a `main` bookmark and the github remote `remote`: the repository key `team.create`
 * normalises. Two of them, with two different remotes, is what puts two teams on one installation.
 */
const makeProject = (remote: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-team-' })
    const project = path.join(root, 'project')
    yield* fs.makeDirectory(project, { recursive: true })
    yield* jj({ args: ['git', 'init'], cwd: project })
    yield* jj({ args: ['git', 'remote', 'add', 'origin', remote], cwd: project })
    yield* fs.writeFileString(path.join(project, 'notes.txt'), 'hello world\n')
    yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
    yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
    yield* jj({ args: ['new'], cwd: project })

    return project
  })

const Created = Schema.Struct({ id: Schema.String })
const Roster = Schema.Struct({
  roster: Schema.Struct({
    team: Schema.String,
    name: Schema.String,
    repoKey: Schema.String,
    version: Schema.Int,
    members: Schema.Array(Schema.Struct({ installation: Schema.String, name: Schema.String, role: Schema.String })),
  }),
})

/**
 * The fixture, through the app's own operations: a thread on the scratch project, a team created on its repository key,
 * the thread set to `team`, and one stored comment. A failure names the operation that answered.
 */
const fixture = (options: { readonly page: Page; readonly project: string; readonly otherProject: string }) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => options.page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => options.page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    const call = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
    const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)
    const thread = (yield* decode(Created, yield* call('threads.create', { title, project: options.project }))).id
    const roster = yield* decode(Roster, yield* call('team.create', { project: options.project }))
    const team = roster.roster.team
    const [owner] = roster.roster.members
    assert.isDefined(owner, 'the creator is the roster’s first admin')
    yield* call('team.visibility', { team, thread, level: 'team' })
    yield* call('team.comment', { thread, text: 'The race is in the ready line.' })
    // A second team, on another repository: one installation, several teams, and the picker between them.
    const other = yield* decode(Roster, yield* call('team.create', { project: options.otherProject, name: 'globex' }))

    return { thread, team, owner: owner.name, other: other.roster.team }
  })

/** Opens the palette by keyboard and clicks the row `query` names, once its actions chunk arrived. */
const openFromPalette = (page: Page, query: string) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', query)
    yield* Effect.promise(async () => {
      const row = page.locator('#palette-list [role="option"]', { hasText: query }).first()
      await row.waitFor({ timeout: 0 })
      await row.click()
    })
  })

const clickSelector = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/** A phone lifts every control to the 44 px touch target (`button-classes.ts`, `press.phone`). */
const seeTouchTarget = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())
    assert.isNotNull(box, `${selector} is drawn before it is measured`)
    assert.isAtLeast(box.height, 44, `${selector} keeps a 44 px target on a phone (height ${box.height})`)
    assert.isAtLeast(box.width, 44, `${selector} keeps a 44 px target on a phone (width ${box.width})`)
  })

/** Nothing matches `selector`: while one team is open, the other team's roster and rows are not drawn. */
const seeNothing = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const found = yield* Effect.promise(() => page.locator(selector).count())
    assert.strictEqual(found, 0, `${selector} is not drawn`)
  })

/** The controls the panel draws before its comment box opens; `[data-action="comment"]` is measured once it does. */
const teamActions = [
  '[data-team-choice]',
  '[data-action="open"]',
  '[data-action="comments"]',
  '[data-level="team"]',
  '[data-invite]',
  '[data-action="copy-code"]',
]

describe('web: the Team panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws the roster, the feed row with its level and run state, the invite code to copy and the comment box',
      () =>
        Effect.gen(function* () {
          const project = yield* makeProject('git@github.com:acme/app.git')
          const otherProject = yield* makeProject('git@github.com:acme/other.git')
          // The team built-in is off by default (being seen by teammates is opt-in); the dev session turns it on the
          // way `notre` does, with `plugins.builtin.team.enabled`. A visibility level is a members share reconciled
          // against federation's `shares.list`, so the federation built-in is on too.
          const { paths, open, pageErrors } = yield* openSession(script, {
            devArgs: ['--project', project],
            env: { NOTRECODE_WEB_ENABLE: 'team,federation' },
            artifacts: (yield* Path.Path).resolve(import.meta.dirname, '..', 'artifacts'),
          })
          const data = { thread: '', team: '', owner: '', other: '' }

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${name}-${viewport.name}.png`)

            if (data.thread === '') Object.assign(data, yield* fixture({ page, project, otherProject }))
            const { thread } = data
            yield* openFromPalette(page, 'Open Team')
            yield* seeAttached(page, '#team-panel')

            // Two teams: the picker names both, one team is open at a time, and the pick is the `?team=` in the URL.
            yield* seeAttached(page, '[data-team-picker]')
            yield* clickSelector(page, `[data-team-choice="${data.team}"]`)
            yield* seeAttached(page, `[data-team="${data.team}"]`)
            yield* seeNothing(page, `[data-team="${data.other}"]`)
            yield* clickSelector(page, `[data-team-choice="${data.other}"]`)
            yield* seeAttached(page, `[data-team="${data.other}"]`)
            yield* seeText(page, '#team-panel [data-panel-title]', 'globex')
            yield* seeNothing(page, `[data-team="${data.team}"]`)
            yield* seeNothing(page, `[data-feed-row$="${thread}"]`)
            yield* shoot('team-05-teams')
            // Back to the first team, which is where the roster, the feed row, the invite code and the comments live.
            yield* clickSelector(page, `[data-team-choice="${data.team}"]`)
            yield* seeAttached(page, `[data-team="${data.team}"]`)
            yield* seeNothing(page, `[data-team="${data.other}"]`)

            // The roster: the creator's row, its admin role and its federation address, then the repository key.
            yield* seeAttached(page, `[data-team-roster="${data.team}"]`)
            yield* seeText(page, '[data-member]', data.owner)
            yield* seeText(page, '[data-team]', 'admin · owner')
            yield* seeText(page, '[data-team]', 'github.com/acme/app')
            // The feed row: title, owner, the level it resolved to, and the run state (idle: nothing runs here).
            yield* seeAttached(page, `[data-feed-row$="${thread}"]`)
            yield* seeText(page, `[data-feed-row$="${thread}"]`, title)
            // The second viewport reopens the same installation: the level the first one set is still there.
            yield* seeText(page, `[data-feed-row$="${thread}"]`, viewport.name === 'desktop' ? 'read-only' : 'steerable')
            yield* seeText(page, `[data-feed-row$="${thread}"]`, 'github.com/acme/app · idle')
            yield* shoot('team-02-panel')

            // The invite code: minted on demand, shown once, with the copy button next to it.
            yield* clickSelector(page, '[data-invite]')
            yield* seeAttached(page, '[data-invite-code]')
            yield* seeText(page, '[data-invite-code]', 'Paste it to your teammate before')
            yield* shoot('team-03-invite')
            if (phone(viewport)) yield* Effect.forEach(teamActions, selector => seeTouchTarget(page, selector), { discard: true })

            // The comment box: the stored comment, a new one typed and left on the owner, and the level change to steerable.
            yield* clickSelector(page, `[data-feed-row$="${thread}"] [data-action="comments"]`)
            yield* seeAttached(page, `[data-comments$="${thread}"]`)
            yield* seeText(page, `[data-comments$="${thread}"]`, 'The race is in the ready line.')
            if (phone(viewport)) yield* seeTouchTarget(page, `[data-comments$="${thread}"] [data-action="comment"]`)
            yield* fill(page, `[data-comments$="${thread}"] textarea`, 'Looks good — ship it')
            yield* clickSelector(page, `[data-comments$="${thread}"] [data-action="comment"]`)
            yield* seeText(page, `[data-comments$="${thread}"]`, 'Looks good — ship it')
            yield* shoot('team-04-comments')
            yield* clickSelector(page, `[data-feed-row$="${thread}"] [data-level="steerable"]`)
            yield* seeText(page, `[data-feed-row$="${thread}"]`, 'steerable')
            // The level change lands before the next step: its notice shifts the page, and a press must not land mid-shift.
            yield* seeText(page, '#team-notice', 'Team updated.')

            // The link field: a half-copied line is refused here, with what to paste instead, and no owner is asked.
            yield* fill(page, '[data-join] input', 'notre://zowner/team/t1?at=https://owner.example:7777')
            yield* clickSelector(page, '[data-action="join"]')
            yield* seeText(page, '#team-error', 'That link carries no invite code')
            // The field sits under the feed, so the shot scrolls it into view before it is measured.
            yield* Effect.promise(() => page.locator('[data-join]').first().scrollIntoViewIfNeeded())
            if (phone(viewport)) yield* seeTouchTarget(page, '[data-action="join"]')
            yield* shoot('team-06-join')

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors: the panel mounts, reads and writes through team.*')
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, initializes a JJ repository with a remote and runs two
      // viewports of reads and writes: measured ~30 s.
      120_000,
    )
  })
})
