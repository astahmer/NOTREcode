import { Schema } from 'effect'

/**
 * What the terminal shell can draw from a feature a plugin declares; a shell capability, never a plugin's name in other
 * words. `lease`: a terminal pairing chip and its revoke action. `choice-card`: a card under the transcript with options
 * a person picks. `context-source`: a read of the open thread's context and its mode. `picker-source`: rows a picker
 * chooses from. The list holds only what the shell draws: a kind with no drawing is refused, so a plugin cannot ship a
 * feature nothing shows (plans/work/composition-from-profiles.md D15).
 */
export const TuiFeatureKind = Schema.Literals(['lease', 'choice-card', 'context-source', 'picker-source'])
export type TuiFeatureKind = typeof TuiFeatureKind.Type
