import { ScriptFile, type SerializedTurn } from '@notrecode/models/settings'
import { Schema } from 'effect'

/**
 * The scripted model's turns as the dev server reads them (`NOTRECODE_SCRIPTED_MODEL`), encoded through the models
 * plugin's own `ScriptFile` Schema: a misspelled field fails the typecheck instead of a turn the model silently ignores.
 */
export const scriptedTurns = (turns: ReadonlyArray<SerializedTurn>): string => Schema.encodeSync(Schema.fromJsonString(ScriptFile))(turns)
