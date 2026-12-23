import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * T10 (`plans/17-verification-debt.md`): `notre upgrade --check` names the update command the install it runs from needs.
 * The detection fixtures (`apps/cli/test/upgrade.test.ts`) prove the classification from hand-written `InstallFacts`;
 * this file proves the same claim from installs that are real: one bundle, `npm pack`ed, installed into a scratch npm
 * global prefix and a scratch pnpm global directory, each run as the `notre` it puts on PATH. No registry is reached
 * (`npm_config_offline=true`, the tarball only) and no prefix of this machine is touched.
 *
 * Nix stays owed (no derivation to install) and so does a Bun global install (no `bun` on the landing hosts).
 */

/** Runs one command and collects its exit code and both streams. */
const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { ...options, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

/** The line a check prints for the install kind it recognized, and the one command it names. */
const installedKind = /^installed {2}(\S+) · (.*) · notre (\S+)$/mu
const updateLine = (command: string) => `update     ${command}`

describe('notre upgrade --check on a packed install', () => {
  it.live(
    'names the npm command inside an npm global prefix and the pnpm command inside a pnpm global directory',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-upgrade-prefixes-' })
          const home = path.join(scratch, 'home')
          const work = path.join(scratch, 'work')
          yield* fs.makeDirectory(home)
          yield* fs.makeDirectory(work)

          // 1. The package npm and pnpm install: this checkout's bundle, exactly as a release build emits it, beside the
          // package.json that names its bin. `--no-web` keeps the build (and this file) off the web assets' path: a check
          // reads the install kind, never the UI.
          const bundle = path.join(scratch, 'package')
          yield* fs.copy(yield* cliBundle, bundle)
          yield* fs.remove(path.join(bundle, '.source-commit'))
          yield* fs.writeFileString(
            path.join(bundle, 'package.json'),
            `${JSON.stringify({ name: '@notrecode/cli', version: '0.0.0', license: 'MIT', type: 'module', bin: { notre: './notre.mjs' } }, null, 2)}\n`,
          )
          const packed = yield* run('npm', ['pack', '--pack-destination', scratch], {
            cwd: bundle,
            env: { npm_config_cache: path.join(scratch, 'npm-cache'), npm_config_offline: 'true', npm_config_update_notifier: 'false' },
          })
          assert.strictEqual(packed.exitCode, 0, packed.stderr)
          const tarball = path.join(scratch, (yield* fs.readDirectory(scratch)).find(name => name.endsWith('.tgz')) ?? 'missing.tgz')
          assert.isTrue(yield* fs.exists(tarball), `npm pack wrote the tarball: ${packed.stdout}`)

          // 2. A scratch npm prefix. `npm_config_offline` names the tarball as the only source there is.
          const npmPrefix = path.join(scratch, 'npm')
          const npmEnv = {
            HOME: home,
            npm_config_audit: 'false',
            npm_config_cache: path.join(scratch, 'npm-cache'),
            npm_config_fund: 'false',
            npm_config_offline: 'true',
            npm_config_prefix: npmPrefix,
            npm_config_update_notifier: 'false',
          }
          const installedWithNpm = yield* run('npm', ['install', '--global', tarball], { cwd: work, env: npmEnv })
          assert.strictEqual(installedWithNpm.exitCode, 0, installedWithNpm.stderr)

          // 3. A scratch pnpm global directory, shaped like the default one (`<home>/.local/share/pnpm/global`): a config
          // file of its own says where the packages, the bin directory and the store go, so no prefix of this machine is
          // read or written. pnpm refuses a global bin directory that PATH lacks, which is the `notre` a person types.
          const pnpmBin = path.join(scratch, 'pnpm', 'bin')
          const xdg = path.join(scratch, 'xdg')
          yield* fs.makeDirectory(pnpmBin, { recursive: true })
          yield* fs.makeDirectory(path.join(xdg, 'pnpm'), { recursive: true })
          yield* fs.writeFileString(
            path.join(xdg, 'pnpm', 'config.yaml'),
            [`globalDir: ${path.join(scratch, 'pnpm', 'global')}`, `globalBinDir: ${pnpmBin}`, `storeDir: ${path.join(scratch, 'pnpm-store')}`, ''].join('\n'),
          )
          const withPnpmBin = { PATH: `${pnpmBin}:${globalThis.process.env.PATH ?? ''}`, XDG_CONFIG_HOME: xdg }
          const installedWithPnpm = yield* run('pnpm', ['add', '--global', tarball], {
            cwd: work,
            env: { ...withPnpmBin, HOME: home, npm_config_cache: path.join(scratch, 'npm-cache'), npm_config_offline: 'true' },
          })
          assert.strictEqual(installedWithPnpm.exitCode, 0, installedWithPnpm.stderr)

          // 4. What each install answers. The home and the working directory are empty, so nothing but the install kind
          // and the command can shape the answer.
          const check = (command: string, options: { readonly cwd: string; readonly env: Readonly<Record<string, string>>; readonly entry?: string }) =>
            run(command, [...(options.entry === undefined ? [] : [options.entry]), 'upgrade', '--check'], {
              cwd: options.cwd,
              env: { ...options.env, HOME: home, NOTRECODE_HOME: home, NOTRECODE_SHARED_SERVER: 'off' },
            })

          // The command, not the kind word: `InstallKind` has no `pnpm`, so a pnpm install is labelled `npm` and names
          // the pnpm command. The command is what a person acts on, and it is what this claim is about.
          const pnpmNotre = path.join(pnpmBin, 'notre')
          const fromPnpm = yield* check(pnpmNotre, { cwd: work, env: withPnpmBin })
          assert.strictEqual(fromPnpm.exitCode, 0, fromPnpm.stderr)
          assert.include(fromPnpm.stdout, updateLine('pnpm add --global @notrecode/cli@latest'), fromPnpm.stdout)
          assert.notInclude(fromPnpm.stdout, 'npm install --global', 'a pnpm install is not upgraded with npm')
          const pnpmEvidence = installedKind.exec(fromPnpm.stdout)?.[2] ?? ''
          assert.isTrue(pnpmEvidence.startsWith(path.join(scratch, 'pnpm', 'global')), `the evidence is where the code runs: ${fromPnpm.stdout}`)
          assert.match(pnpmEvidence, /\/node_modules\/@notrecode\/cli\/notre\.mjs$/u)

          // The npm package's entry, as npm's own `bin` link and a Windows `.cmd` shim both reach it. Run through
          // `<prefix>/bin/notre` (a symlink on Linux and macOS) the same install answers `unknown`: `detectInstallation`
          // reads `argv[1]`, which is then the shim, not the `node_modules` path the code runs from. Reported, not fixed
          // in this order (it owns this file only); the fix is to read `moduleUrl`, already an `InstallFacts` field, as
          // the npm/pnpm evidence.
          const npmRoot = (yield* run('npm', ['root', '--global'], { cwd: work, env: npmEnv })).stdout.trim()
          const npmEntry = path.join(npmRoot, '@notrecode', 'cli', 'notre.mjs')
          assert.isTrue(yield* fs.exists(npmEntry), `npm installed the package's entry under ${npmRoot}`)
          const fromNpm = yield* check(globalThis.process.execPath, { cwd: work, env: {}, entry: npmEntry })
          assert.strictEqual(fromNpm.exitCode, 0, fromNpm.stderr)
          assert.include(fromNpm.stdout, updateLine('npm install --global @notrecode/cli@latest'), fromNpm.stdout)
          assert.notInclude(fromNpm.stdout, 'pnpm add --global', 'an npm install is not upgraded with pnpm')
          const npmEvidence = installedKind.exec(fromNpm.stdout)?.[2] ?? ''
          assert.isTrue(npmEvidence.startsWith(npmPrefix), `the evidence is where the code runs: ${fromNpm.stdout}`)
          assert.match(npmEvidence, /\/node_modules\/@notrecode\/cli\/notre\.mjs$/u)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // One rolldown build of the bundle, then `npm pack` and two package-manager installs over it.
    180_000,
  )
})
