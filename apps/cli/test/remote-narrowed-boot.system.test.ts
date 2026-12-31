import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { testWebDirectory } from '@notrecode/cli-testing/served'
import { Duration, Effect, Fiber, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const root = new URL('../../../', import.meta.url)

/** One finished `notre` run: its exit code and the two streams, decoded. */
const ran = (command: ReadonlyArray<string>, options: { readonly env: Record<string, string>; readonly cwd: string }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [binary = 'node', ...rest] = command
    const child = yield* spawner.spawn(ChildProcess.make(binary, rest, { cwd: options.cwd, env: options.env, extendEnv: true }))
    // Both pipes are drained while the child runs: reading them one after the other deadlocks a child that fills the
    // other's buffer, and `notre serve --help`-sized output is not worth the exception.
    const [out, err, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
      { concurrency: 'unbounded' },
    )

    const status = Number(code)
    return { code: status, success: status === 0, stdout: out, stderr: err, output: `${out}${err}` }
  })

/** `notre serve --port 0` from the built bundle: its address, and a stop at scope end. */
const serving = (command: ReadonlyArray<string>, options: { readonly env: Record<string, string>; readonly cwd: string }) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const [binary = 'node', ...rest] = command
      const child = yield* spawner.spawn(
        ChildProcess.make(binary, rest, {
          cwd: options.cwd,
          env: { ...options.env, NOTRECODE_TEST_OWNER_PID: process.env['NOTRECODE_TEST_OWNER_PID'] ?? '' },
          extendEnv: false,
        }),
      )
      const stderr = yield* Effect.forkScoped(Stream.mkString(Stream.decodeText(child.stderr)))
      const head = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter(line => line.startsWith('http://')),
        Stream.runHead,
        Effect.timeoutOption(Duration.seconds(60)),
      )
      const address = Option.getOrElse(Option.flatten(head), () => '')
      if (address === '') {
        const printed = yield* Fiber.join(stderr)
        return yield* Effect.die(new Error(`notre serve printed no address: ${printed}`))
      }

      return { address, child }
    }),
    entry =>
      entry.child.kill({ killSignal: 'SIGTERM' }).pipe(
        Effect.ignore,
        Effect.flatMap(() => Effect.asVoid(entry.child.exitCode)),
        Effect.orDie,
      ),
  )

/**
 * The QA session's blocker, proved on the artifact a user runs. A bundled one-shot query narrows the core profile to
 * the builtins its command-table row names (`usage.report` → plugin-manager, runs, usage) and the entry serving
 * `secrets.lookup` was not one of them, so the token `notre servers add` had just stored could not be read by the profile
 * that resolves it:
 *
 *     $ notre usage --server vps
 *     error: secret:SERVER_VPS is not set: export NOTRECODE_SECRET_SERVER_VPS in the server's environment, …
 *
 * while `notre threads list --server vps` answered. The narrowing only happens in a bundle
 * (`exposed/command-boot.ts` trusts the snapshot there and nowhere else), which is why the in-process suite passed
 * while the app was broken: this test builds one and drives it.
 */
describe('a narrowed one-shot query resolves the paired server token', () => {
  it.live(
    'usage, config get and threads show reach the server the pairing names',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* path.fromFileUrl(root)
          const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-narrowed-boot-' })
          const dist = path.join(work, 'dist')
          const serverHome = path.join(work, 'server')
          const clientHome = path.join(work, 'client')
          const serverProject = path.join(work, 'project')
          for (const directory of [serverHome, clientHome, serverProject]) yield* fs.makeDirectory(directory, { recursive: true })

          // The artifact a user gets, so the snapshot's boot sets are the shipped ones.
          const built = yield* ran(
            [process.execPath, path.join(project, 'apps/cli/build.ts'), '--no-binaries', '--web-dir', yield* testWebDirectory, '--out-dir', dist],
            {
              env: {},
              cwd: project,
            },
          )
          assert.isTrue(built.success, `the build succeeds: ${built.output.slice(-2000)}`)
          const bundle = path.join(dist, 'notre.mjs')
          const base = { PATH: process.env.PATH ?? '', HOME: work }
          // Start in the installation home with no inherited project, as a service does.
          const server = yield* serving([process.execPath, bundle, 'serve', '--port', '0'], {
            env: { ...base, NOTRECODE_HOME: serverHome },
            cwd: serverHome,
          })
          const notre = (home: string, args: ReadonlyArray<string>) =>
            ran([process.execPath, bundle, ...args], { env: { ...base, NOTRECODE_HOME: home, NOTRECODE_PROJECT: serverProject }, cwd: serverProject })

          const skills = yield* notre(serverHome, ['skills', 'list', '--json'])
          assert.isTrue(skills.success, skills.output)
          assert.include(skills.stdout, 'megacook')

          const login = yield* notre(serverHome, ['web', 'sign-in', '--json'])
          assert.isTrue(login.success, login.output)
          const code = /#login=([A-Za-z0-9_-]{20,})/u.exec(login.stdout)?.[1]
          assert.isDefined(code, `a login link is printed: ${login.stdout}`)
          const paired = yield* notre(clientHome, ['servers', 'add', 'vps', server.address, '--code', code ?? ''])
          assert.isTrue(paired.success, paired.output)
          assert.include(paired.output, 'paired vps')

          const created = yield* notre(clientHome, ['threads', 'new', 'narrowed boot', '--server', 'vps', '--json'])
          assert.isTrue(created.success, created.output)
          const thread = /"id":\s*"([^"]+)"/u.exec(created.stdout)?.[1] ?? ''
          assert.isAbove(thread.length, 20)

          // The control: a command whose row needs no secret at all, so the token and the server are known good.
          const listed = yield* notre(clientHome, ['threads', 'list', '--server', 'vps'])
          assert.isTrue(listed.success, `threads list --server: ${listed.output}`)

          // `usage.report` alone narrows the boot; the pairing's token still has to resolve there.
          const usage = yield* notre(clientHome, ['usage', '--server', 'vps', '--json'])
          assert.isTrue(usage.success, `usage --server: ${usage.output}`)
          // `config.get` and the config capability, a different narrowed set.
          const host = yield* notre(clientHome, ['config', 'get', 'server.host', '--server', 'vps'])
          assert.isTrue(host.success, `config get --server: ${host.output}`)
          // A contributed read naming two operations, neither of them a secret.
          const shown = yield* notre(clientHome, ['threads', 'show', thread, '--server', 'vps'])
          assert.isTrue(shown.success, `threads show --server: ${shown.output}`)
          assert.include(shown.stdout, 'narrowed boot')
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
    // A rolldown build, then a server boot and five one-shot boots.
    240_000,
  )
})
