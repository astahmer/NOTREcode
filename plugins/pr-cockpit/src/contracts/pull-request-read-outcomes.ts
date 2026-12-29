import { Schema } from 'effect'
import { ForgeHost } from '../domain/forge-repository.ts'
import { ForgeSignIn } from '../domain/forge-sign-in.ts'

export const pullRequestReadFailures = {
  SignInRequired: ForgeSignIn.fields,
  NotFound: { message: Schema.String },
  UnsupportedHost: { host: ForgeHost, message: Schema.String },
  ForgeRequestFailed: { host: ForgeHost, forgeName: Schema.String, message: Schema.String },
} as const
