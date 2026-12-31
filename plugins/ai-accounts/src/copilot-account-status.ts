import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import type { AuthStatus } from './contracts.ts'

/**
 * The Copilot CLI's own record of who signed in to a profile: `loggedInUsers` and `lastLoggedInUser` in
 * `$COPILOT_HOME/config.json` (the CLI's `GlobalStateLoadResult`, schema `schemas/api.schema.json` of Copilot CLI 1.0.98).
 * The token itself lives in the system keychain, or in other keys of the same file without one; only the two user keys
 * are kept, and nothing else of the file leaves this module (golden rule 7).
 */
const LoggedInUser = Schema.Struct({ host: Schema.String, login: Schema.String })
const SignedIn = Schema.Struct({
  loggedInUsers: Schema.optionalKey(Schema.Array(LoggedInUser)),
  lastLoggedInUser: Schema.optionalKey(LoggedInUser),
})
const decodeSignedIn = Schema.decodeUnknownOption(Schema.fromJsonString(SignedIn))

type Reading = Pick<AuthStatus, 'state' | 'method' | 'detail' | 'identity'>

const signedInPrefix = 'The Copilot CLI is signed in as'
const nobodyPrefix = 'The Copilot CLI records no signed-in user'

// The CLI writes `//` comment lines above the JSON.
const withoutComments = (text: string) =>
  text
    .split('\n')
    .filter(line => !line.trimStart().startsWith('//'))
    .join('\n')

/** No user in the record: `unknown` with the next step, since an environment token can sign the CLI in without one. */
const noUser = (profileDir: string): Reading => ({
  state: 'unknown',
  method: null,
  detail: `${nobodyPrefix} in ${profileDir}: run accounts.signIn for this account (it opens \`copilot login\` in its profile), then check again.`,
})

const readingOf = (text: string, profileDir: string): Reading => {
  const decoded = decodeSignedIn(withoutComments(text))
  if (Option.isNone(decoded))
    return {
      state: 'unknown',
      method: null,
      detail: 'The Copilot CLI config of this profile is in an unknown shape: update the Copilot CLI, then check again.',
    }
  const user = decoded.value.lastLoggedInUser ?? decoded.value.loggedInUsers?.[0]
  if (user === undefined) return noUser(profileDir)
  return { state: 'authenticated', method: user.login, detail: `${signedInPrefix} ${user.login} on ${user.host}.`, identity: { login: user.login } }
}

/** Reads the profile's sign-in record on this machine; a missing file is a profile nobody signed in to yet. */
const read = Effect.fn('copilot account probe')(function* (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly profileDir: string
}) {
  const text = yield* input.fs.readFileString(input.path.join(input.profileDir, 'config.json')).pipe(Effect.option)

  return Option.match(text, { onNone: () => noUser(input.profileDir), onSome: value => readingOf(value, input.profileDir) })
})

export class CopilotSignIn {
  static readonly read = read
  /** A recorded verdict that came from the record itself: once the record names nobody, it no longer holds. */
  static readonly fromRecord = (detail: string) => detail.startsWith(signedInPrefix)
  /** A recorded reading of a profile nobody signed in to. */
  static readonly namesNobody = (detail: string) => detail.startsWith(nobodyPrefix)
}
