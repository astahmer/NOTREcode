import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentPresetsList } from '@notrecode/agent-presets'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { session } from './harness.ts'

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>, timeout = 60_000) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

const writeText = (file: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, text)
  })

const homeAgent = (name: string, text: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-claude-agents-' })
    const home = path.join(root, 'home')
    const workspace = path.join(root, 'workspace')
    const project = path.join(root, 'project')
    const claudeHome = path.join(root, 'claude')
    yield* fs.makeDirectory(workspace, { recursive: true })
    yield* writeText(path.join(claudeHome, 'agents', `${name}.md`), text)

    return { root, home, workspace, project, claudeHome }
  })

describe('Claude Code agent files', () => {
  live('loads .claude/agents/*.md as agent presets with narrowed tools', () =>
    Effect.gen(function* () {
      const dirs = yield* homeAgent(
        'reviewer',
        [
          '---',
          'name: reviewer',
          'description: Reviews code without editing.',
          'tools: Read, Grep, Glob',
          'disallowedTools: Bash',
          'model: anthropic/claude-sonnet-5-6',
          'permissionMode: default',
          'maxTurns: 12',
          '---',
          'You review changes and report problems ranked by impact.',
          '',
        ].join('\n'),
      )
      yield* writeText(
        `${dirs.project}/.claude/agents/project-helper.md`,
        ['---', 'name: project-helper', 'description: Helps with this project.', 'tools: Read', '---', 'Follow the project rules.', ''].join('\n'),
      )
      const listed = yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: 'scripted/default' },
          presets: { claudeAgents: true },
          locations: { home: dirs.home, project: dirs.project, projectTrusted: true, claudeHome: dirs.claudeHome },
          turns: [],
        },
        Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentPresetsList, {})),
      )
      const reviewer = listed.presets.find(entry => entry.id === 'reviewer')
      assert.isDefined(reviewer)
      assert.strictEqual(reviewer?.source, 'home')
      assert.strictEqual(reviewer?.file, `${dirs.claudeHome}/agents/reviewer.md`)
      assert.strictEqual(reviewer?.description, 'Reviews code without editing.')
      assert.strictEqual(reviewer?.instructions, 'You review changes and report problems ranked by impact.')
      assert.deepStrictEqual(reviewer?.tools, { allow: ['fs.read', 'fs.grep', 'fs.glob'], deny: ['shell.run'] })
      assert.strictEqual(reviewer?.model, 'anthropic/claude-sonnet-5-6')
      assert.deepStrictEqual(reviewer?.budget, { maxSteps: 12 })
      assert.strictEqual(reviewer?.approvals, 'ask')
      assert.isUndefined(reviewer?.unsupported)

      const projectHelper = listed.presets.find(entry => entry.id === 'project-helper')
      assert.isDefined(projectHelper)
      assert.strictEqual(projectHelper?.source, 'project')
      assert.deepStrictEqual(projectHelper?.tools, { allow: ['fs.read'] })
    }),
  )

  live('reports fields with no NOTREcode equivalent, never dropping them silently', () =>
    Effect.gen(function* () {
      const dirs = yield* homeAgent(
        'picky',
        [
          '---',
          'name: picky',
          'description: Uses Claude Code fields NOTREcode cannot map.',
          'tools: Read, Bash(git diff:*), NotebookEdit',
          'disallowedTools: MysteryTool',
          'model: sonnet',
          'permissionMode: bypassPermissions',
          'hooks:',
          '  PreToolUse: []',
          'mcpServers:',
          '  docs: {}',
          'background: true',
          '---',
          'Do the thing.',
          '',
        ].join('\n'),
      )
      const listed = yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: 'scripted/default' },
          presets: { claudeAgents: true },
          locations: { home: dirs.home, project: dirs.project, projectTrusted: true, claudeHome: dirs.claudeHome },
          turns: [],
        },
        Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentPresetsList, {})),
      )
      const picky = listed.presets.find(entry => entry.id === 'picky')
      assert.isDefined(picky)
      assert.deepStrictEqual(picky?.tools, { allow: ['fs.read', 'shell.run'] })
      assert.isUndefined(picky?.model)
      assert.isUndefined(picky?.approvals)
      const unsupported = picky?.unsupported ?? []
      const fields = unsupported.map(entry => entry.field)
      assert.includeMembers([...fields], ['tools', 'disallowedTools', 'model', 'permissionMode', 'hooks', 'mcpServers', 'background'])
      const reasons = unsupported.map(entry => `${entry.field}: ${entry.reason}`).join('\n')
      assert.include(reasons, 'NotebookEdit')
      assert.include(reasons, 'Bash(git diff:*)')
      assert.include(reasons, 'MysteryTool')
      assert.include(reasons, 'sonnet')
      assert.include(reasons, 'bypassPermissions')
      assert.include(reasons, 'hooks')
      for (const entry of unsupported) {
        assert.isAbove(entry.reason.trim().length, 0, 'every unsupported field says why')
        assert.isAbove(entry.fix.trim().length, 0, 'every unsupported field says what to do instead')
      }
    }),
  )

  live('a bad agent file is skipped with its file name and the fix, while good files load', () =>
    Effect.gen(function* () {
      const dirs = yield* homeAgent('good', ['---', 'name: good', 'description: A good agent.', 'tools: Read', '---', 'Do good work.', ''].join('\n'))
      yield* writeText(`${dirs.claudeHome}/agents/broken.md`, ['---', 'name: broken', 'description: No body follows.', '---', ''].join('\n'))
      yield* writeText(
        `${dirs.claudeHome}/agents/badturns.md`,
        ['---', 'name: badturns', 'description: Bad turn cap.', 'maxTurns: many', '---', 'Work.', ''].join('\n'),
      )
      const listed = yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: 'scripted/default' },
          presets: { claudeAgents: true },
          locations: { home: dirs.home, project: dirs.project, projectTrusted: true, claudeHome: dirs.claudeHome },
          turns: [],
        },
        Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentPresetsList, {})),
      )
      assert.includeMembers(
        listed.presets.map(entry => entry.id),
        ['good'],
      )
      const broken = listed.skipped.find(entry => entry.file.endsWith('broken.md'))
      assert.isDefined(broken)
      assert.include(broken?.reason ?? '', `${dirs.claudeHome}/agents/broken.md`)
      assert.include(broken?.reason ?? '', 'Fix the file')
      const badTurns = listed.skipped.find(entry => entry.file.endsWith('badturns.md'))
      assert.isDefined(badTurns)
      assert.include(badTurns?.reason ?? '', `${dirs.claudeHome}/agents/badturns.md`)
      assert.include(badTurns?.reason ?? '', 'maxTurns')
    }),
  )

  live(
    'setting off loads nothing, and an untrusted project loads no agents',
    () =>
      Effect.gen(function* () {
        const dirs = yield* homeAgent('home-agent', ['---', 'name: home-agent', 'description: Home agent.', 'tools: Read', '---', 'Home.', ''].join('\n'))
        yield* writeText(
          `${dirs.project}/.claude/agents/project-agent.md`,
          ['---', 'name: project-agent', 'description: Project agent.', 'tools: Read', '---', 'Project.', ''].join('\n'),
        )
        const off = yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: 'scripted/default' },
            presets: {},
            locations: { home: dirs.home, project: dirs.project, projectTrusted: true, claudeHome: dirs.claudeHome },
            turns: [],
          },
          Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentPresetsList, {})),
        )
        assert.isUndefined(off.presets.find(entry => entry.id === 'home-agent'))
        assert.isUndefined(off.presets.find(entry => entry.id === 'project-agent'))

        const untrusted = yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: 'scripted/default' },
            presets: { claudeAgents: true },
            locations: { home: dirs.home, project: dirs.project, projectTrusted: false, claudeHome: dirs.claudeHome },
            turns: [],
          },
          Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentPresetsList, {})),
        )
        assert.isDefined(
          untrusted.presets.find(entry => entry.id === 'home-agent'),
          'the home agent still loads',
        )
        assert.isUndefined(
          untrusted.presets.find(entry => entry.id === 'project-agent'),
          'an untrusted project loads nothing',
        )
        assert.include(untrusted.skipped.map(entry => entry.reason).join('\n'), 'notre trust grant')
      }),
    2 * 60_000,
  )
})
