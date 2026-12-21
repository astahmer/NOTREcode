import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** A model whose provider lists models here but no account can call one: its call would fail with `missing-account`. */
export const UnservedModel = Schema.Struct({ provider: Schema.String, message: Schema.String, hint: Schema.String })
export type UnservedModel = typeof UnservedModel.Type

export const modelsUnserved = defineOperation({
  id: 'models.unserved',
  kind: 'query',
  description:
    'Why no account here can serve a `provider/model`, or null when one can or nothing here can tell. Read before starting a turn or arming a wake on that model.',
  input: Schema.Struct({ model: Schema.String }),
  output: Schema.NullOr(UnservedModel),
})
