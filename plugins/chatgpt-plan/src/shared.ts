import { Context, Effect, type Redacted, Schema } from 'effect'

/** The provider id, the account id and the prefix of every model this plugin serves. */
export const planProvider = 'chatgpt-plan'

/** The secret entry that holds a `PlanSession` as JSON. */
export const planSecretAlias = 'CHATGPT_PLAN_SESSION'

export const planScope = 'chatgpt.tokens.use.direct'
export const planScopes = `openid profile email offline_access resource.invoke ${planScope}`
export const planResource = 'https://api.openai.com/v1'

/** The client id a first registration sends; the callback answers with the one issued to this installation. */
export const firstClientId = 'dynamic_agent_client'

/** What OpenAI shows the person as the name of this app. */
export const planAgentName = 'NOTREcode'

/** Where the plan's own usage is shown. The plan route gives no reset time, so no message promises one. */
export const planLimitLink = 'https://chatgpt.com/settings/usage'

export const PlanErrorReason = Schema.Literals([
  /** The callback or pasted address is not the answer to the pending sign-in (address, state, client id). */
  'wrong-callback',
  /** A first registration came back without an issued client id. */
  'incomplete-registration',
  /** The person, or OpenAI, declined. */
  'declined',
  /** The ID token failed a check: signature, algorithm, issuer, audience, expiry or nonce. */
  'bad-identity',
  /** Another ChatGPT account than the saved one signed in. */
  'other-account',
  /** No sign-in is pending, or it was used, cancelled or timed out. */
  'no-sign-in',
  /** No usable tokens: sign in again. */
  'signed-out',
  /** Signed in, but plan use was not granted. */
  'not-granted',
  /** The new tokens could not be written to the secret store. */
  'not-stored',
  /** The secret store could not be read, so whether a sign-in is saved is not known. Nothing is cleared for it. */
  'not-readable',
  /** OpenAI refused this client: signing in again does not help. */
  'invalid-client',
  /** Network error, 429 or 5xx: nothing was lost, try later. */
  'unavailable',
  /** This host or address is not supported (Cloudflare, a base address that is not loopback). */
  'unsupported-host',
])
export type PlanErrorReason = typeof PlanErrorReason.Type

/** `message` and `hint` are written here in full: never an address, a token, a code or a body OpenAI answered. */
export class PlanError extends Schema.TaggedError<PlanError>()('ChatGptPlanError', {
  reason: PlanErrorReason,
  message: Schema.String,
  hint: Schema.String,
}) {}

const Token = Schema.RedactedFromValue(Schema.NonEmptyString)

const PlanTokens = Schema.Struct({
  access: Token,
  refresh: Token,
  /** Epoch milliseconds at which the access token ends. */
  expiresAt: Schema.Int,
  scopes: Schema.Array(Schema.String),
})

/** One registration of this installation. `tokens: null` is signed out: the registration stays for the next sign-in. */
export const PlanSession = Schema.Struct({
  clientId: Schema.NonEmptyString,
  /** `urn:uuid:<v4>`, stable for this installation. */
  hostId: Schema.NonEmptyString,
  /** The person's identity; `email` is only shown to them. */
  sub: Schema.NonEmptyString,
  email: Schema.NullOr(Schema.String),
  tokens: Schema.NullOr(PlanTokens),
})
export type PlanSession = typeof PlanSession.Type

/** Where the session is kept. The plugin builds it over `secrets.set` and `Secrets`; the only place that encodes tokens. */
export interface PlanVaultShape {
  /** `null`: nothing is saved. `not-readable`: that is not known. `signed-out`: an entry is there and says nothing usable. */
  readonly read: Effect.Effect<PlanSession | null, PlanError>
  /** Replaces the whole entry. Fails with `not-stored`. */
  readonly write: (session: PlanSession) => Effect.Effect<void, PlanError>
}
export class PlanVault extends Context.Service<PlanVault, PlanVaultShape>()('notrecode/chatgpt-plan/PlanVault') {}

/** A kept sign-in without its tokens. */
export type KeptSession = Omit<PlanSession, 'tokens'> & { readonly signedIn: boolean; readonly granted: boolean }

/** What is needed to withdraw a sign-in at OpenAI: its client and its refresh token. */
export interface HeldSignIn {
  readonly clientId: string
  readonly refresh: Redacted.Redacted<string>
}

/** What `src/tokens.ts` gives the rest of the plugin. */
export interface PlanTokensShape {
  /** A bearer valid for at least a minute, renewed when needed. One renewal at a time. */
  readonly bearer: Effect.Effect<Redacted.Redacted<string>, PlanError>
  readonly session: Effect.Effect<KeptSession | null, PlanError>
  /** Keeps a verified new session and withdraws the refresh token of the one it replaces. */
  readonly adopt: (session: PlanSession) => Effect.Effect<void, PlanError>
  /** Notes a sign-in OpenAI just gave: until it is kept or withdrawn, the end of the plugin withdraws it. */
  readonly hold: (held: HeldSignIn) => Effect.Effect<void>
  /** Withdraws a sign-in that was obtained and is not kept. Best effort, and nobody waits for it. */
  readonly withdraw: (held: HeldSignIn) => Effect.Effect<void>
  /** `withdrawn: false`: cleared here, but OpenAI did not confirm it. */
  readonly signOut: Effect.Effect<{ readonly withdrawn: boolean }, PlanError>
}

/** The OpenAI addresses, replaceable by a loopback one for tests only. */
export interface PlanEndpoints {
  readonly auth: string
  readonly api: string
}
export const openAiEndpoints: PlanEndpoints = { auth: 'https://auth.openai.com', api: 'https://api.openai.com' }
