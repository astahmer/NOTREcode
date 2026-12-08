import { ScriptedScript, type ScriptedStep, ScriptFile, SerializedTurn } from '@maocode/models/settings'
import { Config, Effect, FileSystem, Option, Schema } from 'effect'
import { cliErrors, type CliFailure } from './errors.ts'

/** The environment variable that points at a JSON script of model turns. */
const scriptedModelVariable = 'MAOCODE_SCRIPTED_MODEL'

const invalid = (file: string, message: string) =>
  cliErrors.failure(
    `${scriptedModelVariable} script ${file} is invalid: ${message}`,
    `Write a JSON array of turns (or {"turns": [...]}) with text/reasoning/toolCalls fields, or unset ${scriptedModelVariable}.`,
  )

/** The script a boot replays, and the model a turn starts with when it names none (`scripted/default` unless the file says). */
export interface ScriptedModel {
  readonly turns: ReadonlyArray<ScriptedStep>
  /** `scripted/<name>` when the file names one, else `undefined`: the turn keeps the agent's default, which the CLI then resolves. */
  readonly model: string | undefined
}

/**
 * Loads the scripted model turns when `MAOCODE_SCRIPTED_MODEL` is set. The scripted provider is a real provider (same
 * decoding, usage, cost and spans), so demos and tests exercise the production model path without an API key.
 */
export const loadScriptedTurns: Effect.Effect<ScriptedModel | undefined, CliFailure, FileSystem.FileSystem> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const configured = yield* Config.option(Config.String(scriptedModelVariable)).pipe(
    Effect.mapError(error =>
      cliErrors.failure(`cannot read ${scriptedModelVariable}: ${error.message}`, `Check the environment, or unset ${scriptedModelVariable}.`),
    ),
  )
  const file = Option.getOrUndefined(configured)
  if (file === undefined || file.length === 0) return undefined
  const text = yield* fs
    .readFileString(file)
    .pipe(
      Effect.mapError(() =>
        cliErrors.failure(`${scriptedModelVariable} points at ${file}, which cannot be read`, `Check the path, or unset ${scriptedModelVariable}.`),
      ),
    )
  const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ScriptFile))(text).pipe(Effect.mapError(error => invalid(file, error.message)))
  const turns = Schema.is(Schema.Array(SerializedTurn))(decoded) ? decoded : decoded.turns
  const name = Schema.is(Schema.Array(SerializedTurn))(decoded) ? undefined : decoded.model
  const bad = ScriptedScript.badMatch(turns)
  if (bad !== undefined) return yield* invalid(file, `match ${JSON.stringify(bad)} is not a regular expression`)
  return { turns: ScriptedScript.steps(turns), model: name === undefined ? undefined : `scripted/${name}` }
})
