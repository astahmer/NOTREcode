import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option } from 'effect'
import { modelsList, providerOf } from './contracts.ts'
import { type UnservedModel } from './serving-contracts.ts'

/**
 * Whether no account here can serve `model`, read from `models.list`. Only evidence refuses: a bare id, a provider that
 * lists nothing here (a CLI's `claude-code/…`, a provider that is not loaded) or a failed read answer none, so a caller
 * that cannot tell lets the call fail or answer as it would have.
 */
export const unservedModel = Effect.fn('unserved model')(function* (model: string) {
  const provider = providerOf(model)
  if (provider === '') return Option.none<UnservedModel>()
  const kernel = yield* Kernel
  const listed = yield* kernel.invoke(modelsList, { provider }).pipe(Effect.orElseSucceed(() => []))
  const rows = listed.filter(row => row.provider === provider)
  if (rows.length === 0 || rows.some(row => row.available)) return Option.none<UnservedModel>()
  const key = rows.find(row => row.keyVariable !== undefined)?.keyVariable ?? `${provider.toUpperCase().replaceAll('-', '_')}_API_KEY`

  return Option.some<UnservedModel>({
    provider,
    message: `no ${provider} account here can serve ${model}`,
    hint: `Add a ${provider} account (\`notre accounts add\`, or { id, provider: '${provider}', apiKey: 'secret:${key}' } in models.accounts), or name a model an account here serves (\`notre models list\`).`,
  })
})
