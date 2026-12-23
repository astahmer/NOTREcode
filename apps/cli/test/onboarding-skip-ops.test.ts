import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * The round trip `onboarding-skip.system.test.ts` proves by clicking, without the card: `onboarding.skip` writes the
 * step into `<home>/onboarding.json` and skipping with `skipped: false` takes it back out. What stays in the browser
 * test is the card drawing what `onboarding.status` reports at 1280 and 390 px, which needs a declared step.
 *
 * The card holds no decision of its own (its own words), so the file is the claim: a step of the round trip that the
 * file does not carry is a bug the drawn page can only show, never explain.
 */

const OnboardingState = Schema.fromJsonString(Schema.Struct({ skipped: Schema.Array(Schema.String) }))

const SkipAnswer = Schema.fromJsonString(Schema.Struct({ plugin: Schema.String, id: Schema.String, skipped: Schema.Boolean }))

const step = { plugin: 'harness', id: 'first-thread' } as const

describe('the first-run card’s skip, as the installation home keeps it', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'skip writes the step into onboarding.json, status reports it skipped, and offering it again clears it',
      () =>
        Effect.gen(function* () {
          const home = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const file = path.join(home.home, 'onboarding.json')
          const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: home.home, project: home.project, args })
          const skip = (skipped: boolean) =>
            Effect.gen(function* () {
              const answer = yield* notre('--json', 'ops', 'run', 'onboarding.skip', JSON.stringify({ ...step, skipped }))
              assert.isTrue(answer.success, answer.output)

              return Schema.decodeUnknownSync(SkipAnswer)(answer.stdout)
            })

          assert.deepStrictEqual(yield* skip(true), { ...step, skipped: true }, 'the operation reports the step it marked')
          assert.deepStrictEqual(
            Schema.decodeUnknownSync(OnboardingState)(yield* fs.readFileString(file)).skipped,
            ['harness/first-thread'],
            'the home’s file carries the step the card skipped',
          )
          assert.deepStrictEqual(yield* skip(false), { ...step, skipped: false }, 'offer again answers the same way')
          assert.deepStrictEqual(
            Schema.decodeUnknownSync(OnboardingState)(yield* fs.readFileString(file)).skipped,
            [],
            'offer again takes the step back out of the file',
          )
        }).pipe(Effect.scoped),
      60_000,
    )
  })
})
