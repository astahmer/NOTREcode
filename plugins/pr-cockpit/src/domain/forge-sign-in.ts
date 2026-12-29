import { Schema } from 'effect'
import { ForgeHost } from './forge-repository.ts'

export const ForgeSignInReason = Schema.Literals(['cli-missing', 'signed-out'])
export type ForgeSignInReason = typeof ForgeSignInReason.Type

export const ForgeSignIn = Schema.Struct({
  host: ForgeHost,
  forgeName: Schema.String,
  reason: ForgeSignInReason,
  message: Schema.String,
  hint: Schema.String,
})
export type ForgeSignIn = typeof ForgeSignIn.Type
