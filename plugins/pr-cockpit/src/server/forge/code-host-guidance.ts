import type { WireError } from '@notrecode/kernel/errors'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Schema } from 'effect'
import { describeWireError } from '../kernel/describe-wire-error.ts'

const PLUGIN_STATUSES = ['enabled', 'settings-only', 'not-installed', 'disabled', 'failed', 'pending'] as const

const ListedPlugins = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    status: Schema.Literals(PLUGIN_STATUSES),
  }),
)
const decodeListedPlugins = Schema.decodeUnknownEffect(ListedPlugins)

const PluginRequires = Schema.Struct({ requires: Schema.Array(Schema.String) })
const decodePluginRequires = Schema.decodeUnknownEffect(PluginRequires)

const CANDIDATE_CONCURRENCY = 4

const requiresPrCockpit = (requirement: string): boolean => requirement === 'pr-cockpit' || requirement.startsWith('pr-cockpit@')

export class CodeHostGuidance {
  static readonly genericMessage = 'PR Cockpit has no code host to read. Enable a code host plugin for PR Cockpit in Settings › Plugins, then select Refresh.'

  static readonly unreadable = (error: WireError): string => {
    const reason = describeWireError(error)
    const sentence = reason.endsWith('.') ? reason : `${reason}.`
    return `PR Cockpit could not read its code hosts: ${sentence} Check the plugins in Settings › Plugins, then select Refresh.`
  }

  static readonly read = (kernel: Pick<KernelShape, 'invokeEncoded'>): Effect.Effect<string> =>
    Effect.gen(function* () {
      const listed = yield* kernel.invokeEncoded('plugins.list', { onboarding: false }).pipe(Effect.flatMap(decodeListedPlugins))
      const switchedOff = listed.filter(plugin => plugin.status === 'disabled')
      const requirements = yield* Effect.forEach(
        switchedOff,
        plugin =>
          kernel.invokeEncoded('plugins.info', { id: plugin.id }).pipe(
            Effect.flatMap(decodePluginRequires),
            Effect.result,
            Effect.map(result => ({ plugin, result })),
          ),
        { concurrency: CANDIDATE_CONCURRENCY },
      )
      const candidates = requirements.flatMap(({ plugin, result }) =>
        result._tag === 'Success' && result.success.requires.some(requiresPrCockpit) ? [plugin] : [],
      )
      if (candidates.length === 0) {
        return CodeHostGuidance.genericMessage
      }
      const named = candidates.map(plugin => `${plugin.name} with \`notre plugins enable ${plugin.id}\``).join(' or ')

      return `PR Cockpit has no code host to read. Enable ${named} or in Settings › Plugins, then select Refresh.`
    }).pipe(
      Effect.catch(() => Effect.succeed(CodeHostGuidance.genericMessage)),
      Effect.withSpan('code host plugins read'),
    )
}

export const codeHostMessage = (readHosts: Effect.Effect<unknown, WireError>, guidance: Effect.Effect<string>): Effect.Effect<string> =>
  Effect.flatMap(Effect.result(readHosts), result => (result._tag === 'Failure' ? Effect.succeed(CodeHostGuidance.unreadable(result.failure)) : guidance))
