import { Config, Effect, type FileSystem, Option } from 'effect'
import type { ScriptedModel, ScriptedModelInvalid } from '@notrecode/models/scripted-file'

/**
 * The test-only model switches a surface reads before it boots (`NOTRECODE_SCRIPTED_MODEL`, `NOTRECODE_OFFLINE_MODEL`).
 * The models plugin owns them; a shell reaches them here instead of importing the plugin, and the module loads only when
 * one is set, so a build that does not ship the plugin boots and the core never evaluates it for a command that calls no
 * model.
 */
export type { ScriptedModel }

const scriptedFile = Effect.promise(() => import('@notrecode/models/scripted-file'))

/** A variable that cannot be read counts as set, so the plugin reports it. */
const variableSet = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(value => Option.isSome(value) && value.value.length > 0),
    Effect.orElseSucceed(() => true),
  )

/** The `NOTRECODE_SCRIPTED_MODEL` script, or `undefined` when it is unset. */
export const loadScriptedModel: Effect.Effect<ScriptedModel | undefined, ScriptedModelInvalid, FileSystem.FileSystem> = Effect.flatMap(
  variableSet('NOTRECODE_SCRIPTED_MODEL'),
  set => (set ? Effect.flatMap(scriptedFile, module => module.loadScriptedModel) : Effect.succeed(undefined)),
)

/** `NOTRECODE_OFFLINE_MODEL=1`: load the test-only offline demo model. */
export const offlineModelFlag: Effect.Effect<boolean> = Effect.flatMap(variableSet('NOTRECODE_OFFLINE_MODEL'), set =>
  set ? Effect.flatMap(scriptedFile, module => module.offlineModelFlag) : Effect.succeed(false),
)
