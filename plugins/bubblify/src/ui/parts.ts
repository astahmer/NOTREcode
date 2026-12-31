import { KernelClient } from '@notrecode/web-plugin/client'
import { pagePanels } from '@notrecode/web-plugin/page-panels'
import { slotSource } from '@notrecode/web-plugin/page-sources'
import { Effect, Queue, Schema, Stream } from 'effect'

/**
 * What the bubblify plugin's three islands share: the bubbles (`bubbles.ts`, the one writer of the page's scoped
 * project), the project's apps (`apps.ts`, VP8's second column, desktop only) and the phone's chip (`chip.ts`).
 * Each is its own island in its own region, so each reads what it draws itself; only the bubbles write.
 */

export const KnownProject = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  position: Schema.NullOr(Schema.Int),
  /** Its picture as a `data:` URL, drawn instead of the initials (`projects.setImage`, or found in the folder). */
  image: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** `set` by a person (the menu offers Remove image), `detected` in the folder (only a setting disables it). */
  imageSource: Schema.optionalKey(Schema.NullOr(Schema.Literals(['set', 'detected']))),
})
export type KnownProject = typeof KnownProject.Type

const decodeProjects = Schema.decodeUnknownEffect(Schema.Struct({ projects: Schema.Array(KnownProject) }))

/** `projects.list` in the rail's order (Discord's: placed ones by position, then by name). */
const readProjects = Effect.gen(function* () {
  const client = yield* KernelClient
  const { projects } = yield* client.invokeById('projects.list', {}, { maxAge: 5_000 }).pipe(Effect.flatMap(decodeProjects))

  return projects.toSorted(
    (left, right) => (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER) || left.name.localeCompare(right.name),
  )
})

/** Why a read failed, in words a tip can show. */
const failureText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** A view that follows the project: what its button opens and shows (`icon`: the kind's mask class, as `pagePanels` lists it). */
export const FollowingView = Schema.Struct({ kind: Schema.String, title: Schema.String, icon: Schema.optionalKey(Schema.String) })
export type FollowingView = typeof FollowingView.Type

/** The page's views that declare they follow the project (`PanelKind.project: 'follows'`), in the registry's order. */
const followingViews = Effect.promise(() => pagePanels.views()).pipe(
  Effect.map(views =>
    views.flatMap((view): ReadonlyArray<FollowingView> =>
      view.project === 'follows' ? [{ kind: view.kind, title: view.title, ...(view.icon === undefined ? {} : { icon: view.icon }) }] : [],
    ),
  ),
)

/** Every registration change of the page's registry: a plugin's views arrive after the first frame. */
const registryChanges = Stream.callback<void>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => slotSource().subscribe(() => Queue.offerUnsafe(queue, undefined))),
    unsubscribe => Effect.sync(unsubscribe),
  ),
)

/** A project's name: the one `projects.list` gives, else the folder's last segment. */
const nameOf = (projects: ReadonlyArray<KnownProject>, path: string) => projects.find(project => project.path === path)?.name ?? path.split('/').at(-1) ?? path

/** The two letters a bubble draws: a name's first two letters, or the first letter of its first two words. */
const initialsOf = (name: string) => {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(word => word !== '')
  const letters = words.length > 1 ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}` : (words[0] ?? name).slice(0, 2)
  return letters.toUpperCase()
}

/** Where a part sits: the desktop rail (`compact`, the default) or the phone's drawer (`compact: 'false'`). */
const compactOf = (params: Readonly<Record<string, string>>) => params.compact !== 'false'

/** The parts' shared readers and words. */
export class ScopeParts {
  static readonly readProjects = readProjects
  static readonly failureText = failureText
  static readonly followingViews = followingViews
  static readonly registryChanges = registryChanges
  static readonly nameOf = nameOf
  static readonly initialsOf = initialsOf
  static readonly compactOf = compactOf
}
