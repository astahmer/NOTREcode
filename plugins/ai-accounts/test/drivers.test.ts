import { assert, describe, it } from '@effect/vitest'
import { Option, type Schema } from 'effect'
import type { Account, Candidate } from '../src/contracts.ts'
import { drivers, profileEnvironment, ShellCommands } from '../src/drivers.ts'
import { rankBy } from '../src/strategies.ts'

const output = (stdout: ReadonlyArray<string>, exitCode = 0, stderr: ReadonlyArray<string> = []) => ({ exitCode, stdout, stderr })

describe('profile environment', () => {
  it('selects each CLI profile by its own variable and removes inherited credentials that would win over it', () => {
    assert.deepStrictEqual(profileEnvironment('claude', '/p/a'), {
      CLAUDE_CONFIG_DIR: '/p/a',
      ANTHROPIC_API_KEY: null,
      ANTHROPIC_AUTH_TOKEN: null,
      CLAUDE_CODE_OAUTH_TOKEN: null,
    })
    assert.deepStrictEqual(profileEnvironment('codex', '/p/b'), { CODEX_HOME: '/p/b' })
    assert.deepStrictEqual(profileEnvironment('opencode', '/p/c'), {
      XDG_CONFIG_HOME: '/p/c/config',
      XDG_DATA_HOME: '/p/c/data',
      XDG_STATE_HOME: '/p/c/state',
      XDG_CACHE_HOME: '/p/c/cache',
    })
    assert.deepStrictEqual(profileEnvironment('copilot', '/p/d'), { COPILOT_HOME: '/p/d', COPILOT_GITHUB_TOKEN: null, GH_TOKEN: null, GITHUB_TOKEN: null })
    assert.deepStrictEqual(profileEnvironment('vibe', '/p/e'), { VIBE_HOME: '/p/e' })
    assert.deepStrictEqual(profileEnvironment('antigravity', '/p/f'), {})
  })

  it('logs a Vibe account in to its subscription: OIDC on, an inherited API key out, and the profile it names', () => {
    // The sign-in is the one place notrecode can decide the bucket: `vibe --setup` reads an ambient MISTRAL_API_KEY
    // unless it is removed, and Vibe 3.1.5+ resolves its stored OIDC session ahead of the environment only with the flag.
    assert.deepStrictEqual(drivers.vibe.loginEnvironment, { VIBE_CLI_OIDC_ENABLED: '1', VIBE_AUTH_MECHANISM: null, MISTRAL_API_KEY: null })
    // A turn keeps selecting the profile alone: `agent-runtimes.auth` decides whether that turn forces OIDC.
    assert.deepStrictEqual(profileEnvironment('vibe', '/p/e'), { VIBE_HOME: '/p/e' })
    assert.isUndefined(drivers.claude.loginEnvironment, 'only Vibe needs a sign-in flag of its own')
  })

  it('renders one copyable shell line that unsets credentials and quotes paths', () => {
    assert.strictEqual(
      ShellCommands.line({ environment: profileEnvironment('claude', "/home/me/it's here"), command: ['claude', 'auth', 'login'] }),
      `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR='/home/me/it'\\''s here' claude auth login`,
    )
    assert.strictEqual(ShellCommands.line({ environment: profileEnvironment('codex', '/p/b'), command: ['codex', 'login'] }), 'CODEX_HOME=/p/b codex login')
  })

  it('renders the fleet.run script with shell builtins only, so the worker starts just the CLI', () => {
    assert.strictEqual(
      ShellCommands.script({ environment: profileEnvironment('claude', "/home/me/it's here"), command: ['claude', 'auth', 'status'] }),
      `(unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN; CLAUDE_CONFIG_DIR='/home/me/it'\\''s here' exec claude auth status)`,
    )
    assert.strictEqual(
      ShellCommands.script({ environment: profileEnvironment('codex', '/p/b'), command: ['codex', 'login', 'status'] }),
      '(CODEX_HOME=/p/b exec codex login status)',
    )
  })
})

describe('auth status parsing', () => {
  const claude = drivers.claude.status
  const codex = drivers.codex.status
  const opencode = drivers.opencode.status

  it('claude auth status --json', () => {
    assert(claude !== null)
    // The shape claude 2.1.314 prints for a profile without a login.
    const signedOut = claude.parse(output([JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty', configDirectory: '/p/a' })]))
    assert.strictEqual(signedOut.state, 'unauthenticated')
    assert.deepInclude(claude.parse(output([JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })])), { state: 'authenticated', method: 'claude.ai' })
    // The plan the account card shows as its badge (owner round 18, r18-img10: Team, Max).
    assert.deepInclude(claude.parse(output([JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })])), { plan: 'max' })
    assert.strictEqual(claude.parse(output(['Error: something else'], 1)).state, 'unknown')
  })

  it('claude auth status names when the sign-in ends; a missing or unreadable date is unknown and the sign-in still reads', () => {
    assert(claude !== null)
    const read = (fields: { readonly loginExpiresAt?: string | number | null }) =>
      claude.parse(output([JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', storedLoginOrganizationUuid: 'org-1', ...fields })]))
    const dated = read({ loginExpiresAt: '2026-12-27T01:25:14.000Z' })
    assert.strictEqual(dated.signInEndsAt, Date.UTC(2026, 11, 27, 1, 25, 14))
    assert.notInclude(JSON.stringify(dated), 'org-1')
    for (const fields of [{}, { loginExpiresAt: null }, { loginExpiresAt: 'soon' }, { loginExpiresAt: 7 }])
      assert.deepInclude(read(fields), { state: 'authenticated', signInEndsAt: null }, JSON.stringify(fields))
  })

  it('codex login status prints on stderr and exits 1 when signed out', () => {
    assert(codex !== null)
    assert.deepInclude(codex.parse(output([], 0, ['Logged in using ChatGPT'])), { state: 'authenticated', method: 'chatgpt' })
    assert.deepInclude(codex.parse(output(['Logged in using an API key - sk-…'])), { state: 'authenticated', method: 'api-key' })
    assert.strictEqual(codex.parse(output([], 1, ['Not logged in'])).state, 'unauthenticated')
  })

  it('opencode auth list --format json: [] is signed out, a named integration is the method', () => {
    assert(opencode !== null)
    assert.strictEqual(opencode.parse(output(['[]'])).state, 'unauthenticated')
    assert.match(opencode.parse(output(['[]'])).detail, /accounts\.signIn/)
    assert.deepInclude(opencode.parse(output([JSON.stringify([{ id: 'opencode', name: 'OpenCode Go', connections: [] }])])), {
      state: 'authenticated',
      method: 'opencode-console',
    })
    assert.deepInclude(opencode.parse(output([JSON.stringify([{ id: 'github-copilot', name: 'GitHub Copilot', connections: [] }])])), {
      state: 'authenticated',
      method: 'github-copilot',
    })
    // An OpenCode before --format json prints text; the fallback still answers without inventing a method.
    assert.strictEqual(opencode.parse(output(['No authenticated integrations'])).state, 'unauthenticated')
    assert.strictEqual(opencode.parse(output(['● OpenCode Go api'])).state, 'authenticated')
    assert.strictEqual(opencode.parse(output([], 3)).state, 'unknown')
  })

  it('agy login --status names the signed-in Google account, and exits 1 when signed out', () => {
    const antigravity = drivers.antigravity.status
    assert(antigravity !== null)
    assert.deepStrictEqual(antigravity.args, ['login', '--status'])
    // The lines Antigravity CLI 1.5.32 prints in each state.
    const signedIn = antigravity.parse(output(['Signed in as someone@example.com (Google OAuth).']))
    assert.strictEqual(signedIn.state, 'authenticated')
    assert.strictEqual(signedIn.method, 'Google OAuth')
    assert.deepStrictEqual(signedIn.identity, { email: 'someone@example.com' })
    assert.strictEqual(antigravity.parse(output([], 1, ["Error: not signed in; run 'agy login' to sign in"])).state, 'unauthenticated')
    assert.strictEqual(antigravity.parse(output([], 2, ['panic'])).state, 'unknown')
  })

  it('copilot and vibe have no status command: the driver says so with a recovery path', () => {
    assert.isNull(drivers.copilot.status)
    assert.match(drivers.copilot.statusUnknown, /accounts\.signIn/)
    assert.isNull(drivers.vibe.status)
    assert.match(drivers.vibe.statusUnknown, /accounts\.signIn/)
    assert.match(drivers.vibe.statusUnknown, /\/whoami/)
  })
})

describe('quota parsing', () => {
  it("Claude Code's get_usage reply: plan windows, model-scoped windows and extra usage", () => {
    const probe = drivers.claude.quota
    assert(probe !== null)
    const reply = JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'notrecode-usage',
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 42, resets_at: '2026-11-24T12:00:00.000Z', limit_dollars: null },
            seven_day: { utilization: 100, resets_at: '2026-11-27T00:00:00.000Z' },
            seven_day_opus: null,
            seven_day_sonnet: { utilization: 10, resets_at: null },
            extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1234, utilization: 24.68, currency: 'USD', decimal_places: 2 },
            model_scoped: [{ display_name: 'Fable', utilization: 7, resets_at: '2026-11-27T00:00:00.000Z' }],
          },
        },
      },
    })
    assert.isTrue(probe.done(reply))
    assert.isFalse(probe.done(JSON.stringify({ type: 'system', subtype: 'init' })))
    const reading = Option.getOrThrow(probe.parse(['{"type":"system"}', reply]))
    assert.deepStrictEqual(
      reading.windows.map(window => [window.id, window.kind, window.usedPercent, window.resetsAt]),
      [
        ['five_hour', 'session', 42, Date.parse('2026-11-24T12:00:00.000Z')],
        ['seven_day', 'weekly', 100, Date.parse('2026-11-27T00:00:00.000Z')],
        ['seven_day_sonnet', 'model', 10, null],
        ['model:fable', 'model', 7, Date.parse('2026-11-27T00:00:00.000Z')],
      ],
    )
    assert.deepStrictEqual(reading.extraUsage, { enabled: true, usedPercent: 24.68, used: 12.34, monthlyLimit: 50, currency: 'USD' })
    assert.isNull(reading.unavailable)
  })

  it('a refused or plan-less Claude reply is unknown with the reason, not zero', () => {
    const probe = drivers.claude.quota
    assert(probe !== null)
    const refused = Option.getOrThrow(
      probe.parse([JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: 'notrecode-usage', error: 'Not logged in' } })]),
    )
    assert.match(refused.unavailable ?? '', /Not logged in/)
    const planLess = Option.getOrThrow(
      probe.parse([
        JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id: 'notrecode-usage', response: { rate_limits_available: false } },
        }),
      ]),
    )
    assert.match(planLess.unavailable ?? '', /no plan usage/)
    assert.isUndefined(planLess.missed)
    const unread = Option.getOrThrow(
      probe.parse([
        JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id: 'notrecode-usage', response: { rate_limits_available: true, rate_limits: null } },
        }),
      ]),
    )
    assert.isTrue(unread.missed)
    assert.notMatch(unread.unavailable ?? '', /no plan usage/)
    assert.isTrue(Option.isNone(probe.parse(['not json'])))
  })

  it("Codex app-server's account/rateLimits/read reply: primary and secondary by duration", () => {
    const probe = drivers.codex.quota
    assert(probe !== null)
    const reply = JSON.stringify({
      id: 2,
      result: {
        rateLimits: {
          limitId: 'codex',
          planType: 'pro',
          primary: { usedPercent: 12.5, resetsAt: 1_764_000_000, windowDurationMins: 300 },
          secondary: { usedPercent: 60, resetsAt: null, windowDurationMins: 10080 },
        },
      },
    })
    assert.isFalse(probe.done(JSON.stringify({ id: 1, result: { userAgent: 'codex' } })))
    assert.isTrue(probe.done(reply))
    const reading = Option.getOrThrow(probe.parse([reply]))
    assert.deepStrictEqual(reading.windows, [
      { id: 'primary', label: 'Session', kind: 'session', usedPercent: 12.5, resetsAt: 1_764_000_000_000, windowMinutes: 300 },
      { id: 'secondary', label: 'Weekly', kind: 'weekly', usedPercent: 60, resetsAt: null, windowMinutes: 10080 },
    ])
    assert.strictEqual(reading.plan, 'pro', 'the plan the account card shows as its badge')
    const go = Option.getOrThrow(probe.parse([JSON.stringify({ id: 2, result: { rateLimits: { planType: 'go', primary: { usedPercent: 3 } } } })]))
    assert.strictEqual(go.windows[0]?.kind, 'monthly')
    const refused = Option.getOrThrow(probe.parse([JSON.stringify({ id: 2, error: { message: 'not signed in' } })]))
    assert.match(refused.unavailable ?? '', /not signed in/)
  })

  it("OpenCode Go's usage limits: rolling, weekly and monthly windows, or an honest hint", () => {
    const probe = drivers.opencode.quota
    assert(probe !== null)
    const reply = JSON.stringify({
      location: 'workspace',
      data: {
        workspace: { id: 'w' },
        go: {
          rolling: { percent: 40, limited: false, resetsAt: 1_764_000_000_000 },
          weekly: { percent: 12, limited: false, resetsAt: null },
          monthly: { percent: 3, limited: true, resetsAt: null },
        },
      },
    })
    // `opencode api GET` prints one reply and exits: the probe waits for the exit instead of matching a line.
    assert.isFalse(probe.done(reply))
    const reading = Option.getOrThrow(probe.parse([reply]))
    assert.deepStrictEqual(reading.windows, [
      { id: 'rolling', label: 'Session', kind: 'session', usedPercent: 40, resetsAt: 1_764_000_000_000, windowMinutes: 300 },
      { id: 'weekly', label: 'Weekly', kind: 'weekly', usedPercent: 12, resetsAt: null, windowMinutes: 10_080 },
      { id: 'monthly', label: 'Monthly', kind: 'monthly', usedPercent: 3, resetsAt: null, windowMinutes: 43_200 },
    ])
    assert.isNull(reading.unavailable)

    // `data: null`: the profile signed in, but no OpenCode Console (Go) integration.
    const signedOut = Option.getOrThrow(probe.parse([JSON.stringify({ location: 'signed-out', data: null })]))
    assert.match(signedOut.unavailable ?? '', /OpenCode Console/)
    assert.match(signedOut.unavailable ?? '', /accounts\.signIn/)
    assert.deepStrictEqual(signedOut.windows, [])

    // OpenCode 2.6 answers `location` as an object: still the same windows.
    const current = Option.getOrThrow(
      probe.parse([
        JSON.stringify({
          location: { directory: '/repo' },
          data: { workspace: { id: 'w' }, go: { weekly: { percent: 28, limited: false, resetsAt: 1_797_811_200_000 } }, budgets: [] },
        }),
      ]),
    )
    assert.deepStrictEqual(current.windows, [
      { id: 'weekly', label: 'Weekly', kind: 'weekly', usedPercent: 28, resetsAt: 1_797_811_200_000, windowMinutes: 10_080 },
    ])
    assert.isNull(current.unavailable)

    // A JSON reply in a shape this driver does not read is not an old OpenCode: no update advice.
    const unread = Option.getOrThrow(probe.parse([JSON.stringify({ data: { go: { weekly: { percent: 'high' } } } })]))
    assert.notMatch(unread.unavailable ?? '', /update opencode/)
    assert.match(unread.unavailable ?? '', /shape notrecode does not read/)

    // An OpenCode before the endpoint answers 404: name the minimum version to update to.
    const old = Option.getOrThrow(probe.parse(['opencode: HTTP 404 /api/experimental/usage/limits']))
    assert.match(old.unavailable ?? '', /2\.2\.0/)
    assert.match(old.unavailable ?? '', /update opencode/)
  })

  it('agy usage --json: each group of models is a model window of its own, a disabled bucket is left out', () => {
    const probe = drivers.antigravity.quota
    assert(probe !== null)
    assert.deepStrictEqual(probe.args, ['usage', '--json'])
    // The reply Antigravity CLI 1.5.32 printed with the Gemini week spent.
    const reply = JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      response: 'Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-20T21:59:26Z\n',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-20T21:59:26Z' },
                { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', disabled: true, remaining_fraction: 0.99 },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.85, reset_time: '2026-12-22T00:39:46Z' },
                { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.97, reset_time: '2026-12-20T00:38:28Z' },
              ],
            },
          ],
        },
      },
    })
    assert.isFalse(probe.done(reply))
    const reading = Option.getOrThrow(probe.parse([reply]))
    assert.deepStrictEqual(reading.windows, [
      {
        id: 'gemini-weekly',
        label: 'Weekly · Gemini Models',
        kind: 'model',
        usedPercent: 100,
        resetsAt: Date.parse('2026-12-20T21:59:26Z'),
        windowMinutes: 10_080,
      },
      {
        id: '3p-weekly',
        label: 'Weekly · Claude and GPT models',
        kind: 'model',
        usedPercent: 15,
        resetsAt: Date.parse('2026-12-22T00:39:46Z'),
        windowMinutes: 10_080,
      },
      {
        id: '3p-5h',
        label: 'Session · Claude and GPT models',
        kind: 'model',
        usedPercent: 3,
        resetsAt: Date.parse('2026-12-20T00:38:28Z'),
        windowMinutes: 300,
      },
    ])
    assert.isNull(reading.unavailable)

    const signedOut = Option.getOrThrow(probe.parse(['Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.']))
    assert.deepStrictEqual(signedOut.windows, [])
    assert.match(signedOut.unavailable ?? '', /accounts\.signIn/)
    const failed = Option.getOrThrow(probe.parse([JSON.stringify({ status: 'ERROR', error: 'backend unavailable' })]))
    assert.isTrue(failed.missed)
    assert.match(failed.unavailable ?? '', /backend unavailable/)
    assert.isTrue(Option.isNone(probe.parse(['not json'])))
  })

  it("Copilot's account.getQuota: the monthly allowance used, its limit and the reset, with billed extra usage apart", () => {
    const probe = drivers.copilot.quota
    assert.isNotNull(probe)
    if (probe === null) return
    assert.isTrue(probe.framed)
    const reply = (premium: Schema.JsonObject) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { quotaSnapshots: { chat: { isUnlimitedEntitlement: true }, premium_interactions: premium } },
      })
    const premium = {
      isUnlimitedEntitlement: false,
      entitlementRequests: 300,
      usedRequests: 180,
      usageAllowedWithExhaustedQuota: false,
      remainingPercentage: 40,
      overage: 0,
      overageAllowedWithExhaustedQuota: false,
      resetDate: '2027-01-01T00:00:00.000Z',
    }
    assert.isFalse(probe.done(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: {} })))
    assert.isTrue(probe.done(reply(premium)))
    const reading = Option.getOrThrow(probe.parse([reply(premium)]))
    assert.deepStrictEqual(reading.windows, [
      {
        id: 'premium_interactions',
        label: 'Monthly allowance',
        kind: 'monthly',
        usedPercent: 60,
        resetsAt: Date.UTC(2027, 0, 1),
        windowMinutes: 43_200,
        used: 180,
        limit: 300,
      },
    ])
    assert.strictEqual(reading.extraUsage?.enabled, false)
    // GitHub bills past the plan: the plan guard reads this and stops the account first.
    const billed = Option.getOrThrow(probe.parse([reply({ ...premium, usedRequests: 310, overage: 10, overageAllowedWithExhaustedQuota: true })]))
    assert.strictEqual(billed.windows[0]?.usedPercent, 100)
    assert.deepInclude(billed.extraUsage, { enabled: true, used: 10 })
    const unlimited = Option.getOrThrow(probe.parse([reply({ ...premium, isUnlimitedEntitlement: true, entitlementRequests: -1 })]))
    assert.deepInclude(unlimited.windows[0], { usedPercent: 0, label: 'Monthly allowance (unlimited)' })
    assert.notProperty(unlimited.windows[0], 'limit')
  })

  it('a Copilot CLI that gives no monthly allowance says so and names the page that does', () => {
    const probe = drivers.copilot.quota
    assert.isNotNull(probe)
    if (probe === null) return
    const failed = Option.getOrThrow(probe.parse([JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Not authenticated' } })]))
    assert.isTrue(failed.missed)
    assert.match(failed.unavailable ?? '', /Not authenticated.*github\.com\/settings\/billing/)
    const none = Option.getOrThrow(probe.parse([JSON.stringify({ jsonrpc: '2.0', id: 1, result: { quotaSnapshots: {} } })]))
    assert.lengthOf(none.windows, 0)
    assert.match(none.unavailable ?? '', /no monthly allowance.*github\.com\/settings\/billing/)
  })

  it('Vibe exposes no sanctioned quota source and says so', () => {
    assert.isNull(drivers.vibe.quota)
    assert.match(drivers.vibe.quotaUnknown, /cannot read Vibe & Studio or API credit.*interactive footer/)
  })
})

const account = (id: string, priority: number, createdAt = 0): Account => ({
  id,
  kind: 'claude',
  displayName: id,
  host: 'local',
  profileDir: `/p/${id}`,
  secret: null,
  provider: null,
  enabled: true,
  priority,
  labels: [],
  allowExtraUsage: false,
  createdAt,
})

const candidate = (id: string, priority: number, remainingPercent: number | null, lastUsedAt: number | null): Candidate => ({
  account: account(id, priority),
  remainingPercent,
  lastUsedAt,
  expiring: null,
})

describe('strategies', () => {
  const candidates = [candidate('a', 2, 80, 30), candidate('b', 0, null, null), candidate('c', 1, 95, 10), candidate('d', 1, 20, 20)]

  it('priority: lowest first, ties by creation, then in the order given', () => {
    assert.deepStrictEqual(rankBy.priority(candidates), ['b', 'c', 'd', 'a'])
  })

  it('most-remaining: most quota left first, unknown quota last', () => {
    assert.deepStrictEqual(rankBy.mostRemaining(candidates), ['c', 'a', 'd', 'b'])
  })

  describe('expires-first', () => {
    const hour = 60 * 60_000
    const now = 1_000 * hour
    const ending = (id: string, priority: number, left: number, hours: number, any = left): Candidate => ({
      ...candidate(id, priority, any, null),
      expiring: { remainingPercent: left, endsAt: now + hours * hour },
    })

    it('puts the most percent lost per hour first, and equals by priority', () => {
      const order = [ending('large', 0, 83, 160), ending('soon', 3, 39, 32), ending('later', 1, 43, 93), ending('same', 2, 43, 93)]
      assert.deepStrictEqual(rankBy.expiresFirst(order, now), ['soon', 'large', 'later', 'same'])
    })

    it('puts an account with no known end after every known one', () => {
      const order = [candidate('unread', 0, null, null), candidate('no-reset', 1, 90, null), ending('known', 2, 10, 160)]
      assert.deepStrictEqual(rankBy.expiresFirst(order, now), ['known', 'unread', 'no-reset'])
    })

    it('starts no turn on a nearly spent account close to its reset while another may be used', () => {
      const order = [ending('nearly-spent', 0, 4, 0.5), ending('session-full', 1, 60, 10, 3), ending('roomy', 2, 20, 160), candidate('unread', 3, null, null)]
      assert.deepStrictEqual(rankBy.expiresFirst(order, now), ['roomy', 'unread', 'session-full', 'nearly-spent'])
      assert.deepStrictEqual(rankBy.expiresFirst([ending('nearly-spent', 0, 4, 0.5)], now), ['nearly-spent'])
    })
  })

  it('round-robin: never used first, then least recently used', () => {
    assert.deepStrictEqual(rankBy.roundRobin(candidates), ['b', 'c', 'd', 'a'])
  })

  it("sticky: the thread's account first while usable, else priority", () => {
    assert.deepStrictEqual(rankBy.sticky(candidates, 'a'), ['a', 'b', 'c', 'd'])
    assert.deepStrictEqual(rankBy.sticky(candidates, 'gone'), ['b', 'c', 'd', 'a'])
    assert.deepStrictEqual(rankBy.sticky(candidates, null), ['b', 'c', 'd', 'a'])
  })
})
