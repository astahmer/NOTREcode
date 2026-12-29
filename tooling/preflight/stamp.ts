import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { ChildProcess } from 'effect/process'
import { RemoteTestFailure } from '../test-remote/failure.ts'
import { preflightSteps } from './steps.ts'

/**
 * The stamp a green `node --run test:remote -- preflight` leaves: the line merged onto main@origin (the tree the landing
 * would test), main@origin at the time, a hash of the check plan and one of the toolchain, so the enqueue can tell a line
 * the fleet already checked from one it never saw. The stamp's shape and its reader belong to the queue
 * (`plugins/integration-queue/src/landing-preflight.ts`); this side measures what it binds, before the run, and hands it
 * to the queue's writer after.
 */

const command = 'node --run test:remote -- preflight'

const output = (input: { readonly root: string; readonly command: string; readonly args: ReadonlyArray<string>; readonly hint?: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const child = yield* ChildProcess.make(input.command, [...input.args], { cwd: input.root, stdin: 'ignore', stderr: 'inherit' })
      const text = yield* Stream.mkString(Stream.decodeText(child.stdout))
      const code = Number(yield* child.exitCode)
      if (code !== 0)
        return yield* new RemoteTestFailure({
          message: `\`${[input.command, ...input.args].join(' ')}\` exited ${code}`,
          hint: input.hint ?? 'Run the preflight from the root of a notrecode jj workspace whose main@origin is fetched (`jj git fetch`).',
        })

      return text.trim()
    }),
  )

const commitOf = (root: string, revision: string) =>
  output({ root, command: 'jj', args: ['--no-pager', '--color=never', 'log', '-r', revision, '--no-graph', '-T', 'commit_id'] })

/** The commit and tree `@` holds now, read through jj (which snapshots the working copy first) and git (which names the tree). */
const headOf = Effect.fn('preflight head')(function* (root: string) {
  const commit = yield* commitOf(root, '@')

  return { commit, tree: yield* output({ root, command: 'git', args: ['rev-parse', '--verify', `${commit}^{tree}`] }) }
})

/** The line merged onto main@origin, the tree the landing gate would test: `@`'s own tree when `@` sits on main. */
const merge = Effect.fn('preflight merge')(function* (root: string) {
  const head = yield* headOf(root)
  const base = yield* commitOf(root, 'main@origin')
  const child = yield* ChildProcess.make('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', base, head.commit], {
    cwd: root,
    stdin: 'ignore',
    stderr: 'inherit',
  })
  // The tree, then the paths in conflict: exit 1 says there are some.
  const [tree = '', ...conflicts] = (yield* Stream.mkString(Stream.decodeText(child.stdout))).split('\0').filter(Boolean)
  const code = Number(yield* child.exitCode)
  if (code !== 0)
    return yield* new RemoteTestFailure({
      message:
        code === 1
          ? `line ${head.commit.slice(0, 12)} conflicts with main@origin ${base.slice(0, 12)} in: ${conflicts.join(', ')}`
          : `git merge-tree exited ${String(code)}`,
      hint: `Rebase it (\`jj rebase -b @ -d main@origin\`), resolve the conflict, then run the same command again.`,
    })

  return { commit: head.commit, head: head.tree, base, tree }
}, Effect.scoped)

type Line = Effect.Success<ReturnType<typeof merge>>

/** What the stamp binds: the tree, main@origin, and a hash of the plan and of the toolchain. Kept across a run that ends elsewhere. */
export const Identity = Schema.Struct({
  head: Schema.String,
  tree: Schema.String,
  base: Schema.String,
  plan: Schema.String,
  toolchain: Schema.String,
})
export type Identity = typeof Identity.Type

/** What the stamp binds, read before the run so a working copy edited during it cannot borrow its verdict. */
const identify = Effect.fn('preflight identify')(function* (input: {
  readonly root: string
  readonly line: Line
  readonly plan: { readonly files: ReadonlyArray<string>; readonly guards: ReadonlyArray<string>; readonly steps: ReadonlyArray<string> }
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const text = (value: string) => digest.digestHex(Digest.sha256, new TextEncoder().encode(value))
  const file = (name: string) => fs.readFile(path.join(input.root, name)).pipe(Effect.flatMap(bytes => digest.digestHex(Digest.sha256, bytes)))
  const plan = { files: [...input.plan.files].sort(), guards: [...input.plan.guards].sort(), steps: input.plan.steps }
  const toolchain = [yield* file('pnpm-lock.yaml'), yield* file('.node-version'), yield* file('package.json')].join('\n')

  return {
    head: input.line.head,
    tree: input.line.tree,
    base: input.line.base,
    plan: yield* text(JSON.stringify(plan)),
    toolchain: yield* text(toolchain),
  }
})

/** The planned files the merged tree still has: main may have deleted one since the line forked. */
const present = Effect.fn('preflight files present')(function* (input: {
  readonly root: string
  readonly tree: string
  readonly files: ReadonlyArray<string>
}) {
  const listed = new Set((yield* output({ root: input.root, command: 'git', args: ['ls-tree', '-r', '--name-only', '-z', input.tree] })).split('\0'))

  return input.files.filter(file => listed.has(file))
})

/** Writes the stamp for a green run through the queue's writer. A main@origin that moved while it ran is the answer `movedTo`; a changed `@` fails. */
const write = Effect.fn('preflight stamp write')(function* (input: {
  readonly root: string
  readonly identity: Identity
  readonly steps: ReadonlyArray<string>
}) {
  const now = (yield* headOf(input.root)).tree
  if (now !== input.identity.head)
    return yield* new RemoteTestFailure({
      message: `the working copy changed while the preflight ran (tree ${input.identity.head.slice(0, 12)} → ${now.slice(0, 12)}): no stamp written`,
      hint: `Run \`${command}\` again on the tree you mean to queue.`,
    })
  const identity = input.identity
  const main = yield* commitOf(input.root, 'main@origin')
  if (main !== identity.base) return { movedTo: main, stamp: undefined }

  const stamp = yield* output({
    root: input.root,
    command: 'node',
    args: [
      'plugins/integration-queue/src/landing-preflight-main.ts',
      'write',
      '--root',
      input.root,
      '--tree',
      identity.tree,
      '--base',
      identity.base,
      '--plan',
      identity.plan,
      '--toolchain',
      identity.toolchain,
      '--steps',
      input.steps.join(','),
    ],
  })

  return { movedTo: undefined, stamp }
})

/** The static steps of the full preflight, for the plan its stamp names. */
const fullSteps = preflightSteps.map(step => step.name)

export const PreflightStamp = { fullSteps, merge, identify, present, write }
