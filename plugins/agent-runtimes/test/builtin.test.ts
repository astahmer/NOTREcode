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
        shellHook: true,
        codexHookTrust: 'allHomes',
        globalInstructions: true,
        claudeSessions: true,
        claudeBuiltinSubagents: false,
        claudePruneTools: true,
        claudeNonessentialTraffic: false,
        waitForSignIn: false,
        quotaResume: false,
        handoverRetry: 'manual',
      },
      'no auth setting bills the subscription',
    )
    assert.deepStrictEqual(
      decode({ auth: 'cli' }),
      {
        auth: 'cli',
        mcpGateway: true,
        shellHook: true,
        codexHookTrust: 'allHomes',
        globalInstructions: true,
        claudeSessions: true,
        claudeBuiltinSubagents: false,
        claudePruneTools: true,
        claudeNonessentialTraffic: false,
        waitForSignIn: false,
        quotaResume: false,
        handoverRetry: 'manual',
      },
      'an explicit cli stays explicit',
    )
    assert.deepStrictEqual(
      decode({ auth: 'oidc', mcpGateway: false }),
      {
        auth: 'oidc',
        mcpGateway: false,
        shellHook: true,
        codexHookTrust: 'allHomes',
        globalInstructions: true,
        claudeSessions: true,
        claudeBuiltinSubagents: false,
        claudePruneTools: true,
        claudeNonessentialTraffic: false,
        waitForSignIn: false,
        quotaResume: false,
        handoverRetry: 'manual',
      },
      'the MCP gateway turns off',
    )
    assert.deepStrictEqual(
      decode({ globalInstructions: false, claudeSessions: false }),
      {
        auth: 'oidc',
        mcpGateway: true,
        shellHook: true,
        codexHookTrust: 'allHomes',
        globalInstructions: false,
        claudeSessions: false,
        claudeBuiltinSubagents: false,
        claudePruneTools: true,
        claudeNonessentialTraffic: false,
        waitForSignIn: false,
        quotaResume: false,
        handoverRetry: 'manual',
      },
      "a person's global instructions can be left out",
    )
    assert.deepStrictEqual(
      decode({ claudeBuiltinSubagents: true, claudePruneTools: false, claudeNonessentialTraffic: true }),
      {
        auth: 'oidc',
        mcpGateway: true,
        shellHook: true,
        codexHookTrust: 'allHomes',
        globalInstructions: true,
        claudeSessions: true,
        claudeBuiltinSubagents: true,
        claudePruneTools: false,
        claudeNonessentialTraffic: true,
        waitForSignIn: false,
        quotaResume: false,
        handoverRetry: 'manual',
      },
      'each Claude Code token-diet default has its opt-out',
    )
    assert.strictEqual(decode({ claudeCompactWindow: 300_000 }).claudeCompactWindow, 300_000)
    assert.strictEqual(decode({ claudeCompactWindow: 'auto' }).claudeCompactWindow, 'auto')
    assert.throws(() => decode({ claudeCompactWindow: 50_000 }), undefined, undefined, 'Claude Code ignores a window under 100k')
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
