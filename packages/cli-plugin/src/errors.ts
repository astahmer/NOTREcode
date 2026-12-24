import { Schema } from 'effect'

/**
 * Stable error codes. Invocation mistakes exit 2, a missing target 4, a change that was not applied 5, an interrupt 130,
 * every other failure 1. Scripts match on the code (in the `--json` envelope) or on the exit code.
 */
export const errorCodes = {
  unknown_command: 2,
  unknown_option: 2,
  missing_required: 2,
  unexpected_argument: 2,
  invalid_value: 2,
  operation_failed: 1,
  config_invalid: 1,
  server_unreachable: 1,
  /** Something answers where this home's server recorded itself and did not prove it is that server. */
  server_unproven: 1,
  timeout: 1,
  not_found: 4,
  not_applied: 5,
  cancelled: 130,
} as const
export type ErrorCode = keyof typeof errorCodes

const ErrorCodeSchema = Schema.Literals([
  'unknown_command',
  'unknown_option',
  'missing_required',
  'unexpected_argument',
  'invalid_value',
  'operation_failed',
  'config_invalid',
  'server_unreachable',
  'server_unproven',
  'timeout',
  'not_found',
  'not_applied',
  'cancelled',
])

/** A failure a person can act on: the message says what went wrong, the hint says what to do next. */
export class CliFailure extends Schema.TaggedError<CliFailure>()('CliFailure', {
  code: ErrorCodeSchema,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const failure = (message: string, hint: string, code: ErrorCode = 'operation_failed') => new CliFailure({ code, message, hint })
