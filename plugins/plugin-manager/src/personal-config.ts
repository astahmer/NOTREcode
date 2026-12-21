import { callerRootedAtOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { PersonalFields } from '@notrecode/runtime-contracts/personal-fields'
import { Effect, type Schema } from 'effect'
import type { PackDocument, PluginDetail } from './contracts.ts'

/**
 * A plugin's config as a caller that is not the installation owner may read it: other people's rows of a per-person
 * setting left out (`inbox.email.recipients` keeps the caller's own address only, M51). `plugins.info` and `packs.export`
 * are `@default` reads that hand a plugin's stored config out whole, so without this any member read every member's
 * mail address through them while `config.get` already narrowed it (PR #82 review, must-fix 3).
 */

const narrowed = (plugin: string, config: Schema.Json | null, me: string): Schema.Json | null =>
  config === null ? null : PersonalFields.pluginConfig(plugin, config, me)

const info = (detail: PluginDetail, me: string): PluginDetail => ({
  ...detail,
  config: narrowed(detail.id, detail.config, me),
  settings: {
    installation: { ...detail.settings.installation, config: narrowed(detail.id, detail.settings.installation.config, me) },
    project: detail.settings.project === null ? null : { ...detail.settings.project, config: narrowed(detail.id, detail.settings.project.config, me) },
  },
})

const pack = (document: PackDocument, me: string): PackDocument =>
  document.plugins === undefined
    ? document
    : {
        ...document,
        plugins: document.plugins.map(plugin =>
          plugin.config === undefined ? plugin : { ...plugin, config: PersonalFields.pluginConfig(plugin.id, plugin.config, me) },
        ),
      }

/**
 * `read`'s answer as its caller may see it, checked per call: one generation serves the owner (and the process itself,
 * and what it started) whole, and every other caller narrowed to their own rows.
 */
const viewed = <A, E, R>(read: Effect.Effect<A, E, R>, narrow: (answer: A, me: string) => A) =>
  Effect.flatMap(callerRootedAtOwner, owner =>
    owner ? read : Effect.flatMap(CurrentInvocation, invocation => Effect.map(read, answer => narrow(answer, invocation.participant.id))),
  )

export const PersonalConfig = { info, pack, viewed } as const
