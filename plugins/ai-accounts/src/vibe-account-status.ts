import { Effect, Option, Schema, type Duration } from 'effect'
import type { CliRunner } from './cli-runner.ts'
import { type AuthStatus, noLocalProfile } from './contracts.ts'

const SetupReply = Schema.Struct({
  id: Schema.Literal(2),
  result: Schema.optionalKey(
    Schema.Struct({
      hasApiKey: Schema.Boolean,
      activeCredentialSource: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  error: Schema.optionalKey(Schema.Unknown),
})
const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(SetupReply))
const decodeReplyId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ id: SetupReply.fields.id })))

// Vibe 3.1.5 serializes camelCase on the wire. setup/status needs no session, provider request or turn.
const requests = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'notrecode', version: '0.1.0' }, capabilities: {} } },
  { jsonrpc: '2.0', method: 'initialized', params: {} },
  { jsonrpc: '2.0', id: 2, method: 'setup/status', params: {} },
].map(request => JSON.stringify(request))

type Reading = Pick<AuthStatus, 'state' | 'method' | 'detail'>

const unknown = (detail: string): Reading => ({ state: 'unknown', method: null, detail })

/** A Vibe account with no profile on this machine: no probe, and never a guess at ~/.vibe or the keyring. */
export const noLocalProfileReading: Reading = {
  state: 'unknown',
  method: noLocalProfile,
  detail:
    'No Vibe profile for this account on this machine: adopt this machine’s Vibe login (accounts.adopt with kinds: [vibe]), or add the account again with its profileDir.',
}
/** What one check learned; `timedOut`: Vibe was still starting when the bound ran out, so nothing about the sign-in. */
export interface VibeReading extends Reading {
  readonly timedOut?: true
}

const noAnswer = unknown(
  'vibe-app-server did not answer setup/status: check Vibe 3.1.5 or newer is installed on the account host, then run accounts.status again.',
)

const readingOf = (lines: ReadonlyArray<string>): Reading => {
  for (const line of lines) {
    const reply = decodeReply(line)
    if (Option.isNone(reply)) continue
    const result = reply.value.result
    if (reply.value.error !== undefined || result === undefined) return noAnswer
    const source = result.activeCredentialSource
    if (source === 'cli_oidc') return { state: 'authenticated', method: 'vibe-oidc', detail: 'Vibe selected the profile’s own browser sign-in.' }
    if (source === 'vibe_home_env_file' && result.hasApiKey)
      return { state: 'authenticated', method: 'api-key', detail: 'Vibe resolved a key from the named CLI profile.' }
    if (source == null && !result.hasApiKey)
      return { state: 'unauthenticated', method: null, detail: 'Vibe found no sign-in for this profile: run accounts.signIn on the account host.' }
    // An empty VIBE_HOME can still see the host’s ambient keyring. It proves nothing about the named profile.
    return unknown('Vibe did not identify a profile-owned sign-in: sign in to this Vibe home on its account host, then run accounts.status again.')
  }
  return noAnswer
}

/** Read only the CLI's redacted setup verdict, on the host that owns the profile. Never open its credential files. */
export const readVibeAccountStatus = (input: {
  readonly runner: CliRunner
  readonly binary: string
  readonly args: ReadonlyArray<string>
  readonly profileDir: string
  readonly timeout: Duration.Input
}) =>
  input.runner
    .run({
      binary: input.binary,
      args: input.args,
      environment: { VIBE_HOME: input.profileDir, MISTRAL_API_KEY: null, VIBE_AUTH_MECHANISM: null },
      stdin: requests,
      keepStdinOpen: true,
      done: line => Option.isSome(decodeReplyId(line)),
      timeout: input.timeout,
    })
    .pipe(
      Effect.map((output): VibeReading => readingOf(output.stdout)),
      Effect.catch(error =>
        Effect.succeed<VibeReading>(
          error.timedOut === true
            ? { ...unknown(`${error.message}. Check again with accounts.status when this machine is less busy.`), timedOut: true }
            : noAnswer,
        ),
      ),
      Effect.withSpan('vibe account probe'),
    )
