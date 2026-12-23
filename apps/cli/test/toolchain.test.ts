import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * A host whose whole `PATH` is one fixture directory: node, pnpm and jj at their floors, the git 2.43 the fleet incident
 * hit as a link into a Homebrew Cellar tree, and a `nix` and a `brew` that only answer `--version`. Shell builtins only,
 * so nothing outside it runs; the release puts the host's `PATH` back.
 */
const oldGitHost = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-toolchain-host-' }))
  const bin = path.join(root, 'bin')
  const tool = (file: string, banner: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* fs.writeFileString(file, `#!/bin/sh\nif [ "$1" = --version ]; then echo '${banner}'; exit 0; fi\necho "unexpected: $*" >&2; exit 2\n`)
      yield* fs.chmod(file, 0o755)
    })
  yield* tool(path.join(bin, 'node'), 'v24.11.1')
  yield* tool(path.join(bin, 'pnpm'), '12.23.0')
  yield* tool(path.join(bin, 'jj'), 'jj 0.46.0')
  const cellarGit = path.join(root, 'opt/homebrew/Cellar/git/2.43.0/bin/git')
  yield* tool(cellarGit, 'git version 2.43.0')
  yield* fs.symlink(cellarGit, path.join(bin, 'git'))
  yield* tool(path.join(bin, 'nix'), 'nix (Nix) 2.24.0')
  yield* tool(path.join(bin, 'brew'), 'Homebrew 4.4.0')
  const hostPath = process.env.PATH ?? ''
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.env.PATH = bin
    }),
    () =>
      Effect.sync(() => {
        process.env.PATH = hostPath
      }),
  )

  return { root, env: { PATH: bin } }
})

describe('notre toolchain', () => {
  it.live(
    'requirements prints each floor and names the package.json field that raised one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* fs.writeFileString(path.join(dirs.project, 'package.json'), JSON.stringify({ engines: { node: '>=99.1.0' }, packageManager: 'pnpm@^12' }))
        const text = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['toolchain', 'requirements'] })
        assert.isTrue(text.success, text.output)
        assert.include(text.stdout, 'node  99.1.0    required  raised by package.json engines.node')
        assert.match(text.stdout, /^git {3}\d+\.\d+\.\d+ +optional$/mu)
        assert.include(text.stdout, `floors raised in ${path.join(dirs.project, 'package.json')}`)
        assert.include(text.stdout, '! packageManager `pnpm@^12`: Write `packageManager` as `pnpm@x.y.z`')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'toolchain-requirements',
          command: 'notre toolchain requirements',
          text: text.stdout,
          replace: [[dirs.project, '<project>']],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the CLI runtime once (SQLite, the default built-ins): under a second idle, several on a loaded machine.
    30_000,
  )

  it.live(
    'plan names the old tool and the argv each manager would run; upgrade previews one and runs nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const host = yield* oldGitHost
        const plan = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['toolchain', 'plan'], env: host.env })
        assert.isTrue(plan.success, plan.output)
        assert.include(plan.stdout, 'git   2.43.0    below      floor 2.45.0')
        // nix comes first in the fixed order, but this git resolves into Homebrew's Cellar: brew is chosen, and said so.
        assert.include(
          plan.stdout,
          `git is below 2.45.0:\n  chose brew: ${host.root}/bin/git → ${host.root}/opt/homebrew/Cellar/git/2.43.0/bin/git resolves into Homebrew's Cellar, so brew raises the git on PATH\n  brew upgrade git\n  nix profile install nixpkgs#git\n`,
        )
        assert.include(plan.stdout, '`notre config set toolchain.toolchainUpgrade true` lets --apply run it')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'toolchain-plan',
          command: 'notre toolchain plan',
          text: plan.stdout,
          replace: [[host.root, '<host>']],
        })

        const preview = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['toolchain', 'upgrade', 'git'], env: host.env })
        assert.isTrue(preview.success, preview.output)
        assert.strictEqual(
          preview.stdout.trimEnd(),
          [
            'would run brew upgrade git (git 2.43.0, floor 2.45.0)',
            `why: ${host.root}/bin/git → ${host.root}/opt/homebrew/Cellar/git/2.43.0/bin/git resolves into Homebrew's Cellar, so brew raises the git on PATH`,
            'next: Run `notre config set toolchain.toolchainUpgrade true`, then `notre toolchain upgrade git --apply` to run it.',
          ].join('\n'),
        )
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'toolchain-upgrade',
          command: 'notre toolchain upgrade git',
          text: preview.stdout,
          replace: [[host.root, '<host>']],
        })

        const refused = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['toolchain', 'upgrade', 'git', '--apply'], env: host.env })
        assert.isFalse(refused.success, 'apply is refused while the installation keeps upgrades off')
        assert.include(refused.failure?.message ?? '', 'toolchain upgrades are off on this installation')
        assert.include(refused.failure?.hint ?? '', 'notre config set toolchain.toolchainUpgrade true')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the CLI runtime three times: a second each idle, several on a loaded machine.
    60_000,
  )
})
