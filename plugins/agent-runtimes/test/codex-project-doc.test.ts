import type { ExternalProtocolArgs } from '@notrecode/agent-runtime-contracts/protocol'
import { assert, describe, it } from '@effect/vitest'
import { codexConfigArgs } from '../src/codex-config.ts'
import { codexProtocol } from '../src/index.ts'

/**
 * The `project_doc_max_bytes` a Codex turn launches with, on both launch paths: `codex exec` (`codexProtocol.args`) and
 * `codex app-server` (`codexConfigArgs`, which the app-server turn passes as its extra arguments). Whether a profile's
 * config.toml value can win over these `-c` flags is not checked here.
 */

const projectDocFlags = (args: ReadonlyArray<string>) => args.filter(arg => arg.startsWith('project_doc_max_bytes='))

const exec = (extra: Partial<ExternalProtocolArgs> = {}) => codexProtocol.args({ prompt: 'ping', sessionId: null, fullAccess: false, ...extra })

describe('codex project AGENTS.md limit', () => {
  it('a turn reads the whole project AGENTS.md by default: 131072 bytes on codex exec', () => {
    assert.deepStrictEqual(projectDocFlags(exec()), ['project_doc_max_bytes=131072'])
  })

  it('a turn reads the limit the installation sets', () => {
    assert.deepStrictEqual(projectDocFlags(exec({ projectDocBytes: 65_536 })), ['project_doc_max_bytes=65536'])
  })

  it('an isolated turn keeps project_doc_max_bytes=0 and never gets the raised limit', () => {
    const args = exec({ isolation: 'no-tools', projectDocBytes: 131_072 })
    assert.deepStrictEqual(projectDocFlags(args), ['project_doc_max_bytes=0'])
    assert.notInclude(args, 'project_doc_max_bytes=131072')
  })

  it('the app-server launch carries the limit it is given, and the default when none is given', () => {
    const base = { gateway: null, effort: null }
    assert.deepStrictEqual(projectDocFlags(codexConfigArgs({ ...base, projectDocBytes: 65_536 })), ['project_doc_max_bytes=65536'])
    assert.deepStrictEqual(projectDocFlags(codexConfigArgs(base)), ['project_doc_max_bytes=131072'])
  })

  it('an isolated app-server launch leaves the flag out by itself, whatever value the caller passes', () => {
    const base = { gateway: null, effort: null, isolated: true }
    assert.deepStrictEqual(projectDocFlags(codexConfigArgs(base)), [])
    assert.deepStrictEqual(projectDocFlags(codexConfigArgs({ ...base, projectDocBytes: 131_072 })), [])
  })

  it('an isolated exec turn is left to its own 0 and gets no raised limit, whatever the caller passes', () => {
    const args = exec({ isolation: 'no-tools', projectDocBytes: 131_072 })
    assert.deepStrictEqual(projectDocFlags(codexConfigArgs({ gateway: null, effort: null, projectDocBytes: 131_072, isolated: true })), [])
    assert.deepStrictEqual(projectDocFlags(args), ['project_doc_max_bytes=0'])
  })
})
