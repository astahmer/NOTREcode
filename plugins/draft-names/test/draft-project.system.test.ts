import { assert, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { openSession, desktop, platform, seeVisible, seeText, seeGone, composerValue } from '@notrecode/web-plugin/testing'

it.layer(platform, { excludeTestServices: true })(it => {
  it.effect(
    'a new draft follows the selected project without sending or retaining earlier paths',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const base = yield* fs.makeTempDirectoryScoped({ prefix: 'draft-project-' })
        const session = yield* openSession('[]', { devArgs: ['--project', base] })

        for (const name of ['alpha', 'beta']) {
          const dir = path.join(base, name)
          yield* fs.makeDirectory(dir)
          yield* fs.writeFileString(path.join(dir, name + '.ts'), 'private content')
          yield* session.invoke('projects.add', { path: dir })
        }
        yield* session.invoke('config.set', { key: 'draft-names.enabled', value: true })
        const page = yield* session.open(desktop)
        const select = (name: string) =>
          Effect.gen(function* () {
            const dir = path.join(base, name)
            yield* Effect.promise(() => page.locator('[data-part="start-bar-row"] [data-project-chip]').press('Enter'))
            yield* Effect.promise(() => page.locator(`[data-folder-option="pick:${dir}"]`).click())
            yield* seeVisible(page, `[data-project-chip="${dir}"]`)
          })
        const field = page.locator('#message-draft')
        const drawer = '[data-part="draft-names"]'
        yield* select('alpha')
        yield* Effect.promise(() => field.focus())
        const text = 'compare alpha.ts with beta.ts'
        yield* Effect.promise(() => page.keyboard.type(text))
        yield* seeText(page, drawer, 'alpha.ts')
        yield* seeVisible(page, `[data-project-chip="${path.join(base, 'alpha')}"]`)
        yield* select('beta')
        yield* Effect.promise(() => field.focus())
        yield* seeText(page, drawer, 'beta.ts')
        yield* seeGone(page, drawer + ' :text("alpha.ts")')
        assert.strictEqual(yield* Effect.promise(() => composerValue(field)), text)
        assert.deepStrictEqual(session.pageErrors, [])
      }).pipe(Effect.scoped),
    120000,
  )
})
