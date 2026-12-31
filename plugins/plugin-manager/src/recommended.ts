import { Effect } from 'effect'
import type { MarketEntry } from './contracts.ts'
import type { makeManager } from './manager.ts'

/**
 * The first run's Recommended plugins step (marketplace-plan D11, Raycast's onboarding): the recommended built-ins that
 * are off here and the public catalog's recommended plugins this installation does not have, offered once with a toggle
 * each. Answering it, even with nothing picked, records the step as answered, so setup does not ask again.
 */

type Manager = Effect.Success<ReturnType<typeof makeManager>>

/** How the step is recorded once answered (`<plugin>/<step>` in `onboarding.json`). */
const stepKey = 'harness/recommended-plugins'

const offered = (entry: MarketEntry) => entry.recommended && (entry.kind === 'index' || (entry.kind === 'builtin' && entry.status === 'disabled'))

const make = <E extends { readonly message: string }, R>(options: {
  readonly catalog: Effect.Effect<{ readonly entries: ReadonlyArray<MarketEntry> }, E, R>
  readonly manager: Manager
}) => {
  const choicesOf = (entries: ReadonlyArray<MarketEntry>) =>
    entries.filter(offered).map(entry => ({
      id: entry.id,
      name: entry.name,
      pitch: entry.pitch ?? entry.description,
      kind: entry.kind === 'index' ? ('index' as const) : ('builtin' as const),
      install: entry.install,
    }))

  const list = Effect.gen(function* () {
    const choices = choicesOf((yield* options.catalog).entries)
    const answered = yield* options.manager.decided(stepKey)

    return { decided: answered || choices.length === 0, choices }
  }).pipe(Effect.withSpan('recommended plugins list'))

  const apply = Effect.fn('recommended plugins apply')(function* (input: { readonly ids: string }) {
    const picked = new Set(
      input.ids
        .split(',')
        .map(id => id.trim())
        .filter(id => id !== ''),
    )
    const choices = choicesOf((yield* options.catalog).entries).filter(choice => picked.has(choice.id))
    const enabled: Array<string> = []
    const installed: Array<string> = []
    const pending: Array<{ readonly id: string; readonly reason: string; readonly command: string }> = []
    for (const id of picked)
      if (!choices.some(choice => choice.id === id))
        pending.push({ id, reason: 'not a recommended plugin this installation can enable', command: 'notre plugins recommended' })
    // One at a time: each enable or install writes the config and loads a new generation, so two at once would race.
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each write builds on the generation the previous one loaded
    for (const choice of choices) {
      if (choice.install === null) {
        const result = yield* Effect.result(options.manager.enable({ id: choice.id }))
        if (result._tag === 'Success') enabled.push(choice.id)
        else pending.push({ id: choice.id, reason: result.failure.message, command: `notre plugins enable ${choice.id}` })
        continue
      }
      const result = yield* Effect.result(options.manager.install({ source: choice.install }))
      if (result._tag === 'Success') {
        installed.push(choice.id)
        continue
      }
      const failure = result.failure
      const grants = failure._tag === 'PluginPermissionsMissing' ? failure.missing.map(token => ` --grant ${token}`).join('') : ''
      pending.push({
        id: choice.id,
        reason: failure._tag === 'PluginPermissionsMissing' ? `asks for ${failure.missing.join(', ')}` : failure.message,
        command: `notre plugins add ${choice.install}${grants}`,
      })
    }
    yield* options.manager.decide(stepKey)

    return { enabled, installed, pending }
  })

  return { list, apply }
}

export class Recommended {
  static readonly make = make
}
