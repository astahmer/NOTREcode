import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { composerRequest } from '@notrecode/web-plugin/composer-requests'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { readSettings } from '@notrecode/web-plugin/setting-reads'
import { StripFold, type StripPlace } from '@notrecode/web-plugin/strip-fold'
import { Effect, Option, Schema, Stream } from 'effect'
import { projectsList } from '../projects-contracts.ts'

/** The value of each key, in the order asked; a server without the setting leaves its place empty. */
const settings = (keys: ReadonlyArray<string>) => readSettings(keys).pipe(Effect.orElseSucceed((): ReadonlyArray<Schema.Json | undefined> => []))

const projects = KernelClient.use(client => client.invoke(projectsList, {}, { maxAge: 5_000 })).pipe(Effect.map(answer => answer.projects))

const phoneHeaderKey = 'threads.phoneHeader'
const phoneHeaderOnce = settings([phoneHeaderKey]).pipe(Effect.map(([value]) => (value === 'project' || value === 'crumb' ? value : ('title' as const))))

const edgeBandsKey = 'threads.edgeBands'
const decodeEdgeBands = Schema.decodeUnknownOption(Schema.Array(Schema.String))
const edgeBandsOnce = settings([edgeBandsKey]).pipe(Effect.map(([value]) => Option.getOrElse(decodeEdgeBands(value), (): ReadonlyArray<string> => [])))

const ThreadFolder = Schema.Struct({ project: Schema.NullOr(Schema.String) })

/** What the new page's heading, a phone thread's header and the jump row read of the settings, apart from the panel that draws them. */
export const PageHeads = {
  /**
   * `threads.newPageHeading`, `threads.newPageTint` and the heading's question, mark and width: both off, and the
   * defaults, when the server cannot say.
   */
  newPageSettings: Stream.fromEffect(
    settings(['threads.newPageHeading', 'threads.newPageTint', 'threads.newPageQuestion', 'threads.newPageMark', 'threads.newPageWidth']).pipe(
      Effect.map(([heading, tint, question, mark, width]) => ({
        heading: heading === true,
        tint: tint === true,
        look: {
          question: typeof question === 'string' && question !== '' ? question : 'What should change',
          mark: mark !== false,
          width: typeof width === 'number' && width > 0 ? width : 0,
        },
      })),
    ),
  ),
  /** The projects' pictures by folder. A server that cannot say leaves every project its badge. */
  newPagePictures: Stream.fromEffect(projects.pipe(Effect.map(all => Object.fromEntries(all.map(project => [project.path, project.image]))))).pipe(
    Stream.catch(() => Stream.empty),
  ),
  /** `threads.phoneHeader`, read again as it changes. */
  phoneHeader: Stream.concat(
    Stream.fromEffect(phoneHeaderOnce),
    changeSignals({ settings: key => key === phoneHeaderKey, reloads: true }).pipe(Stream.mapEffect(() => phoneHeaderOnce)),
  ),
  /** `threads.edgeBands`, the bands that stand as buttons in the jump row, read again as it changes. */
  edgeBands: Stream.concat(
    Stream.fromEffect(edgeBandsOnce),
    changeSignals({ settings: key => key === edgeBandsKey, reloads: true }).pipe(Stream.mapEffect(() => edgeBandsOnce)),
  ),
  /** A press on one of those buttons: its strip opens in the Status of that panel and thread. */
  openStrip: (strip: string, place: StripPlace) => Effect.sync(() => StripFold.ask(strip, [place])),
  /**
   * The phone header's Back: the shell's own Back (`page.history.back`) when the page has a place behind it (the project's
   * page, the thread list, another thread); with none, as a thread opened from a link starts, the Threads place
   * (`page.panel.open`), where the phone bar's Threads item goes.
   */
  back: Effect.sync(() => {
    // `canGoBack` counts this app's own entries only; `history.length` also counts the page a shared link was opened from.
    const canStepBack = globalThis.navigation?.canGoBack ?? (globalThis.history?.length ?? 1) > 1
    composerRequest({
      _tag: 'RunPage',
      command: canStepBack ? { id: pageCommandId('history.back'), input: {} } : { id: pageCommandId('panel.open'), input: { kind: 'threads' } },
    })
  }),
  /**
   * The folder the open thread works in, with its picture. The view's own `project` is the folder a new thread will run
   * in, so an open thread's is read from the thread.
   */
  phoneProject: (thread: string) =>
    Stream.fromEffect(
      Effect.gen(function* () {
        const answer = yield* KernelClient.use(client => client.invokeById('threads.get', { thread }, { readOnly: true }))
        const project = (yield* Schema.decodeUnknownEffect(ThreadFolder)(answer)).project ?? ''
        if (project === '') return { thread, project, image: null }
        // A server that cannot list the projects leaves this one its badge.
        const image = yield* projects.pipe(
          Effect.map(all => all.find(each => each.path === project)?.image ?? null),
          Effect.orElseSucceed(() => null),
        )

        return { thread, project, image }
      }).pipe(Effect.orElseSucceed(() => ({ thread, project: '', image: null }))),
    ),
}
