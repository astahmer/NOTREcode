import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { AddRule, CreateOrg, LoadMembers, LoadRules, MembersMessage, MembersNoDeps, orgLabel, RemoveRule } from '../src/ui/members.ts'
import Island, { Members } from '../src/ui/members.ts'
import { membersSettingsSection } from '../src/ui-metadata.ts'

/**
 * Settings › Members (work order Q52): the section draws the same "no organization yet" state for two different facts,
 * membership is off because the installation has no organization, and the read that would have said so was refused.
 * Only the first offers the create form; a refused read says what went wrong and offers Check again, so a policy refusal
 * can never be mistaken for a fresh installation.
 */

const refused = (message: string) => MembersMessage.Failed({ message })

const createOrganization = Locator.attr('data-members-action', 'create-organization')
const checkAgain = Locator.attr('data-members-action', 'check-again')

describe('Settings › Members: a refused read is not an empty installation', () => {
  it.effect('scene: a refused first read shows the alert and Check again, never the create form', () =>
    Effect.gen(function* () {
      const message = 'PolicyRefused: orgs.list needs a member of this installation.'
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadMembers, refused(message))

      // The section read nothing, so it cannot claim membership is off and offer to create the first organization.
      s.expect(Locator.attr('data-members-empty', '')).toBeAbsent()
      s.expect(createOrganization).toBeAbsent()
      s.expect(HtmlLocator.role('alert')).toHaveText(message)

      // The one next step is to ask the same read again; a second refusal changes neither fact.
      s.expect(checkAgain).toExist()
      s.click(checkAgain)
      s.expectExact(LoadMembers.make({ org: '' }))
      s.resolve(LoadMembers, refused(message))
      s.expect(Locator.attr('data-members-empty', '')).toBeAbsent()
      s.expect(createOrganization).toBeAbsent()
      s.expect(checkAgain).toExist()
    }),
  )

  it.effect('scene: a successful empty read takes the real empty path', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadMembers, MembersMessage.Loaded({ enforced: false, orgs: [], org: '', members: [], roles: [] }))

      s.expect(Locator.attr('data-members-empty', '')).toExist()
      s.expect(createOrganization).toExist()
      s.expect(checkAgain).toBeAbsent()
    }),
  )

  it.effect('scene: a refused create after an empty read keeps the create form', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadMembers, MembersMessage.Loaded({ enforced: false, orgs: [], org: '', members: [], roles: [] }))

      s.type(Locator.attr('aria-label', 'New organization id'), 'acme')
      s.click(createOrganization)
      s.resolve(CreateOrg, refused('scene'))

      // The create itself failed: the installation is still only empty, so the form stays and the user can retry it.
      s.expect(Locator.attr('data-members-empty', '')).toExist()
      s.expect(createOrganization).toExist()
      s.expect(HtmlLocator.role('alert')).toHaveText('scene')
    }),
  )
})

describe('Settings › Members is the members plugin’s own Settings section', () => {
  it('is listed by the plugin and drawn by its island', () => {
    assert.deepInclude(membersSettingsSection, { plugin: 'members', id: 'members', group: 'harness' })
    assert.deepStrictEqual(membersSettingsSection.source, { _tag: 'Island', module: '@notrecode/members/ui/members' })
    assert.strictEqual(Island.component, Members)
  })

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own read.
  it.effect('two instances keep their own state: a failed read in one leaves the other’s answer alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(MembersNoDeps, {})
      const second = yield* HtmlScene.make(MembersNoDeps, {})
      first.resolve(LoadMembers, MembersMessage.Failed({ message: 'boom' }))
      second.resolve(LoadMembers, MembersMessage.Loaded({ enforced: false, orgs: [], org: '', members: [], roles: [] }))
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.attr('data-members-empty', '')).toBeAbsent()
      second.expect(Locator.attr('data-members-empty', '')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})

describe('Settings › Members › Project rules', () => {
  const acme = { id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 1 }
  const backend = { id: 'backend', name: 'Backend', isDefault: false, createdBy: 'root', createdAt: 2 }
  const rule = { org: 'backend', project: 'api', role: 'commenter' as const, setBy: 'root', setAt: 3 }

  it.effect('scene: lists the rules, adds one for new threads only, and removes one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadMembers, MembersMessage.Loaded({ enforced: true, orgs: [acme, backend], org: 'acme', members: [], roles: [], projects: ['api'] }))
      s.expectExact(LoadRules.make())
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-rules-empty', '')).toExist()
      s.expect(Locator.attr('data-members-rules', '0')).toHaveText(/Applies to new threads only\./)

      s.type(Locator.attr('aria-label', 'Project'), 'api')
      s.click(Locator.attr('data-members-action', 'add-rule'))
      // The team defaults to the first organization; the role to the least, Can view.
      s.expectExact(AddRule.make({ org: 'acme', project: 'api', role: 'viewer' }))
      s.resolve(AddRule, MembersMessage.RulesChanged())
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [rule] }))

      s.expect(Locator.attr('data-members-rule', 'backend:api')).toHaveText(/api.*Backend.*Can comment/)
      s.click(Locator.attr('data-members-action', 'remove-rule'))
      s.expectExact(RemoveRule.make({ org: 'backend', project: 'api' }))
      s.resolve(RemoveRule, MembersMessage.RulesChanged())
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.expect(Locator.attr('data-members-rule', 'backend:api')).toBeAbsent()
    }),
  )

  it.effect('scene: a refused rule says why and keeps the form', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(LoadMembers, MembersMessage.Loaded({ enforced: true, orgs: [acme], org: 'acme', members: [], roles: [] }))
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))
      s.type(Locator.attr('aria-label', 'Project'), 'api')
      s.click(Locator.attr('data-members-action', 'add-rule'))
      s.resolve(AddRule, MembersMessage.Failed({ message: 'MembersFailure: alice is not an owner or admin of acme' }))
      s.expect(HtmlLocator.role('alert')).toHaveText('MembersFailure: alice is not an owner or admin of acme')
      s.expect(Locator.attr('data-members-action', 'add-rule')).toExist()
    }),
  )
})

describe('Settings › Members lists the teams this installation joined (M39, D104)', () => {
  const alpha = { id: 'team-alpha', name: 'Alpha', isDefault: false, createdBy: 'local', createdAt: 1, team: 'notre://did:key:zOwner/team/alpha' }
  const member = {
    org: 'team-alpha',
    participant: 'local',
    name: null,
    source: 'local' as const,
    role: 'owner',
    project: null,
    reportsTo: null,
    addedBy: 'local',
    addedAt: 1,
  }
  const builtin = (name: string) => ({ name, builtin: true, operations: [] })

  it.effect('scene: a team reads as a team, its members follow the roster, and an organization can still be made', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MembersNoDeps, {})
      s.resolve(
        LoadMembers,
        MembersMessage.Loaded({ enforced: false, orgs: [alpha], org: 'team-alpha', members: [member], roles: [builtin('owner'), builtin('member')] }),
      )
      s.resolve(LoadRules, MembersMessage.RulesLoaded({ rules: [] }))

      s.expect(Locator.attr('data-members-org', 'team-alpha')).toExist()
      s.expect(Locator.attr('data-members-team-note', '')).toHaveText(/signed roster/)
      // The roster decides who is in a team: nothing here adds, invites or removes.
      s.expect(Locator.attr('data-members-action', 'add')).toBeAbsent()
      s.expect(Locator.attr('data-members-action', 'invite')).toBeAbsent()
      s.expect(Locator.attr('data-members-action', 'remove')).toBeAbsent()
      // A team never turns membership on, so the first organization is still one press away.
      s.expect(createOrganization).toExist()
    }),
  )

  it('the organization picker says which one is a team', () => {
    assert.strictEqual(orgLabel(alpha), 'Alpha · team')
    assert.strictEqual(orgLabel({ id: 'acme', name: 'Acme', isDefault: alpha.isDefault, createdBy: alpha.createdBy, createdAt: alpha.createdAt }), 'acme')
  })
})
