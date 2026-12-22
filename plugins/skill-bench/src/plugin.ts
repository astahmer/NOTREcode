import { EventBus } from '@notrecode/events-bus/bus'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { Effect, FileSystem, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeBench } from './bench.ts'
import {
  operations,
  skillbenchDraft,
  skillbenchEstimate,
  skillbenchLeaderboard,
  skillbenchLint,
  skillbenchLive,
  skillbenchMatch,
  skillbenchMatches,
  skillbenchRun,
} from './contracts.ts'
import { makeDraft } from './draft.ts'
import { exposures } from './exposures.ts'
import { makeLiveBoard } from './live.ts'
import { makeStore, migrations } from './store.ts'
import { arenaPanel } from './ui-metadata.ts'

/**
 * Skill bench: is a skill any good, and is it better than another? A free lint, drafted tasks for review, and matches
 * played through evals.run with a blind pairwise judge, stored and ranked (plans/work/agent-profiles-and-evals.md §14).
 */
export const skillBenchPlugin = () =>
  definePlugin({
    id: 'skill-bench',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'skill-bench', migrations })
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const live = yield* makeLiveBoard({ bus: yield* EventBus })
      const bench = makeBench({ fs, path, store: makeStore(sql), live })
      const draft = makeDraft({ fs, path, resolve: bench.resolveSource })

      return [
        contribute(skillbenchLint).impl({ name: 'builtin', strength: 'default', run: bench.lint }),
        contribute(skillbenchDraft).impl({ name: 'model', strength: 'default', run: draft }),
        contribute(skillbenchEstimate).impl({ name: 'evals', strength: 'default', run: bench.estimate }),
        contribute(skillbenchRun).impl({ name: 'evals', strength: 'default', run: bench.run }),
        contribute(skillbenchMatches).impl({ name: 'sqlite', strength: 'default', run: bench.matches }),
        contribute(skillbenchMatch).impl({ name: 'sqlite', strength: 'default', run: bench.match }),
        contribute(skillbenchLeaderboard).impl({ name: 'sqlite', strength: 'default', run: bench.leaderboard }),
        contribute(skillbenchLive).impl({ name: 'events-bus', strength: 'default', run: () => live.changes }),
        exposures,
        contributeUi({ plugin: 'skill-bench', entries: [arenaPanel] }),
      ]
    }),
  })
