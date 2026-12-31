import { assert, describe, it } from '@effect/vitest'
import { desktop, phone, pickOption, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-plugin/testing'
import type { Locator, Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * VISION §6 item 8 (M47): Settings › Members walked in a browser on a real `notre serve`, with real data, at 1280 px and
 * at 390 px. The owner lays out Acme (Ada its admin, Alice a member, project `api`, a custom `reviewer` role, one open
 * invitation); Ada, an admin and no installation owner, opens Settings › Members from a link and finds each part of an
 * organization there: the picker, the members, the open invitations, the projects and the roles with what each may call.
 * She adds a project, creates an invitation (its code shown once, then listed without it) and revokes the older one.
 * On a phone the same section neither scrolls sideways nor offers a control under 44 px.
 * M52 (VISION §6 item 8): she also defines a custom role, is told what `orgs.roles.set` would refuse before Save, edits
 * it, and deletes it; `reviewer`, which Alice holds, offers no Delete until nobody does. On the phone she defines one more.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/members/artifacts/settings-walk-{desktop-01-sections,desktop-02-edited,
 * desktop-03-role-edited,phone-03-sections,phone-04-roles,phone-05-role-form}.webp`.
 */

const Roles = Schema.fromJsonString(Schema.Array(Schema.Struct({ name: Schema.String, operations: Schema.Array(Schema.String) })))

const Invitations = Schema.fromJsonString(Schema.Array(Schema.Struct({ acceptedBy: Schema.NullOr(Schema.String), revokedAt: Schema.NullOr(Schema.Number) })))

/** The page is signed in and live. */
const connected = (page: Page) =>
  waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

const text = (locator: Locator) => Effect.promise(() => locator.innerText())

/** Settings › Members from a link, as one person sends another; the Members tab is pressed if another section opened. */
const openMembers = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?settings=plugin:members`))
    yield* connected(page)
    yield* Effect.promise(async () => {
      const section = page.locator('#settings-sections-island').getByRole('tab', { name: 'Members', exact: true })
      const org = page.locator('[data-members-org]')
      await org.or(section).first().waitFor({ state: 'visible', timeout: 30_000 })
      if ((await org.count()) === 0) await section.click()
    })
    yield* waitStep({ page, step: 'the organization', locator: page.locator('[data-members-org="acme"]'), state: 'visible', timeout: 30_000 })
  })

/** Every section the walk reads, each with the real data the owner laid out. */
const readSections = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    // Organizations: the picker names the one Ada administers.
    assert.include(yield* text(page.locator('#members-org')), 'acme', `${viewport.name}: the picker`)
    // Members: the roster with each one's role.
    yield* waitStep({ page, step: 'Ada in the roster', locator: page.locator('[data-member="ada"]'), state: 'visible' })
    assert.include(yield* text(page.locator('[data-member="alice"]')), 'alice')
    // Projects: the organization's own.
    yield* waitStep({ page, step: 'the api project', locator: page.locator('[data-members-project="api"]'), state: 'visible' })
    // Roles: built in or custom, and what each may call.
    assert.match(yield* text(page.locator('[data-members-role="owner"]')), /owner\s+Built-in\s+Every operation/u)
    assert.match(yield* text(page.locator('[data-members-role="reviewer"]')), /reviewer\s+Custom\s+reviews\.\*, threads\.get/u)
    // Invitations: the open ones, never their codes.
    const invitations = page.locator('[data-members-invitations]')
    yield* waitStep({ page, step: 'the open invitations', locator: invitations, state: 'visible' })
    assert.include(yield* text(invitations), 'Open invitations')
  })

const sideways = (page: Page) =>
  Effect.promise(() => page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })))

/** The controls of the section a finger would press, with their boxes: each must be 44 px on a phone. */
const smallTargets = (page: Page) =>
  Effect.promise(() =>
    page.locator('#members-panel').evaluate(panel =>
      [...panel.querySelectorAll('button, select, textarea, input:not([type="hidden"]), [role="combobox"]')]
        .map(element => ({ element, box: element.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && box.height > 0 && (box.height < 44 || box.width < 44))
        .map(({ element, box }) => `${element.outerHTML.slice(0, 90)} ${Math.round(box.width)}x${Math.round(box.height)}`),
    ),
  )

describe('web: Settings › Members walked at desktop and phone widths', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'an admin finds the organization, its members, projects, roles and open invitations, and edits them, at 1280 and 390',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({ guests: ['ada', 'alice'] })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const signIn = (viewport: Viewport, who: string) =>
            Effect.gen(function* () {
              const page = yield* open(viewport, `${who} ${viewport.name}`)
              yield* Effect.promise(async () => page.goto(await Effect.runPromise(loginLink(who))))
              yield* connected(page)

              return page
            })

          yield* call('owner', 'orgs.create', { id: 'acme', name: 'Acme' })
          yield* call('owner', 'members.add', { org: 'acme', participant: 'ada', role: 'admin' })
          yield* call('owner', 'members.add', { org: 'acme', participant: 'alice', role: 'member' })
          yield* call('owner', 'orgs.projects.add', { org: 'acme', project: 'api' })
          yield* call('owner', 'orgs.roles.set', { org: 'acme', name: 'reviewer', operations: ['reviews.*', 'threads.get'] })
          yield* call('owner', 'members.invite', { org: 'acme', role: 'reviewer' })
          // Alice holds the custom role, so it cannot be deleted until she has another one.
          yield* call('owner', 'members.update', { org: 'acme', participant: 'alice', role: 'reviewer' })

          // 1. Ada at 1280 px: every part of the organization is on the page.
          const ada = yield* signIn(desktop, 'ada')
          yield* openMembers(ada)
          yield* readSections(ada, desktop)
          assert.strictEqual(yield* Effect.promise(() => ada.locator('[data-members-invitation]').count()), 1, 'the owner’s invitation is open')
          yield* shoot(ada, 'settings-walk-desktop-01-sections.png')

          // 2. She adds a project, invites a reviewer, then revokes the older invitation.
          yield* Effect.promise(() => ada.getByLabel('New project', { exact: true }).fill('web'))
          yield* Effect.promise(() => ada.locator('[data-members-action="add-project"]').click())
          yield* waitStep({ page: ada, step: 'the web project', locator: ada.locator('[data-members-project="web"]'), state: 'visible', timeout: 30_000 })
          yield* pickOption(ada, 'members-invite-role', 'reviewer')
          yield* Effect.promise(() => ada.locator('[data-members-action="invite"]').click())
          yield* waitStep({ page: ada, step: 'the code, shown once', locator: ada.locator('[data-members-code]'), state: 'visible', timeout: 30_000 })
          const code = (yield* Effect.promise(() => ada.locator('[data-members-code]').getAttribute('data-members-code'))) ?? ''
          assert.isAbove(code.length, 8)
          yield* waitStep({
            page: ada,
            step: 'two open invitations',
            locator: ada.locator('[data-members-invitations="2"]'),
            state: 'visible',
            timeout: 30_000,
          })
          assert.notInclude(yield* text(ada.locator('[data-members-invitations]')), code, 'the list never shows a code')
          // The older one is listed last (newest first): revoke it.
          yield* Effect.promise(() => ada.locator('[data-members-action="revoke-invitation"]').last().click())
          yield* waitStep({ page: ada, step: 'one open invitation', locator: ada.locator('[data-members-invitations="1"]'), state: 'visible', timeout: 30_000 })
          assert.strictEqual(yield* Effect.promise(() => ada.locator('#members-error[role="alert"]').count()), 0, 'no step was refused')
          yield* shoot(ada, 'settings-walk-desktop-02-edited.png')

          // 2b. A custom role (M52): what `orgs.roles.set` would refuse is said before Save, then she saves, edits, deletes.
          const roleName = ada.getByLabel('Role name', { exact: true })
          const operations = ada.getByLabel('Allowed operations', { exact: true })
          const saveRole = ada.locator('[data-members-action="save-role"]')
          yield* Effect.promise(() => roleName.fill('Triage'))
          yield* Effect.promise(() => operations.fill('threads.get, runs.*'))
          assert.match(yield* text(ada.locator('#members-role-problem')), /lowercase letters, digits or dashes/u, 'a bad name is named')
          assert.isTrue(yield* Effect.promise(() => saveRole.isDisabled()), 'and cannot be saved')
          yield* Effect.promise(() => roleName.fill('triager'))
          yield* Effect.promise(() => saveRole.click())
          yield* waitStep({ page: ada, step: 'the triager role', locator: ada.locator('[data-members-role="triager"]'), state: 'visible', timeout: 30_000 })
          assert.match(yield* text(ada.locator('[data-members-role="triager"]')), /triager\s+Custom\s+threads\.get, runs\.\*/u)
          yield* Effect.promise(() => ada.getByRole('button', { name: 'Edit role triager', exact: true }).click())
          assert.strictEqual(yield* Effect.promise(() => operations.inputValue()), 'threads.get, runs.*', 'Edit loads what the role may call')
          yield* Effect.promise(() => operations.fill('threads.get, runs.*\nmessages.list'))
          yield* Effect.promise(() => saveRole.click())
          yield* waitStep({
            page: ada,
            step: 'the edited triager role',
            locator: ada.locator('[data-members-role="triager"]', { hasText: 'messages.list' }),
            state: 'visible',
            timeout: 30_000,
          })
          const heldDelete = ada.getByRole('button', { name: 'Delete role reviewer', exact: true })
          assert.isTrue(yield* Effect.promise(() => heldDelete.isDisabled()), 'a role Alice holds cannot be deleted')
          assert.strictEqual(yield* Effect.promise(() => heldDelete.getAttribute('data-tip')), '1 member holds reviewer: give them another role first.')
          yield* Effect.promise(() => ada.locator('[data-members-role-form]').scrollIntoViewIfNeeded())
          yield* shoot(ada, 'settings-walk-desktop-03-role-edited.png')
          yield* Effect.promise(() => ada.getByRole('button', { name: 'Delete role triager', exact: true }).click())
          yield* waitStep({
            page: ada,
            step: 'the triager role gone',
            locator: ada.locator('[data-members-role="triager"]'),
            state: 'detached',
            timeout: 30_000,
          })
          assert.include(yield* text(ada.locator('#members-notice')), 'Role triager deleted.')
          assert.strictEqual(yield* Effect.promise(() => ada.locator('#members-error[role="alert"]').count()), 0, 'no role step was refused')

          // 3. Ada at 390 px: the same sections, no sideways scroll, no control under a finger's 44 px.
          const adaPhone = yield* signIn(phone, 'ada')
          yield* openMembers(adaPhone)
          yield* readSections(adaPhone, phone)
          yield* waitStep({ page: adaPhone, step: 'the web project', locator: adaPhone.locator('[data-members-project="web"]'), state: 'visible' })
          const scroll = yield* sideways(adaPhone)
          assert.strictEqual(scroll.scroll, scroll.client, 'the page does not scroll sideways at 390 px')
          assert.deepStrictEqual(yield* smallTargets(adaPhone), [], 'every control of the section is a 44 px target on a phone')
          yield* shoot(adaPhone, 'settings-walk-phone-03-sections.png')
          yield* Effect.promise(() => adaPhone.locator('[data-members-roles]').scrollIntoViewIfNeeded())
          yield* shoot(adaPhone, 'settings-walk-phone-04-roles.png')
          // The role form on a phone: the refusal reads in full, and the fixed role saves.
          yield* Effect.promise(() => adaPhone.getByLabel('Role name', { exact: true }).fill('oncall'))
          yield* Effect.promise(() => adaPhone.getByLabel('Allowed operations', { exact: true }).fill('Runs.*, threads.get'))
          assert.match(yield* text(adaPhone.locator('#members-role-problem')), /^Not an operation pattern: Runs\.\*\./u)
          const phoneScroll = yield* sideways(adaPhone)
          assert.strictEqual(phoneScroll.scroll, phoneScroll.client, 'the role form does not scroll sideways at 390 px')
          assert.deepStrictEqual(yield* smallTargets(adaPhone), [], 'the role form keeps 44 px targets')
          yield* Effect.promise(() => adaPhone.locator('#members-role-problem').scrollIntoViewIfNeeded())
          yield* shoot(adaPhone, 'settings-walk-phone-05-role-form.png')
          yield* Effect.promise(() => adaPhone.getByLabel('Allowed operations', { exact: true }).fill('runs.*, threads.get'))
          yield* Effect.promise(() => adaPhone.locator('[data-members-action="save-role"]').click())
          yield* waitStep({
            page: adaPhone,
            step: 'the oncall role',
            locator: adaPhone.locator('[data-members-role="oncall"]'),
            state: 'visible',
            timeout: 30_000,
          })

          // 4. The server agrees with the page.
          const listed = Schema.decodeUnknownSync(Invitations)(yield* call('ada', 'members.invitations', { org: 'acme' }))
          assert.strictEqual(listed.filter(each => each.acceptedBy === null && each.revokedAt === null).length, 1, 'one invitation is still open on the server')
          const roles = Schema.decodeUnknownSync(Roles)(yield* call('ada', 'orgs.roles.list', { org: 'acme' }))
          assert.deepStrictEqual(
            roles
              .filter(role => !['owner', 'admin', 'member', 'commenter', 'viewer', 'friend'].includes(role.name))
              .map(role => [role.name, role.operations])
              .sort(([a], [b]) => String(a).localeCompare(String(b))),
            [
              ['oncall', ['runs.*', 'threads.get']],
              ['reviewer', ['reviews.*', 'threads.get']],
            ],
            'the server holds what the page showed: triager deleted, oncall defined',
          )
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve` and two Chromium contexts, on a loaded machine.
      300_000,
    )
  })
})
