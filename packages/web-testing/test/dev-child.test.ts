import { expect, it } from '@effect/vitest'
import { testOwnerEnv, testOwnerVariable } from '@notrecode/host'
import { Effect } from 'effect'
import { devChildCommand } from '../src/dev-child.ts'

it.effect('a dev session cannot unset or redirect its owner while clearing inherited settings', () =>
  Effect.gen(function* () {
    const owner = (yield* testOwnerEnv)[testOwnerVariable]
    expect(Number(owner)).toBeGreaterThan(1)
    for (const override of [undefined, '1']) {
      // Inspect the spawn description only. No process or process group is created.
      const command = yield* devChildCommand({
        dev: 'dev.ts',
        cwd: 'scratch',
        home: 'home',
        args: [],
        env: { [testOwnerVariable]: override, NOTRECODE_SCRIPTED_MODEL: undefined },
      })
      expect(command.options.env).toStrictEqual({ [testOwnerVariable]: owner, NOTRECODE_SCRIPTED_MODEL: undefined })
      expect(command.options.detached).toBe(true)
    }
  }),
)
