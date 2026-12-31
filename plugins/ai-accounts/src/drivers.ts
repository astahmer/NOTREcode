import { codexStateStoreHint } from '@notrecode/agent-runtime-contracts/codex-state-store'
import { Option, Schema } from 'effect'
import type { AccountKind, AuthState, ExtraUsage, Identity, QuotaWindow } from './contracts.ts'

/**
 * One subscription CLI: how its profile is selected (environment only), how to ask it for auth status, how to sign in,
 * and how to read quota through a documented or sanctioned channel. Ported in spirit from `@dshfiles/ai-accounts`
 * (`claude-auth-status.ts`, `codex-home.ts`) and t3code (`claudeUsageLimits.ts`, `codexUsageLimits.ts`), MIT; here every
 * quota read goes through the official CLI, never through a token pulled out of its files.
 */

/** Variables a child gets: a string sets it, null removes it (so an inherited API key cannot override the subscription). */
export type ProfileEnvironment = Readonly<Record<string, string | null>>

export interface CliOutput {
  readonly exitCode: number | null
  readonly stdout: ReadonlyArray<string>
  readonly stderr: ReadonlyArray<string>
}

interface StatusReading {
  readonly state: AuthState
  readonly method: string | null
  readonly detail: string
  /** The signed-in email, organization or login the CLI's status names, when it names one. */
  readonly identity?: Identity
  /** The subscription plan the CLI names (`max`, `team`), when it names one. */
  readonly plan?: string | undefined
  /** When the CLI says the sign-in ends; null when it names no date this version can read. */
  readonly signInEndsAt?: number | null
}

interface QuotaReading {
  readonly windows: ReadonlyArray<QuotaWindow>
  readonly extraUsage: ExtraUsage | null
  /** The subscription plan the reply names (`pro`, `plus`), when it names one. */
  readonly plan?: string | undefined
  /** Set when the CLI answered but exposes no quota (an API-key sign-in, a plan without windows). */
  readonly unavailable: string | null
  /** The plan has windows, but the CLI could not read them this time (its own usage read failed or was rate-limited). */
  readonly missed?: true
}

/** A long-lived exchange: write `stdin`, keep it open, stop at the first stdout line `done` accepts. */
interface QuotaProbe {
  readonly args: ReadonlyArray<string>
  readonly stdin: ReadonlyArray<string>
  readonly done: (line: string) => boolean
  /** The CLI frames its messages with `Content-Length`: each entry of `stdin` and each parsed line is one message. */
  readonly framed?: true
  readonly parse: (lines: ReadonlyArray<string>) => Option.Option<QuotaReading>
}

/** How a window a CLI names during a turn (`five_hour`, …) is shown and counted. */
export type WindowShape = Pick<QuotaWindow, 'label' | 'kind' | 'windowMinutes'>

export interface Driver {
  readonly kind: Exclude<AccountKind, 'api'>
  readonly binary: string
  readonly environment: (profileDir: string) => ProfileEnvironment
  readonly status: { readonly args: ReadonlyArray<string>; readonly parse: (output: CliOutput) => StatusReading } | null
  /** Why status is unknown when `status` is null: the recovery path. */
  readonly statusUnknown: string
  /**
   * No status command, but a recorded outcome stands in for one: the CLI login's exit, or a refused turn (Copilot).
   * Without it a kind with no status command reports `unknown` every time.
   */
  readonly statusFromRecorded?: true
  /** Its status names the date a sign-in ends, so an account whose date was never asked is worth one status check. */
  readonly namesSignInEnd?: true
  readonly login: ReadonlyArray<string>
  readonly loginNote: string
  /**
   * What the sign-in needs beyond the profile, merged into `environment` for `login` alone: Vibe bills the subscription
   * only with its OIDC flag set, and an inherited API key would win over the browser sign-in. A turn never gets these;
   * `agent-runtimes.auth` decides that.
   */
  readonly loginEnvironment?: ProfileEnvironment
  readonly quota: QuotaProbe | null
  readonly quotaUnknown: string
  /**
   * Each group of models has a quota of its own (agy: Gemini, then Claude and GPT): every window is a `model` window, and a
   * turn refused for quota fails alone instead of spending the account, so a spent group leaves the others usable.
   */
  readonly quotaPerModel?: true
  /** Windows the CLI reports on its own turn stream, by the id it uses there. Unlisted ids count as `other`. */
  readonly turnWindows: Readonly<Record<string, WindowShape>>
}

const sessionMinutes = 5 * 60
const weekMinutes = 7 * 24 * 60
const monthMinutes = 30 * 24 * 60

const clamp = (value: number) => Math.min(100, Math.max(0, value))

/** One line of a CLI's output as JSON, when it is JSON at all. */
const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

const isoMillis = (value: string | null | undefined): number | null => {
  if (value === null || value === undefined) return null
  const millis = Date.parse(value)
  return Number.isFinite(millis) ? millis : null
}

const epochSecondsMillis = (value: number | null | undefined): number | null =>
  value === null || value === undefined || !Number.isFinite(value) || value <= 0 ? null : Math.round(value * 1000)

// ---------------------------------------------------------------------------------------------------------------------
// Claude Code

const ClaudeStatus = Schema.Struct({
  loggedIn: Schema.Boolean,
  authMethod: Schema.optionalKey(Schema.NullOr(Schema.String)),
  email: Schema.optionalKey(Schema.NullOr(Schema.String)),
  orgId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  orgName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  subscriptionType: Schema.optionalKey(Schema.NullOr(Schema.String)),
  // Any JSON: a date in a shape this version does not know reads as no date, and the sign-in itself still reads.
  loginExpiresAt: Schema.optionalKey(Schema.Json),
})
const decodeClaudeStatus = Schema.decodeUnknownOption(ClaudeStatus)

const ClaudeWindow = Schema.Struct({
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const ClaudeRateLimits = Schema.Struct({
  five_hour: Schema.optionalKey(Schema.NullOr(ClaudeWindow)),
  seven_day: Schema.optionalKey(Schema.NullOr(ClaudeWindow)),
  seven_day_opus: Schema.optionalKey(Schema.NullOr(ClaudeWindow)),
  seven_day_sonnet: Schema.optionalKey(Schema.NullOr(ClaudeWindow)),
  model_scoped: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({ ...ClaudeWindow.fields, display_name: Schema.String })))),
  extra_usage: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        is_enabled: Schema.Boolean,
        monthly_limit: Schema.optionalKey(Schema.NullOr(Schema.Number)),
        used_credits: Schema.optionalKey(Schema.NullOr(Schema.Number)),
        utilization: Schema.optionalKey(Schema.NullOr(Schema.Number)),
        currency: Schema.optionalKey(Schema.NullOr(Schema.String)),
        decimal_places: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
})
const ClaudeUsageResponse = Schema.Struct({
  type: Schema.Literal('control_response'),
  response: Schema.Struct({
    subtype: Schema.String,
    request_id: Schema.String,
    error: Schema.optionalKey(Schema.String),
    response: Schema.optionalKey(
      Schema.Struct({
        rate_limits_available: Schema.optionalKey(Schema.Boolean),
        rate_limits: Schema.optionalKey(Schema.NullOr(ClaudeRateLimits)),
      }),
    ),
  }),
})
const decodeClaudeUsage = Schema.decodeUnknownOption(ClaudeUsageResponse)

const usageRequestId = 'notrecode-usage'

const claudeWindow = (
  id: string,
  label: string,
  kind: QuotaWindow['kind'],
  minutes: number,
  window: typeof ClaudeWindow.Type | null | undefined,
): ReadonlyArray<QuotaWindow> =>
  window === null || window === undefined || window.utilization === null
    ? []
    : [{ id, label, kind, usedPercent: clamp(window.utilization), resetsAt: isoMillis(window.resets_at), windowMinutes: minutes }]

const claudeQuota = (lines: ReadonlyArray<string>): Option.Option<QuotaReading> => {
  for (const line of lines) {
    const decoded = Option.flatMap(parseJson(line), decodeClaudeUsage)
    if (Option.isNone(decoded) || decoded.value.response.request_id !== usageRequestId) continue
    const response = decoded.value.response
    if (response.subtype !== 'success')
      return Option.some({ windows: [], extraUsage: null, unavailable: `Claude Code refused the usage read: ${response.error ?? response.subtype}` })
    const limits = response.response?.rate_limits
    // t3code's `probeFailed`: Claude Code says the plan has windows but answers none when its own usage read failed.
    if (response.response?.rate_limits_available === true && (limits === null || limits === undefined))
      return Option.some({
        windows: [],
        extraUsage: null,
        missed: true,
        unavailable: 'Claude Code could not read the plan usage this time; it is read again on the next refresh.',
      })
    if (response.response?.rate_limits_available !== true || limits === null || limits === undefined)
      return Option.some({
        windows: [],
        extraUsage: null,
        unavailable: 'Claude Code reports no plan usage for this login (an API key or a plan without windows).',
      })
    const scoped = (limits.model_scoped ?? []).flatMap(entry =>
      claudeWindow(`model:${entry.display_name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, `Weekly · ${entry.display_name}`, 'model', weekMinutes, entry),
    )
    const extra = limits.extra_usage
    const scale = 10 ** (extra?.decimal_places ?? 2)
    return Option.some({
      windows: [
        ...claudeWindow('five_hour', 'Session', 'session', sessionMinutes, limits.five_hour),
        ...claudeWindow('seven_day', 'Weekly', 'weekly', weekMinutes, limits.seven_day),
        ...claudeWindow('seven_day_opus', 'Weekly · Opus', 'model', weekMinutes, limits.seven_day_opus),
        ...claudeWindow('seven_day_sonnet', 'Weekly · Sonnet', 'model', weekMinutes, limits.seven_day_sonnet),
        ...scoped,
      ],
      extraUsage:
        extra === null || extra === undefined
          ? null
          : {
              enabled: extra.is_enabled,
              usedPercent: extra.utilization === null || extra.utilization === undefined ? null : clamp(extra.utilization),
              used: extra.used_credits === null || extra.used_credits === undefined ? null : extra.used_credits / scale,
              monthlyLimit: extra.monthly_limit === null || extra.monthly_limit === undefined ? null : extra.monthly_limit / scale,
              currency: extra.currency ?? null,
            },
      unavailable: null,
    })
  }
  return Option.none()
}

const claudeDriver: Driver = {
  kind: 'claude',
  binary: 'claude',
  environment: profileDir => ({
    CLAUDE_CONFIG_DIR: profileDir,
    // An inherited key or token would win over the profile's subscription login and bill the API instead.
    ANTHROPIC_API_KEY: null,
    ANTHROPIC_AUTH_TOKEN: null,
    CLAUDE_CODE_OAUTH_TOKEN: null,
  }),
  status: {
    args: ['auth', 'status', '--json'],
    parse: output => {
      const decoded = decodeClaudeStatus(Option.getOrUndefined(parseJson(output.stdout.join('\n'))))
      if (Option.isNone(decoded))
        return {
          state: 'unknown',
          method: null,
          detail: `claude auth status answered in an unknown shape (exit ${output.exitCode ?? 'signal'}); update Claude Code.`,
        }
      if (!decoded.value.loggedIn)
        return { state: 'unauthenticated', method: null, detail: 'Claude Code is not signed in for this profile; run accounts.signIn.' }
      const method = decoded.value.authMethod ?? null
      const email = decoded.value.email ?? undefined
      const organization = decoded.value.orgName ?? decoded.value.orgId ?? undefined
      const endsAt = decoded.value.loginExpiresAt
      const identity =
        email === undefined && organization === undefined
          ? undefined
          : { ...(email === undefined ? {} : { email }), ...(organization === undefined ? {} : { organization }) }
      return {
        state: 'authenticated',
        method,
        detail: `signed in${method === null ? '' : ` with ${method}`}`,
        ...(identity === undefined ? {} : { identity }),
        plan: decoded.value.subscriptionType ?? undefined,
        signInEndsAt: typeof endsAt === 'string' ? isoMillis(endsAt) : null,
      }
    },
  },
  statusUnknown: '',
  namesSignInEnd: true,
  login: ['auth', 'login'],
  loginNote: 'Opens the Claude sign-in page; add --console to bill an Anthropic Console organization instead of the subscription.',
  quota: {
    args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    stdin: [JSON.stringify({ type: 'control_request', request_id: usageRequestId, request: { subtype: 'get_usage' } })],
    done: line => line.includes(usageRequestId) && line.includes('control_response'),
    parse: claudeQuota,
  },
  quotaUnknown: '',
  // The ids of Claude Code's `rate_limit_event` match get_usage's, so a turn's reading lands on the probe's windows.
  turnWindows: {
    five_hour: { label: 'Session', kind: 'session', windowMinutes: sessionMinutes },
    seven_day: { label: 'Weekly', kind: 'weekly', windowMinutes: weekMinutes },
    seven_day_opus: { label: 'Weekly · Opus', kind: 'model', windowMinutes: weekMinutes },
    seven_day_sonnet: { label: 'Weekly · Sonnet', kind: 'model', windowMinutes: weekMinutes },
    seven_day_overage_included: { label: 'Weekly · model', kind: 'model', windowMinutes: weekMinutes },
    overage: { label: 'Extra usage', kind: 'other', windowMinutes: null },
  },
}

/** How a window a CLI names on its turn stream maps onto the windows a quota read recorded. */
export class TurnWindows {
  /** A window the driver does not list is shown under its own id and is never a plan window. */
  static readonly shape = (driver: Driver | null, id: string): WindowShape => driver?.turnWindows[id] ?? { label: id, kind: 'other', windowMinutes: null }

  /**
   * Claude's turn event calls the model-scoped weekly window `seven_day_overage_included`; get_usage names it by model
   * (`model:<name>`). With one such window already read, the event updates it instead of adding a twin (as t3code does).
   */
  static readonly id = (id: string, known: ReadonlyArray<QuotaWindow>) => {
    if (id !== 'seven_day_overage_included') return id
    const scoped = known.filter(window => window.id.startsWith('model:'))
    return scoped.length === 1 && scoped[0] !== undefined ? scoped[0].id : id
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Codex

const CodexWindow = Schema.Struct({
  usedPercent: Schema.Number,
  resetsAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  windowDurationMins: Schema.optionalKey(Schema.NullOr(Schema.Number)),
})
const CodexSnapshot = Schema.Struct({
  limitId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  planType: Schema.optionalKey(Schema.NullOr(Schema.String)),
  primary: Schema.optionalKey(Schema.NullOr(CodexWindow)),
  secondary: Schema.optionalKey(Schema.NullOr(CodexWindow)),
})
const CodexRateLimitsReply = Schema.Struct({
  id: Schema.Literal(2),
  result: Schema.optionalKey(Schema.Struct({ rateLimits: Schema.optionalKey(Schema.NullOr(CodexSnapshot)) })),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
})
const decodeCodexReply = Schema.decodeUnknownOption(CodexRateLimitsReply)

const codexKind = (minutes: number): QuotaWindow['kind'] => (minutes >= monthMinutes ? 'monthly' : minutes >= weekMinutes ? 'weekly' : 'session')
const kindLabel = { session: 'Session', weekly: 'Weekly', monthly: 'Monthly', model: 'Model', other: 'Other' } as const

const codexQuota = (lines: ReadonlyArray<string>): Option.Option<QuotaReading> => {
  for (const line of lines) {
    const decoded = Option.flatMap(parseJson(line), decodeCodexReply)
    if (Option.isNone(decoded)) continue
    if (decoded.value.error !== undefined)
      return Option.some({ windows: [], extraUsage: null, unavailable: `Codex refused the rate-limit read: ${decoded.value.error.message}` })
    const snapshot = decoded.value.result?.rateLimits
    if (snapshot === null || snapshot === undefined)
      return Option.some({ windows: [], extraUsage: null, unavailable: 'Codex reports no plan rate limits for this login (an API key login has none).' })
    const monthlyPlan = snapshot.planType === 'free' || snapshot.planType === 'go'
    const positions = [
      ['primary', snapshot.primary, monthlyPlan ? monthMinutes : sessionMinutes],
      ['secondary', snapshot.secondary, weekMinutes],
    ] as const
    const windows = positions.flatMap(([id, window, fallback]): ReadonlyArray<QuotaWindow> => {
      if (window === null || window === undefined || !Number.isFinite(window.usedPercent)) return []
      const minutes = window.windowDurationMins ?? fallback
      const kind = codexKind(minutes)
      return [
        { id, label: kindLabel[kind], kind, usedPercent: clamp(window.usedPercent), resetsAt: epochSecondsMillis(window.resetsAt), windowMinutes: minutes },
      ]
    })
    return Option.some({ windows, extraUsage: null, unavailable: null, plan: snapshot.planType ?? undefined })
  }
  return Option.none()
}

const codexDriver: Driver = {
  kind: 'codex',
  binary: 'codex',
  environment: profileDir => ({ CODEX_HOME: profileDir }),
  status: {
    args: ['login', 'status'],
    parse: output => {
      // `codex login status` prints to stderr on some versions and stdout on others.
      const text = [...output.stdout, ...output.stderr].join('\n')
      if (/not logged in/i.test(text) || (output.exitCode !== 0 && !/logged in/i.test(text)))
        return { state: 'unauthenticated', method: null, detail: 'Codex is not signed in for this profile; run accounts.signIn.' }
      if (output.exitCode === 0 && /logged in/i.test(text)) {
        const method = /chatgpt/i.test(text) ? 'chatgpt' : /api key/i.test(text) ? 'api-key' : null
        const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u.exec(text)?.[0]
        return {
          state: 'authenticated',
          method,
          detail: `signed in${method === null ? '' : ` with ${method}`}`,
          ...(email === undefined ? {} : { identity: { email } }),
        }
      }
      return { state: 'unknown', method: null, detail: `codex login status answered in an unknown shape (exit ${output.exitCode ?? 'signal'}); update Codex.` }
    },
  },
  statusUnknown: '',
  login: ['login'],
  loginNote: 'Opens the ChatGPT sign-in page; on a headless machine add --device-auth for a device code.',
  quota: {
    args: ['app-server'],
    stdin: [
      JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'notrecode', title: 'NOTREcode', version: '0.1.0' } } }),
      JSON.stringify({ method: 'initialized' }),
      JSON.stringify({ id: 2, method: 'account/rateLimits/read' }),
    ],
    done: line => Option.isSome(Option.flatMap(parseJson(line), decodeCodexReply)),
    parse: codexQuota,
  },
  quotaUnknown: '',
  // `codex exec --json` reports no rate limits on its stream; only the app-server probe reads them.
  turnWindows: {},
}

// ---------------------------------------------------------------------------------------------------------------------
// OpenCode: sign-in through `auth list --format json`, Go plan windows through the usage-limits endpoint.

const OpencodeIntegration = Schema.Struct({ id: Schema.String, name: Schema.String, connections: Schema.Array(Schema.Json) })
const decodeOpencodeIntegrations = Schema.decodeUnknownOption(Schema.Array(OpencodeIntegration))

const OpencodeUsageWindow = Schema.Struct({
  percent: Schema.Number,
  limited: Schema.optionalKey(Schema.Boolean),
  /** Already epoch milliseconds on this endpoint (unlike Claude's ISO strings). */
  resetsAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
})
const OpencodeUsageLimits = Schema.Struct({
  /** A string before 2.6, `{ directory }` from 2.6 on; nothing here reads it. */
  location: Schema.optionalKey(Schema.Unknown),
  data: Schema.NullOr(
    Schema.Struct({
      workspace: Schema.optionalKey(Schema.Unknown),
      go: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            rolling: Schema.optionalKey(OpencodeUsageWindow),
            weekly: Schema.optionalKey(OpencodeUsageWindow),
            monthly: Schema.optionalKey(OpencodeUsageWindow),
          }),
        ),
      ),
      budgets: Schema.optionalKey(Schema.Unknown),
    }),
  ),
})
const decodeOpencodeUsage = Schema.decodeUnknownOption(OpencodeUsageLimits)

/** The first OpenCode release with `GET /api/experimental/usage/limits` (2.2.0, 2026-10-27); 2.0.20 answers HTTP 404. */
const opencodeUsageMinimum = '2.2.0'

const opencodeWindow = (
  id: string,
  label: string,
  kind: QuotaWindow['kind'],
  minutes: number,
  window: typeof OpencodeUsageWindow.Type | null | undefined,
): ReadonlyArray<QuotaWindow> =>
  window === null || window === undefined
    ? []
    : [{ id, label, kind, usedPercent: clamp(window.percent), resetsAt: window.resetsAt ?? null, windowMinutes: minutes }]

const opencodeQuota = (lines: ReadonlyArray<string>): Option.Option<QuotaReading> => {
  // `opencode api` pretty-prints its reply, so decode the whole stdout rather than one line.
  const json = parseJson(lines.join('\n'))
  const decoded = decodeOpencodeUsage(Option.getOrUndefined(json))
  if (Option.isNone(decoded))
    return Option.some({
      windows: [],
      extraUsage: null,
      unavailable: Option.isSome(json)
        ? 'OpenCode answered its usage limits in a shape notrecode does not read; the Go windows stay unknown until notrecode reads it.'
        : `opencode before ${opencodeUsageMinimum} cannot read Go usage limits (the endpoint answers HTTP 404); update opencode, then read the quota again.`,
    })
  const data = decoded.value.data
  if (data === null)
    return Option.some({
      windows: [],
      extraUsage: null,
      unavailable: 'This OpenCode profile is signed in without the OpenCode Console (Go) integration; sign in with it through accounts.signIn.',
    })
  const go = data.go
  if (go === null || go === undefined)
    return Option.some({
      windows: [],
      extraUsage: null,
      unavailable: 'OpenCode reports no Go plan windows for this profile; sign in with the OpenCode Console (Go) integration through accounts.signIn.',
    })
  return Option.some({
    windows: [
      ...opencodeWindow('rolling', 'Session', 'session', sessionMinutes, go.rolling),
      ...opencodeWindow('weekly', 'Weekly', 'weekly', weekMinutes, go.weekly),
      ...opencodeWindow('monthly', 'Monthly', 'monthly', monthMinutes, go.monthly),
    ],
    extraUsage: null,
    unavailable: null,
  })
}

const opencodeDriver: Driver = {
  kind: 'opencode',
  binary: 'opencode',
  environment: profileDir => ({
    XDG_CONFIG_HOME: `${profileDir}/config`,
    XDG_DATA_HOME: `${profileDir}/data`,
    XDG_STATE_HOME: `${profileDir}/state`,
    XDG_CACHE_HOME: `${profileDir}/cache`,
  }),
  status: {
    // OpenCode 2 talks to one shared background service by default, which would answer for its own profile, not this
    // one; `--standalone` runs a private server inside this profile's XDG directories.
    args: ['auth', 'list', '--standalone', '--format', 'json'],
    parse: output => {
      const decoded = decodeOpencodeIntegrations(Option.getOrUndefined(parseJson(output.stdout.join('\n'))))
      if (Option.isSome(decoded)) {
        const integrations = decoded.value
        const goIntegration = integrations.find(each => each.id === 'opencode')
        const first = integrations[0]
        if (first === undefined)
          return { state: 'unauthenticated', method: null, detail: 'OpenCode has no signed-in integration in this profile; run accounts.signIn.' }
        if (goIntegration !== undefined)
          return { state: 'authenticated', method: 'opencode-console', detail: `signed in with ${goIntegration.name} (OpenCode Console)` }
        return { state: 'authenticated', method: first.id, detail: `signed in with ${first.name}` }
      }
      // An OpenCode before `--format json` prints its own text: keep answering it, without inventing a method.
      const text = [...output.stdout, ...output.stderr].join('\n')
      if (/no authenticated integrations|no credentials/i.test(text))
        return { state: 'unauthenticated', method: null, detail: 'OpenCode has no signed-in integration in this profile; run accounts.signIn.' }
      if (output.exitCode === 0) return { state: 'authenticated', method: 'opencode', detail: 'OpenCode lists a signed-in integration' }
      return {
        state: 'unknown',
        method: null,
        detail: `opencode auth list failed (exit ${output.exitCode ?? 'signal'}); run it by hand in the profile to see why.`,
      }
    },
  },
  statusUnknown: '',
  login: ['auth', 'login', '--standalone'],
  loginNote: 'Pick OpenCode Go (or another integration) in the wizard.',
  quota: {
    args: ['api', 'GET', '/api/experimental/usage/limits', '--standalone'],
    stdin: [],
    // The command prints one reply and exits: wait for the exit instead of matching a line.
    done: () => false,
    parse: opencodeQuota,
  },
  quotaUnknown: `OpenCode Go usage windows need an OpenCode ${opencodeUsageMinimum} or newer; update opencode.`,
  turnWindows: {},
}

const CopilotSnapshot = Schema.Struct({
  isUnlimitedEntitlement: Schema.Boolean,
  entitlementRequests: Schema.Number,
  usedRequests: Schema.Number,
  remainingPercentage: Schema.Number,
  overage: Schema.Number,
  overageAllowedWithExhaustedQuota: Schema.Boolean,
  resetDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const copilotQuotaRequest = 1
const CopilotQuotaReply = Schema.Struct({
  id: Schema.Literal(copilotQuotaRequest),
  result: Schema.optionalKey(Schema.Struct({ quotaSnapshots: Schema.Record(Schema.String, Schema.Json) })),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
})
const decodeCopilotReply = Schema.decodeUnknownOption(CopilotQuotaReply)
const decodeCopilotSnapshot = Schema.decodeUnknownOption(CopilotSnapshot)

/** Where a person reads the same number when the CLI gives none. */
const copilotUsagePage = 'https://github.com/settings/billing'

/**
 * `account.getQuota` of the Copilot CLI's own server mode (`schemas/api.schema.json`, CLI 1.0.129): the monthly
 * allowance of the signed-in user, counted by GitHub: AI credits on today's plans, premium requests on an annual plan from
 * before June 2026. The answer does not name its unit, so neither do the words. Chat and completions are not what a turn spends, so they are left out.
 */
const copilotQuota = (messages: ReadonlyArray<string>): Option.Option<QuotaReading> => {
  for (const message of messages) {
    const decoded = Option.flatMap(parseJson(message), decodeCopilotReply)
    if (Option.isNone(decoded)) continue
    if (decoded.value.error !== undefined)
      return Option.some({
        windows: [],
        extraUsage: null,
        missed: true,
        unavailable: `The Copilot CLI could not read the monthly allowance: ${decoded.value.error.message}. See ${copilotUsagePage}`,
      })
    const snapshot = decodeCopilotSnapshot(decoded.value.result?.quotaSnapshots.premium_interactions)
    if (Option.isNone(snapshot))
      return Option.some({
        windows: [],
        extraUsage: null,
        unavailable: `The Copilot CLI reports no monthly allowance for this login. See ${copilotUsagePage}`,
      })
    const { isUnlimitedEntitlement: unlimited, entitlementRequests: limit, usedRequests: used } = snapshot.value
    const counted = !unlimited && limit > 0
    return Option.some({
      windows: [
        {
          id: 'premium_interactions',
          label: unlimited ? 'Monthly allowance (unlimited)' : 'Monthly allowance',
          kind: 'monthly',
          usedPercent: unlimited ? 0 : clamp(counted ? (used / limit) * 100 : 100 - snapshot.value.remainingPercentage),
          resetsAt: isoMillis(snapshot.value.resetDate),
          windowMinutes: monthMinutes,
          ...(counted ? { used, limit } : {}),
        },
      ],
      // Usage past the plan is billed: the plan guard stops the account before them unless the owner allowed it.
      extraUsage: {
        enabled: snapshot.value.overageAllowedWithExhaustedQuota,
        usedPercent: null,
        used: snapshot.value.overage,
        monthlyLimit: null,
        currency: null,
      },
      unavailable: null,
    })
  }
  return Option.none()
}

const copilotDriver: Driver = {
  kind: 'copilot',
  binary: 'copilot',
  environment: profileDir => ({
    COPILOT_HOME: profileDir,
    // These take precedence over the profile's stored login.
    COPILOT_GITHUB_TOKEN: null,
    GH_TOKEN: null,
    GITHUB_TOKEN: null,
  }),
  status: null,
  statusFromRecorded: true,
  // A local profile answers from the CLI's own sign-in record (`copilot-account-status.ts`); this covers a remote one.
  statusUnknown:
    'The GitHub Copilot CLI has no non-interactive status command to ask on another host; run accounts.signIn there once, then routing treats the account as usable.',
  login: ['login'],
  loginNote: 'Uses the browser flow on a desktop and a device code on a headless machine (force one with --device-code).',
  quota: {
    args: ['--headless', '--stdio', '--no-auto-update'],
    framed: true,
    // `connect` is the handshake the CLI's own SDK opens with; its answer is not waited for.
    stdin: [
      JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'connect', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: copilotQuotaRequest, method: 'account.getQuota', params: {} }),
    ],
    done: message => Option.isSome(Option.flatMap(parseJson(message), decodeCopilotReply)),
    parse: copilotQuota,
  },
  quotaUnknown: '',
  turnWindows: {},
}

const vibeDriver: Driver = {
  kind: 'vibe',
  binary: 'vibe',
  environment: profileDir => ({
    VIBE_HOME: profileDir,
  }),
  status: null,
  statusUnknown: 'Mistral Vibe has no non-interactive status command; run accounts.signIn (vibe --setup) once, then /whoami in vibe shows the account.',
  login: ['--setup'],
  loginNote: 'Requires Vibe 3.1.5 or newer. Choose browser sign-in to use Vibe & Studio; register API keys separately as API-key accounts.',
  // The same variables a subscription turn sets (`agent-runtimes`' `vibeSubscriptionEnvironment`): `vibe --setup`
  // otherwise resolves an ambient MISTRAL_API_KEY from the environment, `.env` or the keyring and signs in to API credit.
  loginEnvironment: { VIBE_CLI_OIDC_ENABLED: '1', MISTRAL_API_KEY: null, VIBE_AUTH_MECHANISM: null },
  quota: null,
  quotaUnknown:
    'notrecode cannot read Vibe & Studio or API credit from this CLI login. Check the interactive footer for Vibe usage or console.mistral.ai for both buckets.',
  turnWindows: {},
}

// ---------------------------------------------------------------------------------------------------------------------
// Antigravity CLI

const AntigravityBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  window: Schema.String,
  disabled: Schema.optionalKey(Schema.Boolean),
  remaining_fraction: Schema.Number,
  reset_time: Schema.optionalKey(Schema.String),
})
const AntigravityUsage = Schema.Struct({
  status: Schema.String,
  error: Schema.optionalKey(Schema.String),
  command: Schema.optionalKey(
    Schema.Struct({
      data: Schema.Struct({
        groups: Schema.Array(Schema.Struct({ name: Schema.String, buckets: Schema.Array(AntigravityBucket) })),
      }),
    }),
  ),
})
const decodeAntigravityUsage = Schema.decodeUnknownOption(AntigravityUsage)

const antigravitySignIn = /please sign in/iu
const antigravitySignedIn = /signed in as (?<email>\S+?)\.?(?: \((?<method>[^)]+)\))?\.?$/imu

interface AntigravityWindow {
  readonly span: string
  readonly minutes: number
}

const antigravityWindow = (window: string): AntigravityWindow | undefined => {
  switch (window) {
    case 'weekly':
      return { span: 'Weekly', minutes: weekMinutes }
    case '5h':
      return { span: 'Session', minutes: sessionMinutes }
    default:
      return undefined
  }
}

/**
 * `agy usage --json` groups its windows by the models that share them (Gemini, then Claude and GPT through Antigravity).
 * A spent group leaves the others usable, so every window is a `model` window named after its group (`quotaPerModel`).
 * A `disabled` bucket does not apply right now (the 5-hour window once the weekly one is spent), so it is left out.
 */
const antigravityQuota = (lines: ReadonlyArray<string>): Option.Option<QuotaReading> => {
  const text = lines.join('\n')
  if (antigravitySignIn.test(text))
    return Option.some({ windows: [], extraUsage: null, unavailable: 'Antigravity CLI is not signed in for this profile; run accounts.signIn.' })
  const decoded = decodeAntigravityUsage(Option.getOrUndefined(parseJson(text)))
  if (Option.isNone(decoded)) return Option.none()
  const groups = decoded.value.command?.data.groups
  if (decoded.value.status !== 'SUCCESS' || groups === undefined)
    return Option.some({
      windows: [],
      extraUsage: null,
      missed: true,
      unavailable: `agy usage could not read the quota this time${decoded.value.error === undefined ? '' : `: ${decoded.value.error}`}.`,
    })
  const windows = groups.flatMap(group => {
    return group.buckets.flatMap((bucket): ReadonlyArray<QuotaWindow> => {
      if (bucket.disabled === true) return []
      const known = antigravityWindow(bucket.window)
      const span = known?.span ?? bucket.name
      return [
        {
          id: bucket.id,
          label: `${span} · ${group.name}`,
          kind: 'model',
          usedPercent: clamp(Math.round((1 - bucket.remaining_fraction) * 100)),
          resetsAt: isoMillis(bucket.reset_time),
          windowMinutes: known?.minutes ?? null,
        },
      ]
    })
  })
  return Option.some({ windows, extraUsage: null, unavailable: null })
}

const antigravityDriver: Driver = {
  kind: 'antigravity',
  binary: 'agy',
  // agy 1.5.32 keeps its Google sign-in in the OS keychain and no variable moves it: a moved HOME isolates the login only by
  // hiding the keychain from agy and from everything its turns run. So agy runs with the person's own home, as every CLI
  // does, and the account is this machine's agy login (`accounts.add` takes the machine profile).
  environment: () => ({}),
  status: {
    args: ['login', '--status'],
    parse: output => {
      const text = [...output.stdout, ...output.stderr].join('\n')
      const signedIn = antigravitySignedIn.exec(text)
      if (output.exitCode === 0 && signedIn !== null) {
        const email = signedIn.groups?.['email']
        const method = signedIn.groups?.['method'] ?? null
        return {
          state: 'authenticated',
          method,
          detail: `signed in${method === null ? '' : ` with ${method}`}`,
          ...(email === undefined ? {} : { identity: { email } }),
        }
      }
      if (output.exitCode === 1 && /not signed in/iu.test(text))
        return { state: 'unauthenticated', method: null, detail: 'Antigravity CLI is not signed in for this profile; run accounts.signIn.' }
      return {
        state: 'unknown',
        method: null,
        detail: `agy login --status answered in an unknown shape (exit ${output.exitCode ?? 'signal'}); update the Antigravity CLI.`,
      }
    },
  },
  statusUnknown: '',
  login: ['login'],
  loginNote: 'Signs in with the Google account that holds the Antigravity plan, in the browser.',
  quota: {
    args: ['usage', '--json'],
    stdin: [],
    done: () => false,
    parse: antigravityQuota,
  },
  quotaPerModel: true,
  quotaUnknown: 'agy usage --json reports the weekly and 5-hour windows from Antigravity CLI 1.5.32; update agy.',
  turnWindows: {},
}

export const drivers = {
  claude: claudeDriver,
  codex: codexDriver,
  opencode: opencodeDriver,
  copilot: copilotDriver,
  vibe: vibeDriver,
  antigravity: antigravityDriver,
} satisfies Record<Exclude<AccountKind, 'api'>, Driver>

/** The variables that select `kind`'s profile at `profileDir`. Paths only; null removes an inherited credential variable. */
export const profileEnvironment = (kind: Exclude<AccountKind, 'api'>, profileDir: string): ProfileEnvironment => drivers[kind].environment(profileDir)

/**
 * The first line the CLI itself printed on stderr, flattened and bounded: its own reason for exiting without an answer.
 * Stdout stays out of it (a usage reply there can carry account details); a startup failure is always on stderr.
 */
const cliReasonOf = (output: CliOutput): string | null => {
  const line = output.stderr.map(each => each.trim().replaceAll(/\s+/gu, ' ')).find(each => each !== '')
  if (line === undefined) return null
  return line.length > 300 ? `${line.slice(0, 300)}…` : line
}

/**
 * Why a quota probe answered nothing: the CLI exited before its first usage reply. A Codex state store it cannot open
 * gets the same hint a turn gets (`codexStateStoreHint`): turns run on the app-server too, so both stop.
 */
export const quotaProbeFailure = (options: { readonly binary: string; readonly profileDir: string | null; readonly output: CliOutput }) => {
  const reason = cliReasonOf(options.output)
  const exit = options.output.exitCode === null ? 'signal' : options.output.exitCode
  const message = `${options.binary} gave no usage reply (exit ${exit})${reason === null ? '' : `: ${reason}`}`
  const stateStore = reason === null ? null : codexStateStoreHint({ binary: options.binary, home: options.profileDir ?? 'its profile', reason })
  if (stateStore !== null) return { message, hint: stateStore }
  if (reason !== null && /not (logged|signed) in|unauthori[sz]ed|api key/i.test(reason))
    return {
      message,
      hint: `Sign the account in: \`notre accounts sign-in <id>\` runs its CLI in this profile, then read the usage again (accounts.quota).`,
    }
  return {
    message,
    hint: `Check the account is signed in (accounts.status) and that ${options.binary} is recent enough to answer usage reads; the message above is the CLI's own reason.`,
  }
}

const shellQuote = (value: string) => (/^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`)

interface ShellCommandInput {
  readonly environment: ProfileEnvironment
  readonly command: ReadonlyArray<string>
}

/** `env -u ANTHROPIC_API_KEY CLAUDE_CONFIG_DIR='…' claude auth login`: one copyable line, no credentials. */
const shellLine = (input: ShellCommandInput) => {
  const entries = Object.entries(input.environment)
  const unset = entries.flatMap(([name, value]) => (value === null ? ['-u', name] : []))
  const set = entries.flatMap(([name, value]) => (value === null ? [] : [`${name}=${shellQuote(value)}`]))
  const prefix = unset.length > 0 ? ['env', ...unset, ...set] : set
  return [...prefix, ...input.command.map(shellQuote)].join(' ')
}

/**
 * The same command as a POSIX `sh` script for `fleet.run`: `unset` and `exec` are builtins, so the worker's shell starts
 * only the CLI itself. Resolving `env` through `PATH` costs one more program start, which on a loaded host (a Nix-store
 * `env` on macOS) took longer than the whole status deadline. The subshell keeps the `unset` out of a shell that outlives it.
 */
const shellScript = (input: ShellCommandInput) => {
  const entries = Object.entries(input.environment)
  const unset = entries.flatMap(([name, value]) => (value === null ? [name] : []))
  const set = entries.flatMap(([name, value]) => (value === null ? [] : [`${name}=${shellQuote(value)}`]))
  const run = [...set, 'exec', ...input.command.map(shellQuote)].join(' ')
  return unset.length > 0 ? `(unset ${unset.join(' ')}; ${run})` : `(${run})`
}

/** A CLI command with its profile environment, rendered for a person to copy or for a worker's `sh` to run. */
export class ShellCommands {
  static readonly line = shellLine
  static readonly script = shellScript
}
