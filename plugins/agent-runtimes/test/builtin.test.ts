import { assert, describe, it } from '@effect/vitest'
import { builtin } from '@notrecode/runtime'
import { Effect, Schema } from 'effect'
import { AgentRuntimesConfig, agentRuntimesBuiltin } from '../src/builtin.ts'

describe('the agent-runtimes entry', () => {
  /**
   * A Vibe account signs in to its subscription and a turn has to bill the same allowance: with no `auth` in the config
   * the runtime must force the OIDC login, and only an explicit `cli` keeps the CLI's own environment (an ambient API
   * key then spends API credit).
   */
  it('defaults the Vibe runtime to the subscription OIDC login and keeps an explicit cli', () => {
    const decode = Schema.decodeUnknownSync(AgentRuntimesConfig)
    assert.deepStrictEqual(
      decode({}),
      {
        auth: 'oidc',
        mcpGateway: true,
        mcpGatewayTransport: 'http',
        shellHook: true,
        shellHookWaitSeconds: 120,
        codexHookTrust: 'allHomes',
        globalInstructions: true,
        claudeSessions: true,
        claudeBuiltinSubagents: false,
        claudePruneTools: true,
        claudeNonessentialTraffic: false,
        claudePassUnmatchedGlobs: true,
        claudeAiSkillsByName: true,
        waitForSignIn: false,
        quotaResume: true,
        handoverRetry: 'manual',
      },
      'no auth setting bills the subscription',
    )
    assert.deepStrictEqual(
      decode({ auth: 'cli' }),
      {
        auth: 'cli',
        mcpGateway: true,
        mcpGatewayTransport: 'http',
        shellHook: true,
        shellHookWaitSeconds: 120,
        codexHookTrust: 'allHomes',
        globalInstructions: true,
        claudeSessions: true,
        claudeBuiltinSubagents: false,
        claudePruneTools: true,
        claudeNonessentialTraffic: false,
        claudePassUnmatchedGlobs: true,
        claudeAiSkillsByName: true,
        waitForSignIn: false,
        quotaResume: true,
        handoverRetry: 'manual',
      },
      'an explicit cli stays explicit',
    )
    assert.deepStrictEqual(
      decode({ auth: 'oidc', mcpGateway: false }),
      {
        auth: 'oidc',
        mcpGateway: false,
        mcpGatewayTransport: 'http',
        shellHook: true,
        shellHookWaitSeconds: 120,
        codexHookTrust: 'allHomes',
        globalInstructions: true,
        claudeSessions: true,
        claudeBuiltinSubagents: false,
        claudePruneTools: true,
        claudeNonessentialTraffic: false,
        claudePassUnmatchedGlobs: true,
        claudeAiSkillsByName: true,
        waitForSignIn: false,
        quotaResume: true,
        handoverRetry: 'manual',
      },
      'the MCP gateway turns off',
    )
    assert.deepStrictEqual(
      decode({ globalInstructions: false, claudeSessions: false }),
      {
        auth: 'oidc',
        mcpGateway: true,
        mcpGatewayTransport: 'http',
        shellHook: true,
        shellHookWaitSeconds: 120,
        codexHookTrust: 'allHomes',
        globalInstructions: false,
        claudeSessions: false,
        claudeBuiltinSubagents: false,
        claudePruneTools: true,
        claudeNonessentialTraffic: false,
        claudePassUnmatchedGlobs: true,
        claudeAiSkillsByName: true,
        waitForSignIn: false,
        quotaResume: true,
        handoverRetry: 'manual',
      },
      "a person's global instructions can be left out",
    )
    assert.deepStrictEqual(
      decode({ claudeBuiltinSubagents: true, claudePruneTools: false, claudeNonessentialTraffic: true }),
      {
        auth: 'oidc',
        mcpGateway: true,
        mcpGatewayTransport: 'http',
        shellHook: true,
        shellHookWaitSeconds: 120,
        codexHookTrust: 'allHomes',
        globalInstructions: true,
        claudeSessions: true,
        claudeBuiltinSubagents: true,
        claudePruneTools: false,
        claudeNonessentialTraffic: true,
        claudePassUnmatchedGlobs: true,
        claudeAiSkillsByName: true,
        waitForSignIn: false,
        quotaResume: true,
        handoverRetry: 'manual',
      },
      'each Claude Code token-diet default has its opt-out',
    )
    assert.strictEqual(decode({ claudeDetachAfterMs: 0 }).claudeDetachAfterMs, 0, 'a long command can be left in the foreground')
    assert.throws(() => decode({ claudeDetachAfterMs: 500 }), undefined, undefined, 'the CLI takes no wait under 2 s')
    assert.strictEqual(decode({ claudeSummaryWords: 0 }).claudeSummaryWords, 0, 'off: the compaction summary is left to Claude Code')
    assert.strictEqual(decode({ claudeSummaryWords: 300 }).claudeSummaryWords, 300, 'the shortest summary the setting takes')
    assert.throws(() => decode({ claudeSummaryWords: 299 }), undefined, undefined, 'under 300 words a summary drops rules')
    assert.throws(() => decode({ claudeSummaryWords: 10_001 }), undefined, undefined, 'over 10000 words it is no short summary')
    assert.strictEqual(decode({ piCommandLimitMs: 0 }).piCommandLimitMs, 0, 'a Pi command can be left without an end')
    assert.throws(() => decode({ piCommandLimitMs: 500 }), undefined, undefined, 'Pi counts in seconds')
    assert.strictEqual(decode({ antigravityWaitMs: 0 }).antigravityWaitMs, 0, 'an Antigravity turn can wait without an end')
    assert.throws(() => decode({ antigravityWaitMs: 500 }), undefined, undefined, 'a limit under a second stops commands that just end')
    assert.strictEqual(decode({ claudeCompactWindow: 300_000 }).claudeCompactWindow, 300_000)
    assert.strictEqual(decode({ claudeCompactWindow: 'auto' }).claudeCompactWindow, 'auto')
    assert.throws(() => decode({ claudeCompactWindow: 50_000 }), undefined, undefined, 'Claude Code ignores a window under 100k')
  })

  it('lets a thread set its own summary words, output cap and claude.ai skills by name, as it sets quotaResume', () => {
    assert.deepStrictEqual(agentRuntimesBuiltin.threadSettings, ['quotaResume', 'claudeSummaryWords', 'claudeOutputCap', 'claudeAiSkillsByName'])
  })

  it('lists the claude.ai skills by name on by default, and off when the setting says so', () => {
    const decode = Schema.decodeUnknownSync(AgentRuntimesConfig)
    assert.isTrue(decode({}).claudeAiSkillsByName, 'on by default')
    assert.isFalse(decode({ claudeAiSkillsByName: false }).claudeAiSkillsByName, 'off: the skills are listed as before')
    assert.throws(() => decode({ claudeAiSkillsByName: 'yes' }), undefined, undefined, 'a yes or no, not a text')
  })

  it('compares compaction windows only when a trial names a model and windows Claude Code accepts', () => {
    const decode = Schema.decodeUnknownSync(AgentRuntimesConfig)
    const trial = { model: 'claude-opus-5-6', windows: [200_000, 233_000] }
    assert.isUndefined(decode({}).claudeCompactWindowTrial, 'off by default')
    assert.deepStrictEqual(decode({ claudeCompactWindowTrial: trial }).claudeCompactWindowTrial, { ...trial, windows: [200_000, 233_000] })
    assert.throws(() => decode({ claudeCompactWindowTrial: { ...trial, windows: [200_000, 50_000] } }), undefined, undefined, 'ignored under 100k')
    assert.throws(() => decode({ claudeCompactWindowTrial: { ...trial, windows: [] } }), undefined, undefined, 'nothing to give')
  })

  it('reaches the running server over http by default, and stdio turns that off', () => {
    const decode = Schema.decodeUnknownSync(AgentRuntimesConfig)
    assert.strictEqual(decode({}).mcpGatewayTransport, 'http')
    assert.strictEqual(decode({ mcpGatewayTransport: 'stdio' }).mcpGatewayTransport, 'stdio')
  })

  /** A turn a restart cut off stays failed for a person's Retry unless the installation opts into one automatic resume. */
  it('leaves a lost turn for Retry by default, and takes only manual or auto', () => {
    const decode = Schema.decodeUnknownSync(AgentRuntimesConfig)
    assert.strictEqual(decode({}).handoverRetry, 'manual')
    assert.strictEqual(decode({ handoverRetry: 'auto' }).handoverRetry, 'auto')
    assert.strictEqual(decode({ handoverRetry: 'manual' }).handoverRetry, 'manual')
    assert.throws(() => decode({ handoverRetry: 'always' }), undefined, undefined, 'no unbounded retry mode')
    assert.throws(() => decode({ handoverRetry: true }), undefined, undefined, 'a boolean is not a mode')
  })

  it('stays off until setup turns it on: a turn through it spends a subscription', () => {
    assert.isFalse(builtin(agentRuntimesBuiltin).enabledByDefault)
  })

  it.live('loads every supported external runtime when enabled', () =>
    Effect.gen(function* () {
      const plugins = yield* builtin(agentRuntimesBuiltin).resolve({})
      assert.deepStrictEqual(
        plugins.map(plugin => plugin.id).sort(),
        ['antigravity', 'claude-code', 'codex', 'commandcode', 'copilot', 'keeper', 'opencode', 'pi', 'vibe'].map(id => `agent-runtimes-${id}`).sort(),
      )
    }),
  )
})
