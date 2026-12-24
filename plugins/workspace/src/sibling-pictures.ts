import { contribute } from '@notrecode/kernel/contribution'
import { callerIsPerson, callerRootedAtOwner, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { invoke } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { fsCheckImages, fsReadImage, NotAnImage, workspaceRoot } from '@notrecode/tools-core/contracts'
import { insideRoot } from '@notrecode/tools-core/workspace'
import { Effect, type FileSystem, Option, type Path } from 'effect'
import type { WorkspaceStore } from './store.ts'

/**
 * The owner sees a picture any thread of the same project left in its workspace (owner, 2026-12-24): agents name each
 * other's screenshots by path, often under `.tmp/`, which the read roots keep closed for everyone. Only a person at the
 * owner's own session, only a folder this installation recorded as a thread's workspace of that project, only bytes that
 * are a picture. The path is followed through its links first and then read as the thread that holds it, so the file
 * tools' own checks run again there. Everyone else, and every other folder, keeps the refusal.
 */

/** How the base64 of each served type starts: an extension alone would let a renamed file through. */
const signatures = {
  'image/png': /^iVBORw0KGgo/u,
  'image/jpeg': /^\/9j\//u,
  'image/gif': /^R0lGOD/u,
  'image/webp': /^UklG.{8}RUJQ/u,
}

const envFile = /^\.env(?:\..*)?$/u

export const siblingPictures = (options: {
  readonly store: Pick<WorkspaceStore, 'find' | 'list'>
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
}) => {
  const { store, fs, path } = options

  /** The workspaces of the thread's project; none for a caller who is not the owner, or when the record cannot be read. */
  const siblingsOf = (named: string | undefined) =>
    Effect.gen(function* () {
      if (!(yield* callerIsPerson) || !(yield* callerRootedAtOwner)) return []
      const invocation = yield* CurrentInvocation
      const thread = invocation.scope.thread ?? named
      if (thread === undefined) return []
      const own = yield* store.find(thread)
      const project = Option.isSome(own)
        ? own.value.project
        : (yield* invoke(workspaceRoot, {}).pipe(withInvocation({ ...invocation, scope: { ...invocation.scope, thread } }))).root

      return yield* store.list(project)
    }).pipe(Effect.orElseSucceed(() => []))

  /** The sibling that really holds `input`, and the path as that sibling's thread names it. */
  const holderOf = (input: string, siblings: Effect.Success<ReturnType<typeof siblingsOf>>) =>
    Effect.gen(function* () {
      if (!path.isAbsolute(input)) return undefined
      const real = yield* fs.realPath(input)
      if (envFile.test(path.basename(real))) return undefined
      for (const sibling of siblings) {
        // A project can hold hundreds of workspaces: only one whose folder name is in the path is looked up on disk.
        if (!real.includes(`/${path.basename(sibling.path)}/`)) continue
        const root = yield* Effect.option(fs.realPath(sibling.path))
        const relative = Option.isNone(root) ? undefined : insideRoot(path, root.value, real)
        if (relative !== undefined) return { thread: sibling.thread, path: path.join(sibling.path, relative) }
      }

      return undefined
    }).pipe(Effect.orElseSucceed(() => undefined))

  const asThread =
    (thread: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.flatMap(CurrentInvocation, invocation => effect.pipe(withInvocation({ ...invocation, scope: { ...invocation.scope, thread } })))

  return [
    whenLoaded(
      contribute(fsReadImage).around({
        name: 'project-workspaces',
        wrap: next => input =>
          next(input).pipe(
            Effect.catchTag('PathOutsideWorkspace', refused =>
              Effect.gen(function* () {
                const holder = yield* holderOf(input.path, yield* siblingsOf(input.thread))
                if (holder === undefined) return yield* Effect.fail(refused)
                const image = yield* next({ path: holder.path, thread: holder.thread }).pipe(asThread(holder.thread))
                if (!signatures[image.mediaType].test(image.base64))
                  return yield* new NotAnImage({
                    path: input.path,
                    hint: 'Its name says picture, its content does not: only real pictures of another thread are shown.',
                  })

                return { ...image, path: input.path }
              }),
            ),
          ),
      }),
    ),
    whenLoaded(
      contribute(fsCheckImages).around({
        name: 'project-workspaces',
        wrap: next => input =>
          Effect.gen(function* () {
            const checked = yield* next(input)
            if (!checked.images.some(image => image.problem?._tag === 'PathOutsideWorkspace')) return checked
            const siblings = yield* siblingsOf(input.thread)
            if (siblings.length === 0) return checked
            const images = yield* Effect.forEach(checked.images, image =>
              Effect.gen(function* () {
                if (image.problem?._tag !== 'PathOutsideWorkspace') return image
                const holder = yield* holderOf(image.path, siblings)
                if (holder === undefined) return image
                const again = yield* next({ paths: [holder.path], thread: holder.thread }).pipe(asThread(holder.thread))

                return { path: image.path, problem: again.images[0]?.problem ?? null }
              }),
            )

            return { images }
          }),
      }),
    ),
  ]
}
