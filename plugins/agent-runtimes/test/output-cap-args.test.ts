import { assert, describe, it } from '@effect/vitest'
import { claudeCodeProtocol, McpGatewayServers } from '../src/index.ts'

/**
 * The output cap's arguments: a PostToolUse hook on Bash in the one merged `--settings`, and the folder of full texts
 * among the directories Claude Code may read, only when the cap is on. Off, the arguments are the ones a turn had before.
 */
const installation = { home: '/h', host: { execPath: '/nix/node', script: '/repo/apps/cli/dist/main.mjs' }, shellHook: true }
const gateway = McpGatewayServers.for(installation)
const folder = '/h/output-cap/session-1'
// A read-only turn: its hold names the shell program the Bash reading guard runs.
const turn = {
  prompt: 'hi',
  sessionId: null,
  fullAccess: false,
  mcpGateway: gateway,
  onlyReads: { shell: { program: '/bin/zsh', cliFolder: '/h/cli-tmp' } },
} as const

const settingsOf = (args: ReadonlyArray<string>) => JSON.parse(args[args.indexOf('--settings') + 1] ?? 'null')
const addDirOf = (args: ReadonlyArray<string>) => {
  const at = args.indexOf('--add-dir')
  if (at < 0) return []
  const rest = args.slice(at + 1)
  const stop = rest.findIndex(arg => arg.startsWith('--'))
  return stop < 0 ? rest : rest.slice(0, stop)
}

describe('the output cap in a Claude Code turn', () => {
  it('is off by default: the arguments are those a turn had before, with no folder added', () => {
    const before = claudeCodeProtocol.args(turn)
    assert.deepStrictEqual(claudeCodeProtocol.args(turn), before)
    assert.notInclude(addDirOf(before), folder)
  })

  it('puts a PostToolUse hook on Bash beside the shell guard’s, in the same --settings, running the CLI’s output-cap command', () => {
    const args = claudeCodeProtocol.args({ ...turn, outputCap: { cap: 8000, folder } })
    assert.strictEqual(args.filter(arg => arg === '--settings').length, 1, 'the CLI reads only the last --settings')
    const groups = settingsOf(args).hooks.PostToolUse
    const bash = groups.filter((group: { matcher?: string }) => group.matcher === 'Bash')
    assert.strictEqual(bash.length, 2, 'the guard’s release and the output cap both run after a Bash command')
    const capHook = bash[1].hooks[0]
    assert.strictEqual(capHook.command, '/bin/sh')
    assert.include(capHook.args.join(' '), '8000')
    assert.include(capHook.args, '/nix/node')
    assert.include(capHook.args, '/repo/apps/cli/dist/main.mjs')
    assert.include(capHook.args, 'output-cap')
    assert.isUndefined(capHook.onFailure, 'a hook that cannot run never blocks a command')
  })

  it('adds the folder of full texts to the directories Claude Code reads, on a read-only turn too', () => {
    const args = claudeCodeProtocol.args({ ...turn, directories: ['/work/project'], outputCap: { cap: 8000, folder } })
    assert.include(addDirOf(args), folder)
    assert.include(addDirOf(args), '/work/project')
    assert.strictEqual(args.filter(arg => arg === '--add-dir').length, 1, 'one --add-dir takes the whole list')
  })

  it('a later turn of the same thread, resuming another session, reads the same thread folder of full texts', () => {
    // The folder is per thread (`output-cap/<thread id>`), so a session opened later still names the earlier turn's folder.
    const later = { ...turn, sessionId: 'session-2', outputCap: { cap: 8000, folder } } as const
    assert.include(addDirOf(claudeCodeProtocol.args(later)), folder)
  })

  it('an isolated turn gets no hook and no folder, its arguments as today', () => {
    const isolated = { ...turn, isolation: 'no-tools', outputCap: { cap: 8000, folder } } as const
    const args = claudeCodeProtocol.args(isolated)
    assert.notInclude(addDirOf(args), folder)
    assert.deepStrictEqual(args, claudeCodeProtocol.args({ ...turn, isolation: 'no-tools' }))
  })
})
