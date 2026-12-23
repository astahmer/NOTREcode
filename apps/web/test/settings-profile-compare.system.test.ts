import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { openSettings, platform, seeAttached, seeText, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]

const JsonObject = Schema.Record(Schema.String, Schema.Json)

const profile = (name: string, config: Schema.Json) => JSON.stringify({ format: 'notrecode.profile', version: 1, name, config })

/** Settings › Profiles › Compare (portability R4): what switching to a profile changes, plugins and settings apart. */
describe('Settings > Profiles > Compare', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens what another profile changes against the active one',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, home } = yield* openLiveSession('[]')
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
          yield* fs.writeFileString(path.join(home, 'profiles', 'mine.json'), profile('mine', { approvals: { mode: 'auto-edit' } }))
          yield* fs.writeFileString(
            path.join(home, 'profiles', 'review.json'),
            profile('review', { approvals: { mode: 'ask' }, plugins: { builtin: { 'prompt-stash': { enabled: true } } } }),
          )
          const configFile = path.join(home, 'config.json')
          const existing = (yield* fs.exists(configFile))
            ? Schema.decodeUnknownSync(Schema.fromJsonString(JsonObject))(yield* fs.readFileString(configFile))
            : {}
          yield* fs.writeFileString(configFile, JSON.stringify({ ...existing, profile: { default: 'mine' } }))
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Profiles')
            yield* seeAttached(page, '#profile-compare-review')
            yield* Effect.promise(() => page.locator('#profile-compare-review').click())
            yield* seeText(page, '#profile-diff-review [data-diff-kind="plugin"]', 'prompt-stash')
            yield* seeText(page, '#profile-diff-review [data-diff-kind="setting"]', 'auto-edit → ask')
            yield* Effect.promise(() => page.locator('#profile-diff-review').scrollIntoViewIfNeeded())
            yield* paths.shoot(page, `profile-compare-${viewport.name}.png`)
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.provide(NodeServices.layer)),
      liveTimeout,
    )
  })
})
