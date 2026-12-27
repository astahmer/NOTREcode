// A stand-in for the official subscription CLIs (`claude`, `codex`, `opencode`, `copilot`, `vibe`). It answers the exact
// commands ai-accounts runs (auth status, login status, auth list, OpenCode's usage limits, Claude's get_usage control
// request, Codex app-server's account/rateLimits/read, Vibe's setup) from a fixture, per profile. It only knows which
// account it serves through the profile environment variable, so a correct answer proves the profile isolation. No real
// CLI runs in tests: they would touch the user's subscriptions.
//
// argv: --as <kind> --fixture <json> <the driver's own args…>
// The fixture maps a profile directory's basename to { loggedIn, method, email, orgName, orgId, integration, rolling,
// loginExpiresAt, weekly, monthly, premiumUsed, premiumLimit, usageEndpoint, fiveHour, sevenDay, resetsAt, usageMissing, signedInFile, extra, primary, secondary, spawnLog }; `spawnLog`
// gets one line per start.
/* oxlint-disable no-restricted-imports -- a child script tests spawn, with no Effect runtime */
import { appendFileSync, existsSync } from 'node:fs'

const argv = process.argv.slice(2)
const flag = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}
const kind = flag('--as')
const fixture = JSON.parse(flag('--fixture') ?? '{}')
const rest = argv.slice(argv.indexOf('--fixture') + 2)
const write = line => process.stdout.write(`${JSON.stringify(line)}\n`)

const profileDir = {
  claude: process.env.CLAUDE_CONFIG_DIR,
  codex: process.env.CODEX_HOME,
  opencode: process.env.XDG_CONFIG_HOME?.replace(/\/config$/, ''),
  copilot: process.env.COPILOT_HOME,
  vibe: process.env.VIBE_HOME,
}[kind]
const profile = profileDir === undefined ? undefined : fixture[profileDir.split('/').filter(Boolean).at(-1)]
if (profile?.spawnLog !== undefined) appendFileSync(profile.spawnLog, `${rest.join(' ')}\n`)

/** A CLI that never answers: the probe must be bounded, not hang the command (measured: `codex login status` stuck). */
const hang = () => {
  if (profile?.hangMs === undefined) return false
  // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the fake CLI process really hangs, the probe's timeout is what is tested
  setTimeout(() => {}, profile.hangMs)
  return true
}

/** Calls `onLine` per stdin line; stdin stays open (the caller kills the process once it has its answer). */
const readLines = onLine => {
  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.trim() !== '') onLine(JSON.parse(line))
      newline = buffer.indexOf('\n')
    }
  })
}

const claude = () => {
  if (rest[0] === 'auth' && rest[1] === 'status') {
    if (hang()) return
    // `signedInFile`: a sign-in finished by hand outside the test, seen once that file exists.
    const loggedIn = profile?.loggedIn === true || (profile?.signedInFile !== undefined && existsSync(profile.signedInFile))
    write({
      loggedIn,
      authMethod: loggedIn ? (profile.method ?? 'claude.ai') : 'none',
      subscriptionType: loggedIn ? profile.plan : null,
      configDirectory: profileDir ?? null,
      email: profile?.email ?? null,
      orgName: profile?.orgName ?? null,
      orgId: profile?.orgId ?? null,
      ...(profile?.loginExpiresAt === undefined ? {} : { loginExpiresAt: profile.loginExpiresAt }),
    })
    return
  }
  if (rest[0] === 'auth' && rest[1] === 'login') return
  if (rest.includes('--input-format')) {
    readLines(message => {
      if (message.type !== 'control_request' || message.request?.subtype !== 'get_usage') return
      if (profile?.loggedIn !== true) {
        write({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'Not logged in · Please run /login' } })
        return
      }
      // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- a fake CLI process answering late in real time, as the real one does
      setTimeout(() => answerUsage(message), profile.usageDelayMs ?? 0)
    })
    return
  }
  process.stderr.write(`fake claude: unexpected args ${rest.join(' ')}\n`)
  process.exitCode = 2
}

const answerUsage = message =>
  write({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: message.request_id,
      response: {
        session: 'x'.repeat(profile.usageSessionChars ?? 0),
        subscription_type: 'max',
        rate_limits_available: true,
        // Claude Code's own usage read failed or was rate-limited: the plan has windows, the reply names none.
        rate_limits:
          profile.usageMissing === true
            ? null
            : {
                five_hour: { utilization: profile.fiveHour ?? 0, resets_at: profile.resetsAt ?? null },
                seven_day: { utilization: profile.sevenDay ?? 0, resets_at: profile.resetsAt ?? null },
                seven_day_opus: null,
                extra_usage: profile.extra ?? null,
                model_scoped: [{ display_name: 'Fable', utilization: 100, resets_at: profile.resetsAt ?? null }],
              },
      },
    },
  })

const codex = () => {
  if (rest[0] === 'login' && rest[1] === 'status') {
    if (hang()) return
    if (profile?.loggedIn === true) process.stderr.write(`Logged in using ${profile.method ?? 'ChatGPT'}\n`)
    else {
      process.stderr.write('Not logged in\n')
      process.exitCode = 1
    }
    return
  }
  if (rest[0] === 'login') return
  if (rest[0] === 'app-server') {
    if (hang()) return
    // A state directory SQLite cannot open makes the real app-server exit before it answers anything.
    if (profile?.appServerError !== undefined) {
      process.stderr.write(`${profile.appServerError}\n`)
      process.exitCode = 1
      return
    }
    readLines(message => {
      if (message.id === 1) write({ id: 1, result: { userAgent: 'fake-codex' } })
      if (message.id !== 2) return
      if (profile?.loggedIn !== true) {
        write({ id: 2, error: { code: -32600, message: 'not signed in' } })
        return
      }
      write({
        id: 2,
        result: {
          rateLimits: {
            limitId: 'codex',
            planType: profile.plan ?? 'plus',
            primary: { usedPercent: profile.primary ?? 0, resetsAt: profile.resetsAtSeconds ?? null, windowDurationMins: 300 },
            secondary: { usedPercent: profile.secondary ?? 0, resetsAt: profile.resetsAtSeconds ?? null, windowDurationMins: 10080 },
          },
        },
      })
    })
    return
  }
  process.stderr.write(`fake codex: unexpected args ${rest.join(' ')}\n`)
  process.exitCode = 2
}

const opencode = () => {
  if (rest[0] === 'auth' && rest[1] === 'list') {
    const signedIn = profile?.loggedIn === true
    // `auth list --format json`: `[]` is signed out; otherwise one entry per integration, `opencode` being the Console.
    if (rest.includes('--format')) {
      write(signedIn ? [{ id: profile.integration ?? 'opencode', name: profile.method ?? 'OpenCode Go', connections: [] }] : [])
      return
    }
    process.stdout.write(signedIn ? '● OpenCode Go api\n' : 'No authenticated integrations\n')
    return
  }
  if (rest[0] === 'api' && rest[1] === 'GET' && rest[2] === '/api/experimental/usage/limits') {
    // An OpenCode before the endpoint existed answers 404 on stderr and exits 1.
    if (profile?.usageEndpoint === 'missing') {
      process.stderr.write('HTTP 404 /api/experimental/usage/limits\n')
      process.exitCode = 1
      return
    }
    if (profile?.loggedIn !== true) {
      write({ location: 'signed-out', data: null })
      return
    }
    write({
      location: 'workspace',
      data: {
        workspace: { id: 'fake-workspace' },
        go: {
          rolling: { percent: profile.rolling ?? 25, limited: false, resetsAt: null },
          weekly: { percent: profile.weekly ?? 50, limited: false, resetsAt: null },
          monthly: { percent: profile.monthly ?? 10, limited: false, resetsAt: null },
        },
        budgets: [],
      },
    })
    return
  }
  if (rest[0] === 'auth' && rest[1] === 'login') return
  process.stderr.write(`fake opencode: unexpected args ${rest.join(' ')}\n`)
  process.exitCode = 2
}

/** Copilot's server mode: JSON-RPC framed with Content-Length and no newline, answered from the token the caller passed. */
const copilot = () => {
  if (rest[0] === 'login') return
  if (!rest.includes('--headless') || !rest.includes('--stdio')) {
    process.stderr.write(`fake copilot: unexpected args ${rest.join(' ')}\n`)
    process.exitCode = 2
    return
  }
  const send = message => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }))
    process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]))
  }
  const answer = message => {
    if (message.method === 'connect') send({ id: message.id, result: { ok: true, protocolVersion: 3, version: 'fake' } })
    if (message.method !== 'account.getQuota') return
    if (profile?.loggedIn !== true && process.env[flag('--auth-token-env')] === undefined) {
      send({ id: message.id, error: { code: -32603, message: 'Not authenticated' } })
      return
    }
    const premium = {
      isUnlimitedEntitlement: false,
      entitlementRequests: profile?.premiumLimit ?? 300,
      usedRequests: profile?.premiumUsed ?? 0,
      usageAllowedWithExhaustedQuota: false,
      remainingPercentage: 0,
      overage: 0,
      overageAllowedWithExhaustedQuota: false,
      resetDate: '2027-01-01T00:00:00.000Z',
    }
    send({ id: message.id, result: { quotaSnapshots: { premium_interactions: premium } } })
  }
  let buffer = Buffer.alloc(0)
  process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk])
    let blank = buffer.indexOf('\r\n\r\n')
    while (blank >= 0) {
      const start = blank + 4
      const length = Number(/content-length: *(\d+)/i.exec(buffer.subarray(0, blank).toString())?.[1])
      if (buffer.length < start + length) return
      answer(JSON.parse(buffer.subarray(start, start + length).toString()))
      buffer = buffer.subarray(start + length)
      blank = buffer.indexOf('\r\n\r\n')
    }
  })
}

const vibe = () => {
  // `vibe --setup` completes the sign-in; the fake has nothing to ask.
  if (rest[0] === '--setup') return
  process.stderr.write(`fake vibe: unexpected args ${rest.join(' ')}\n`)
  process.exitCode = 2
}

if (kind === 'claude') claude()
else if (kind === 'codex') codex()
else if (kind === 'opencode') opencode()
else if (kind === 'copilot') copilot()
else if (kind === 'vibe') vibe()
else {
  process.stderr.write(`fake cli: unknown kind ${kind}\n`)
  process.exitCode = 2
}
