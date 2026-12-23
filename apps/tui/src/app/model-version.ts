/**
 * The model shape the built-in screens read. A swapped module set that declares another version never sees the old
 * model (its fields are `unknown` to the new code): the loop carries the durable slice into `TuiModel.initial` instead,
 * unless the candidate brings a `migrate`.
 */
export const MODEL_VERSION = 5
