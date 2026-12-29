import { Option, Schema } from 'effect'
import type { WireError } from '@notrecode/kernel/errors'

const OperationErrorFields = Schema.Struct({
  _tag: Schema.String,
  message: Schema.optionalKey(Schema.String),
  stderr: Schema.optionalKey(Schema.String),
  output: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})

const decodeOperationError = Schema.decodeUnknownOption(OperationErrorFields)

const ERROR_TEXT_MAX_LENGTH = 400

const operationErrorText = (error: typeof OperationErrorFields.Type): string => {
  const said = [error.message, error.stderr, error.output].find(text => text !== undefined && text.trim() !== '')?.trim() ?? error._tag
  const text = said.length <= ERROR_TEXT_MAX_LENGTH ? said : `${said.slice(0, ERROR_TEXT_MAX_LENGTH)}…`
  return error.hint === undefined || error.hint.trim() === '' ? text : `${text} ${error.hint.trim()}`
}

export const describeWireError = (error: WireError): string =>
  Option.match(error._tag === 'OperationFailed' ? decodeOperationError(error.error) : Option.none(), {
    onNone: () => `${error._tag}: ${error.message}`,
    onSome: operationErrorText,
  })
