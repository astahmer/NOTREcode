import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

export class OwnerTokenFailure extends Schema.TaggedError<OwnerTokenFailure>()('OwnerTokenFailure', {
  reason: Schema.String,
  hint: Schema.String,
}) {}

export const serverOwnerToken = defineOperation({
  id: 'server.ownerToken',
  kind: 'mutation',
  asksAs: 'creates the owner token of the server',
  exposure: ['admin'],
  description:
    'Mint or report this installation’s owner server token. When server.tokens is empty it writes a random value to <home>/secrets/SERVER_OWNER (mode 0600) and records secret:SERVER_OWNER under server.tokens for the installation participant; otherwise it reports the first configured token. Never returns the value. Runs only when the person asked; `notre serve` and `notre setup` call it.',
  input: Schema.Struct({}),
  error: OwnerTokenFailure,
  output: Schema.Struct({
    minted: Schema.Boolean,
    token: Schema.String,
    participant: Schema.Struct({ id: Schema.String, kind: Schema.String }),
  }),
})
