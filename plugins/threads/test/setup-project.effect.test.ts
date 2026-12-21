// @vitest-environment happy-dom
import { Story } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { ProjectPickerEvents } from '../src/ui/project-picker.ts'
import { Configure, SetupProjectMessage, SetupProjectNoDeps } from '../src/ui/setup-project.ts'

/**
 * The first-run folder picker threads contributes to `setup.project`: the card draws it without importing threads, so
 * what it hears is the slot's answer, `{ project }` or `{ clone: { parent, source } }`, as the slot catalog names it.
 */

const configured = () =>
  Effect.map(Story.make(SetupProjectNoDeps, {}), s =>
    s.resolve(Configure, SetupProjectMessage.Configured({ picker: { id: 'setup-project', project: '/work/acme' } })),
  )

describe('the setup.project slot item', () => {
  it.effect('story: a chosen or added folder answers { project }', () =>
    Effect.gen(function* () {
      const s = yield* configured()
      s.send(SetupProjectMessage.Picked({ event: ProjectPickerEvents.Chose({ project: '/work/acme' }) }))
        .emitted(IslandEvents.Answered({ value: { project: '/work/acme' } }))
        .expectNone()
      s.send(SetupProjectMessage.Picked({ event: ProjectPickerEvents.Added({ path: '/work/new' }) }))
        .emitted(IslandEvents.Answered({ value: { project: '/work/new' } }))
        .expectNone()
    }),
  )

  it.effect('story: Clone a repository… answers { clone } with the parent and what was typed', () =>
    Effect.gen(function* () {
      const s = yield* configured()
      s.send(SetupProjectMessage.Picked({ event: ProjectPickerEvents.RequestedClone({ source: 'git@host:acme.git', parent: '~/dev' }) }))
        .emitted(IslandEvents.Answered({ value: { clone: { parent: '~/dev', source: 'git@host:acme.git' } } }))
        .expectNone()
    }),
  )
})
