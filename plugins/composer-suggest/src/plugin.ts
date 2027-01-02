import { type Contribution, contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { threadsGet } from '@notrecode/threads/contracts'
import { Clock, Effect, Schema } from 'effect'
import { ComposerSuggestConfig, composerSuggest, composerSuggestCandidates } from './contracts.ts'
import { entries as catalogRows } from './exposures.ts'
import { Ranking } from './rank.ts'
import { typingSuggestion } from './ui-metadata.ts'
import { commandsSource, pathsContribution, promptsSource, skillsSource, wordsSource } from './sources.ts'

const defaultMinScore = 0.35
const defaultMaxLength = 80

/**
 * Suggestions in the message box while a person types: `composer.suggest` asks every source through
 * `composer.suggestCandidates` and keeps the one clear winner. Local sources only, each behind its own switch; none spends
 * tokens. The view that shows it and the keys that take it belong to the shared message box seam.
 */
export const composerSuggestPlugin = (options: ComposerSuggestConfig = {}) =>
  definePlugin({
    id: 'composer-suggest',
    version: '0.1.0',
    operations: [composerSuggest, composerSuggestCandidates],
    setup: Effect.gen(function* () {
      const config = yield* Schema.decodeUnknownEffect(ComposerSuggestConfig)(options)
      const minScore = config.minScore ?? defaultMinScore
      const maxLength = config.maxLength ?? defaultMaxLength
      const sources: Array<Contribution> = []
      if (config.prompts !== false) sources.push(yield* promptsSource)
      if (config.paths !== false) sources.push(pathsContribution)
      if (config.skills !== false) sources.push(yield* skillsSource)
      if (config.commands !== false) sources.push(yield* commandsSource)
      if (config.words !== false) sources.push(yield* wordsSource)

      return [
        whenLoaded(exposeTools({ name: 'composer-suggest-catalog', defaults: true, entries: catalogRows })),
        contributeUi({ plugin: 'composer-suggest', entries: [typingSuggestion] }),
        contribute(composerSuggestCandidates).impl({ name: 'none', strength: 'default', run: () => Effect.succeed([]) }),
        ...sources,
        contribute(composerSuggest).impl({
          name: 'local',
          strength: 'default',
          run: Effect.fn('composer suggest')(function* (input) {
            const typed = Ranking.typedAt(input.draft, input.caret ?? input.draft.length)
            if (typed === null) return { suggestion: null }
            const kernel = yield* Kernel
            // A thread the caller may not read, or that is gone, has no suggestion rather than an error per keystroke.
            const thread = yield* kernel.invoke(threadsGet, { thread: input.thread }).pipe(Effect.option)
            if (thread._tag === 'None') return { suggestion: null }
            const candidates = yield* kernel.invoke(composerSuggestCandidates, {
              thread: thread.value.id,
              project: thread.value.project,
              line: typed.line,
              word: typed.word,
            })
            const now = yield* Clock.currentTimeMillis

            return { suggestion: Ranking.best(candidates, typed, { now, minScore, maxLength }) }
          }),
        }),
      ]
    }),
  })
