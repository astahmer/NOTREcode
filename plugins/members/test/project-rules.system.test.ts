import { assert, describe, it } from '@effect/vitest'
import { desktop, openThreads, phone, pickOption, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Project rules on the real app (multiplayer D70–D74). One real `notre serve` on a scratch home: Acme owns project `api`
 * (Ada its admin, Alice a member); Backend is a team Bob belongs to, with no say in `api`. Ada adds "share new threads of
 * api with Backend, as commenter" from Settings › Members at 1280 px; Alice then creates a thread in `api` and her
 * composer reads "Shared with Backend · Keep private", her header "Backend · via project rule"; Bob, at 390 px, sees the
 * thread in his list marked "via project rule". Alice presses Keep private: her composer reads "Private" and the thread
 * leaves Bob's list. On his own thread, Share's Invite by name then suggests "Backend · 4 members" and picking it shares
 * the thread with the team.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/members/artifacts/project-rules-{desktop-01-rule-set,desktop-02-composer,
 * phone-03-row,desktop-04-kept-private,phone-05-gone}.png`, and Share's team suggestion, which is invites' UI, into
 * `plugins/invites/artifacts/share-teams-{desktop-01-suggested,phone-02-suggested}.png`.
 */

const CreatedThread = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Listed = Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })) }))

/** The page is signed in and live. */
const connected = (page: Page) =>
  waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

/** A thread nothing was sent in yet waits in the closed "Empty drafts" group: one press opens the group. */
const showRow = (page: Page, threadId: string) =>
  Effect.promise(async () => {
    const row = page.locator(`#threads li[data-thread="${threadId}"]`)
    const folded = page.locator('#threads [data-extra-group="drafts"] button[aria-expanded="false"]')
    await row.or(folded).first().waitFor({ state: 'attached', timeout: 30_000 })
    if ((await row.count()) === 0) await folded.click()
    await row.waitFor({ state: 'attached', timeout: 30_000 })
  })

const openThread = (page: Page, viewport: Viewport, threadId: string) =>
  Effect.gen(function* () {
    if (viewport.touch === true) yield* openThreads(page, viewport)
    yield* showRow(page, threadId)
    yield* Effect.promise(() => page.locator(`#threads li[data-thread="${threadId}"] button`).first().click())
    yield* waitStep({ page, step: 'the thread panel', locator: page.locator(`[data-thread-panel="${threadId}"]`), state: 'attached' })
  })

const noSidewaysScroll = (page: Page) =>
  Effect.promise(() => page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })))

describe('web: a project rule shares new threads with a team', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'an admin sets a rule at 1280; a member’s new thread reaches the team, marked on a teammate’s row at 390; Keep private takes it back',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['ada', 'alice', 'bob', 'cleo'],
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          // Share is the invites plugin's sheet, so its captures prove that plugin's feature from its own folder.
          const shootShare = shootInto({ directory: path.resolve(import.meta.dirname, '..', '..', 'invites', 'artifacts') })
          const signIn = (viewport: Viewport, who: string) =>
            Effect.gen(function* () {
              const page = yield* open(viewport, `${who} ${viewport.name}`)
              yield* Effect.promise(async () => page.goto(await Effect.runPromise(loginLink(who))))
              yield* connected(page)

              return page
            })

          // The installation owner lays out the organizations: Acme owns `api`; Backend is Bob's and Cleo's team.
          yield* call('owner', 'orgs.create', { id: 'acme', name: 'Acme' })
          yield* call('owner', 'members.add', { org: 'acme', participant: 'ada', role: 'admin' })
          yield* call('owner', 'members.add', { org: 'acme', participant: 'alice', role: 'member' })
          yield* call('owner', 'orgs.projects.add', { org: 'acme', project: 'api' })
          yield* call('owner', 'orgs.create', { id: 'backend', name: 'Backend' })
          yield* call('owner', 'members.add', { org: 'backend', participant: 'ada', role: 'member' })
          yield* call('owner', 'members.add', { org: 'backend', participant: 'bob', role: 'member' })
          yield* call('owner', 'members.add', { org: 'backend', participant: 'cleo', role: 'member' })
          yield* call('owner', 'orgs.projects.add', { org: 'backend', project: 'notes' })
          // A thread of Bob's own in Backend's project, so his list is known drawn when the shared one is looked for and found
          // gone. Without a project it would fall to the oldest organization, Acme, which Bob is not in.
          const own = Schema.decodeUnknownSync(CreatedThread)(yield* call('bob', 'threads.create', { title: 'Bob’s notes', project: 'notes' }))

          // 1. Ada, an admin of Acme, adds the rule from Settings › Members at 1280 px.
          const ada = yield* signIn(desktop, 'ada')
          // Ada is no installation owner, so the page cannot read `web.settingsOpensIn`: Settings opens in its tab, the
          // default. A link names the section, as one person sends another.
          yield* Effect.promise(() => ada.goto(`${new URL(ada.url()).origin}/?settings=plugin:members`))
          yield* connected(ada)
          yield* Effect.promise(async () => {
            const section = ada.locator('#settings-sections-island').getByRole('tab', { name: 'Members', exact: true })
            await ada.locator('[data-members-rules]').or(section).first().waitFor({ state: 'visible', timeout: 30_000 })
            if ((await ada.locator('[data-members-rules]').count()) === 0) await section.click()
          })
          const rules = ada.locator('[data-members-rules]')
          yield* waitStep({ page: ada, step: 'the Project rules section', locator: rules, state: 'visible', timeout: 30_000 })
          assert.include(yield* Effect.promise(() => rules.innerText()), 'Applies to new threads only.')
          yield* Effect.promise(() => rules.getByLabel('Project', { exact: true }).fill('api'))
          yield* pickOption(ada, 'members-rule-org', 'backend')
          yield* pickOption(ada, 'members-rule-role', 'commenter')
          yield* Effect.promise(() => rules.locator('[data-members-action="add-rule"]').click())
          const rule = ada.locator('[data-members-rule="backend:api"]')
          yield* waitStep({ page: ada, step: 'the rule listed', locator: rule, state: 'visible', timeout: 30_000 })
          assert.match(yield* Effect.promise(() => rule.innerText()), /api\s+Backend\s+Can comment/u)
          yield* shoot(ada, 'project-rules-desktop-01-rule-set.png')

          // 2. Alice creates a thread in `api`: the rule shares it with Backend, once.
          const thread = Schema.decodeUnknownSync(CreatedThread)(yield* call('alice', 'threads.create', { title: 'Fix login', project: 'api' }))
          const alice = yield* signIn(desktop, 'alice')
          yield* openThread(alice, desktop, thread.id)
          const composer = alice.locator('[data-composer-audience]:not([data-composer-audience="none"])')
          yield* waitStep({ page: alice, step: 'the composer names who the thread reaches', locator: composer, state: 'visible', timeout: 30_000 })
          assert.strictEqual(yield* Effect.promise(() => composer.getAttribute('data-composer-audience')), 'rule')
          assert.match(yield* Effect.promise(() => composer.innerText()), /Shared with Backend\s*·\s*Keep private/u)
          const header = alice.locator('[data-audience="rule"][role="note"]')
          yield* waitStep({ page: alice, step: 'the header chip', locator: header, state: 'visible', timeout: 30_000 })
          assert.strictEqual((yield* Effect.promise(() => header.innerText())).trim(), 'Backend · via project rule')
          yield* shoot(alice, 'project-rules-desktop-02-composer.png')

          // 3. Bob, in Backend, sees the thread in his list at 390 px, marked as shared by the rule.
          const bob = yield* signIn(phone, 'bob')
          yield* openThreads(bob, phone)
          yield* showRow(bob, thread.id)
          const marked = bob.locator(`#threads li[data-thread="${thread.id}"] [data-audience="rule"]`)
          yield* waitStep({ page: bob, step: 'the row says via project rule', locator: marked, state: 'visible', timeout: 30_000 })
          assert.strictEqual((yield* Effect.promise(() => marked.innerText())).trim(), 'via project rule')
          yield* showRow(bob, own.id)
          assert.strictEqual(
            yield* Effect.promise(() => bob.locator(`#threads li[data-thread="${own.id}"] [data-audience="rule"]`).count()),
            0,
            'a thread no rule shared stays quiet',
          )
          const sideways = yield* noSidewaysScroll(bob)
          assert.strictEqual(sideways.scroll, sideways.client, 'the page does not scroll sideways at 390 px')
          yield* shoot(bob, 'project-rules-phone-03-row.png')

          // 4. Alice keeps it private: the rule's grant goes, and the choice is kept.
          yield* Effect.promise(() => alice.locator('[data-members-action="keep-private"]').click())
          const kept = alice.locator('[data-composer-audience="private"]')
          yield* waitStep({ page: alice, step: 'the composer reads Private', locator: kept, state: 'visible', timeout: 30_000 })
          assert.strictEqual((yield* Effect.promise(() => kept.innerText())).trim(), 'Private')
          assert.strictEqual(yield* Effect.promise(() => alice.locator('[data-members-action="keep-private"]').count()), 0)
          // The header heard it on the same page: the rule's chip goes and Share wears its padlock, the one place that says it.
          const privateShare = alice.locator('[data-share="open"][data-share-reach="private"]')
          yield* waitStep({ page: alice, step: 'Share reads private', locator: privateShare, state: 'visible', timeout: 30_000 })
          yield* waitStep({ page: alice, step: 'the header chip gone', locator: alice.locator('[data-audience][role="note"]'), state: 'detached' })
          yield* shoot(alice, 'project-rules-desktop-04-kept-private.png')

          // 5. The thread leaves Bob's list: the server no longer lists it for him, and a fresh page draws his own only.
          const listed = Schema.decodeUnknownSync(Listed)(yield* call('bob', 'threads.list', {}))
          assert.notInclude(
            listed.threads.map(each => each.id),
            thread.id,
          )
          const again = yield* signIn(phone, 'bob')
          yield* openThreads(again, phone)
          yield* showRow(again, own.id)
          assert.strictEqual(yield* Effect.promise(() => again.locator(`#threads li[data-thread="${thread.id}"]`).count()), 0, 'the thread left Bob’s list')
          yield* shoot(again, 'project-rules-phone-05-gone.png')

          // 6. Sharing with a team by hand (D73): on his own thread, Share's Invite by name suggests Bob's team with its
          // member count, at 1280 px and at 390 px, and picking it shares the thread with the whole team.
          const suggestTeam = (page: Page) =>
            Effect.gen(function* () {
              yield* waitStep({ page, step: 'the thread panel', locator: page.locator(`[data-thread-panel="${own.id}"]`), state: 'attached' })
              yield* Effect.promise(() => page.locator('[data-share="open"]').click())
              yield* Effect.promise(() => page.locator('[data-share="invite-name"]').fill('back'))
              const team = page.locator('[data-share="org-suggestion"][data-org="backend"]')
              yield* waitStep({ page, step: 'Share suggests the team', locator: team, state: 'visible', timeout: 30_000 })
              assert.match((yield* Effect.promise(() => team.innerText())).trim(), /^Backend · \d+ members$/u)

              return team
            })
          const bobDesk = yield* signIn(desktop, 'bob')
          yield* openThread(bobDesk, desktop, own.id)
          yield* suggestTeam(bobDesk)
          yield* shootShare(bobDesk, 'share-teams-desktop-01-suggested.png')
          yield* Effect.promise(() => again.locator(`#threads li[data-thread="${own.id}"] button`).first().click())
          const team = yield* suggestTeam(again)
          // A finger's target at 390 px: the suggestion is at least 44 px tall.
          const box = yield* Effect.promise(() => team.boundingBox())
          assert.isAtLeast(box?.height ?? 0, 44, 'the team suggestion is a 44 px target on a phone')
          yield* shootShare(again, 'share-teams-phone-02-suggested.png')
          yield* Effect.promise(() => team.click())
          const shared = again.locator('[data-share-person="org:backend"]')
          yield* waitStep({ page: again, step: 'the team is listed in Share', locator: shared, state: 'visible', timeout: 30_000 })
          assert.include(yield* Effect.promise(() => shared.innerText()), 'Backend')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve` and four Chromium contexts: cross-process, on a loaded machine.
      300_000,
    )
  })
})
