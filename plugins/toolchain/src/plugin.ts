import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, FileSystem, Option, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { toolchainPackageManagers, toolchainPlan, toolchainRequirements, toolchainUpgrade } from './contracts.ts'
import { ToolchainOperations } from './operations.ts'
import { Toolchain } from './toolchain.ts'

/**
 * `notre toolchain …`: the generated commands, MCP tools, agent tools and palette actions of the toolchain operations. The
 * loader adds it only while the mcp built-in is active: `tools.exposed` is that plugin's operation.
 */
export const toolchainExposures = exposeTools({
  name: 'toolchain',
  entries: [
    {
      _tag: 'Tool',
      operation: toolchainRequirements.id,
      cli: { path: ['toolchain', 'requirements'] },
      render: {
        _tag: 'Text',
        lines: [
          { each: 'requirements', lines: ['{tool|pad:6}{minimum|pad:10}{required|yes:required}{required|no:optional}[[  raised by package.json {raisedBy}]]'] },
          '[[floors raised in {projectFile}]]',
          { each: 'unreadable', lines: ['! {field} `{value}`: {hint}'] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: toolchainPackageManagers.id,
      cli: { path: ['toolchain', 'package-managers'] },
      render: {
        _tag: 'Text',
        lines: [
          '[[{skipped|yes:this host cannot spawn a process, so no package manager was read}]]',
          '{managers|none:no npm, pnpm or bun on this host}',
          {
            each: 'managers',
            lines: ['{id|pad:6}{version|default:-|pad:10}{binDir|default:-}{onPath|yes:  (on this server’s PATH)}{onPath|no:  (not on this server’s PATH)}'],
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: toolchainPlan.id,
      cli: { path: ['toolchain', 'plan'] },
      render: {
        _tag: 'Text',
        lines: [
          '[[{skipped|yes:this host cannot spawn a process, so no tool was read}]]',
          { each: 'tools', lines: ['{tool|pad:6}{version|default:-|pad:10}{status|pad:11}floor {minimum}'] },
          {
            each: 'plans',
            lines: [
              '',
              '{tool} {state|map:below=is below,missing=is missing} {minimum}:',
              '  chose {choice.manager}: {choice.why}',
              { each: 'steps', lines: ['  {command|join: }{needsRoot|yes:  (writes the system tree: run it with sudo yourself)}'] },
            ],
          },
          '',
          '{upgrades|yes:`notre toolchain upgrade <tool>` previews the chosen step; --apply runs it}{upgrades|no:`notre toolchain upgrade <tool>` previews a step; `notre config set toolchain.toolchainUpgrade true` lets --apply run it}',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: toolchainUpgrade.id,
      cli: { path: ['toolchain', 'upgrade'], positional: ['tool'] },
      render: {
        _tag: 'Text',
        lines: [
          '{applied|no:would run}{applied|yes:ran} {step.command|join: } ({tool} {before|default:absent}, floor {minimum})',
          'why: {why}',
          '[[{applied|guard}{tool} now {after|default:absent}{met|yes:, meets the floor}{met|no:, still below the floor}]]',
          '[[{output}]]',
          'next: {next}',
        ],
      },
    },
  ],
})

/** The operations the plugin declares, so a loader that wraps it declares the same ones. */
export const toolchainOperations = [toolchainRequirements, toolchainPackageManagers, toolchainPlan, toolchainUpgrade]

/**
 * The developer tools a host is held to, as operations every channel reaches: the same `Toolchain` the doctor's `tools`
 * check reads, so a person, an agent and the doctor see one table, and the fix side of that check (`toolchain.plan`,
 * `toolchain.upgrade`). Loaded by its own `toolchain` built-in; `upgrades` is its `toolchainUpgrade` setting and
 * `project` the directory whose `package.json` may raise a floor.
 */
export const toolchainPlugin = (settings: { readonly upgrades: boolean; readonly project: string | null }) =>
  definePlugin({
    id: 'toolchain',
    version: '0.1.0',
    operations: toolchainOperations,
    setup: Effect.gen(function* () {
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
      // A host without a process service (a Worker, a browser) has no toolchain to read or raise.
      const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)

      const project = settings.project
      return [
        contribute(toolchainRequirements).impl({ name: 'toolchain', run: () => Toolchain.table({ project }).pipe(Effect.provideContext(services)) }),
        contribute(toolchainPackageManagers).impl({
          name: 'toolchain',
          run: input =>
            Option.match(spawner, {
              onNone: () => Effect.succeed({ managers: [], installedBy: {}, skipped: true }),
              onSome: value =>
                Effect.map(Toolchain.packageManagers({ spawner: value, bins: input.bins }).pipe(Effect.provideContext(services)), answer => ({
                  managers: answer.managers,
                  installedBy: answer.installedBy,
                  skipped: false,
                })),
            }),
        }),
        contribute(toolchainPlan).impl({
          name: 'toolchain',
          run: () => ToolchainOperations.plan({ spawner, project, upgrades: settings.upgrades }).pipe(Effect.provideContext(services)),
        }),
        contribute(toolchainUpgrade).impl({
          name: 'toolchain',
          run: input => ToolchainOperations.upgrade({ spawner, project, upgrades: settings.upgrades, input }).pipe(Effect.provideContext(services)),
        }),
      ]
    }),
  })
