import { describe, it } from '@effect/vitest'
import { desktop, openPanel, openSession, phone, platform, seeAttached, seeText, seeVisible } from '@notrecode/web-testing'
import { Effect, FileSystem, Path } from 'effect'

const question = 'Where can I find the exported report?'
const fileOf = (state: string) => ['---', 'work: workstream', 'id: ws102030', '---', '# Asks', '', `- [ ] ${question} ^aaaa0001 state:${state}`, ''].join('\n')

describe('Questions follows a reply to a person', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'moves a question to Answered and back on an external edit without reloading',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* fs.makeTempDirectoryScoped()
          const file = path.join(project, 'plans', 'work', 'asks.md')
          yield* fs.makeDirectory(path.dirname(file), { recursive: true })
          yield* fs.writeFileString(file, fileOf('open seen:#1'))
          const { open, paths } = yield* openSession('[]', {
            devArgs: ['--project', project],
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'answered-asks'), { recursive: true })
          const row = '[data-question-row="a:aaaa0001"]'
          const answered = '[data-questions-status="answered"]'
          const pending = '[data-questions-status="open"]'
          for (const viewport of [desktop, phone]) {
            const page = yield* open(viewport)
            yield* seeAttached(page, '#connection[data-status="connected"]')
            yield* openPanel({ page, kind: 'questions.questions' })
            yield* seeVisible(page, row, 30_000)
            yield* seeText(page, pending, 'Open (1)')
            yield* paths.shoot(page, `answered-asks/before-${viewport.width}.png`)
            yield* fs.writeFileString(file, fileOf('answered seen:#1 answer:#2'))
            yield* seeVisible(page, answered + ':has-text("Answered (1)")', 15_000)
            yield* seeText(page, pending, 'Open (0)')
            yield* Effect.promise(() => page.locator(answered).click())
            yield* seeVisible(page, row)
            yield* paths.shoot(page, `answered-asks/after-${viewport.width}.png`)
            yield* fs.writeFileString(file, fileOf('open seen:#1'))
            yield* seeText(page, answered, 'Answered (0)')
            yield* Effect.promise(() => page.locator(pending).click())
            yield* seeVisible(page, row)
            yield* Effect.promise(() => page.close())
          }
        }),
      // One scratch server and two served browser sessions.
      90_000,
    )
  })
})
