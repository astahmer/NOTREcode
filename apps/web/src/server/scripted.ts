import { ScriptedScript, type ScriptedStep, ScriptFile, SerializedTurn } from '@maocode/models'
import { Config, Effect, FileSystem, Option, Schema } from 'effect'

/** The environment variable that points at a JSON script of model turns, as `mao` uses it. */
const scriptedModelVariable = 'MAOCODE_SCRIPTED_MODEL'

class ScriptedScriptInvalid extends Schema.TaggedError<ScriptedScriptInvalid>()('ScriptedScriptInvalid', {
  file: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * Loads the scripted model turns when `MAOCODE_SCRIPTED_MODEL` is set. The provider is a real provider
 * (same decoding, usage and spans), so the dev server exercises the production model path without a key. The turns play
 * exactly as `mao` plays them (`ScriptedScript.steps`): with a `match`, each conversation gets its own, so a scratch instance's
 * second thread, or a retry, never takes the turn another thread was scripted to get.
 */
export const loadScriptedTurns = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const configured = yield* Config.option(Config.String(scriptedModelVariable))
  const file = Option.getOrUndefined(configured)
  if (file === undefined || file.length === 0) return undefined
  const text = yield* fs.readFileString(file).pipe(
    Effect.mapError(
      () =>
        new ScriptedScriptInvalid({
          file,
          message: `${scriptedModelVariable} points at a file that cannot be read`,
          hint: 'Check the path, or unset MAOCODE_SCRIPTED_MODEL.',
        }),
    ),
  )
  const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ScriptFile))(text).pipe(
    Effect.mapError(
      error =>
        new ScriptedScriptInvalid({
          file,
          message: error.message,
          hint: 'Write a JSON array of turns (or {"turns": [...]}) with text/reasoning/toolCalls fields, or unset MAOCODE_SCRIPTED_MODEL.',
        }),
    ),
  )
  const turns = Schema.is(Schema.Array(SerializedTurn))(decoded) ? decoded : decoded.turns
  const bad = ScriptedScript.badMatch(turns)
  if (bad !== undefined)
    return yield* new ScriptedScriptInvalid({
      file,
      message: `match ${JSON.stringify(bad)} is not a regular expression`,
      hint: 'Fix the pattern (or drop `match` to play the turns in file order), or unset MAOCODE_SCRIPTED_MODEL.',
    })
  return ScriptedScript.steps(turns) satisfies ReadonlyArray<ScriptedStep>
})
