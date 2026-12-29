import { assert, describe, it } from '@effect/vitest'
import { claudeCodeProtocol, McpGatewayServers } from '../src/index.ts'
import { claudeAiSkillNames, skillNamesOnlyFor } from '../src/skill-names.ts'

/**
 * The skills that come from claude.ai are listed by name, without descriptions, when `agent-runtimes.claudeAiSkillsByName` is on: one
 * `skillOverrides` entry each in the turn's merged `--settings`. Off, the arguments are the ones a turn had before. A
 * session that already exists keeps the value it was opened with, so resuming it never rewrites its prompt cache.
 */
const installation = { home: '/h', host: { execPath: '/nix/node', script: '/repo/apps/cli/dist/main.mjs' }, shellHook: true }
const gateway = McpGatewayServers.for(installation)
const folder = '/h/output-cap/session-1'
const turn = {
  prompt: 'hi',
  sessionId: null,
  fullAccess: false,
  mcpGateway: gateway,
  onlyReads: { shell: { program: '/bin/zsh', cliFolder: '/h/cli-tmp' } },
} as const

const settingsOf = (args: ReadonlyArray<string>) => JSON.parse(args[args.indexOf('--settings') + 1] ?? 'null')

describe('claude.ai skills by name only', () => {
  it('names the 15 skills that come from claude.ai, each by its full name', () => {
    assert.lengthOf(claudeAiSkillNames, 15)
    assert.include(claudeAiSkillNames, 'anthropic-skills:docx')
    assert.include(claudeAiSkillNames, 'anthropic-skills:skill-creator')
  })

  it('a session that opens now takes the value asked; one that already exists keeps the value it opened with, and an absent value is off', () => {
    assert.isTrue(skillNamesOnlyFor({ opening: true, asked: true, kept: undefined }), 'a new session takes the thread’s value')
    assert.isFalse(skillNamesOnlyFor({ opening: true, asked: false, kept: undefined }), 'a new session with the setting off has no names')
    assert.isFalse(
      skillNamesOnlyFor({ opening: false, asked: true, kept: undefined }),
      'an existing session opened before the setting is unchanged, also when resumed after a restart',
    )
    assert.isTrue(skillNamesOnlyFor({ opening: false, asked: false, kept: true }), 'an existing session keeps the names it was opened with')
  })

  it('when off, the arguments are those a turn had before, with no skill override', () => {
    assert.deepStrictEqual(claudeCodeProtocol.args({ ...turn, skillNamesOnly: false }), claudeCodeProtocol.args(turn))
  })

  it('when on, sets one skill override per claude.ai skill, each name-only, in the one --settings', () => {
    const args = claudeCodeProtocol.args({ ...turn, skillNamesOnly: true })
    assert.strictEqual(args.filter(arg => arg === '--settings').length, 1, 'the CLI reads only the last --settings')
    const overrides = settingsOf(args).skillOverrides
    assert.deepStrictEqual(Object.keys(overrides).toSorted(), [...claudeAiSkillNames].toSorted())
    for (const name of claudeAiSkillNames) assert.strictEqual(overrides[name], 'name-only')
  })

  it('merges the overrides with the hooks the turn already passes, and keeps every hook', () => {
    const args = claudeCodeProtocol.args({ ...turn, skillNamesOnly: true, outputCap: { cap: 8000, folder }, summaryWords: 1000 })
    assert.strictEqual(args.filter(arg => arg === '--settings').length, 1)
    const settings = settingsOf(args)
    assert.lengthOf(
      settings.hooks.PostToolUse.filter((group: { matcher?: string }) => group.matcher === 'Bash'),
      2,
      'guard and output cap',
    )
    assert.isDefined(settings.hooks.PreCompact, 'the summary hook stays')
    assert.strictEqual(Object.keys(settings.skillOverrides).length, claudeAiSkillNames.length)
  })

  it('an isolated turn leaves the skills out with its other settings, so it has no overrides', () => {
    const isolated = { ...turn, isolation: 'no-tools' } as const
    assert.deepStrictEqual(claudeCodeProtocol.args({ ...isolated, skillNamesOnly: true }), claudeCodeProtocol.args(isolated))
  })
})
