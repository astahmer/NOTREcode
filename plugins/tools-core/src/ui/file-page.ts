import { Command, Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { startDownload } from '@notrecode/web-plugin/download'
import { describeError, explainError } from '@notrecode/web-plugin/errors'
import type { PageThemeHost } from '@notrecode/web-plugin/page-theme'
import { SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'
import { Effect, Layer, Match, Schema } from 'effect'
import { fsDownload, fsReadImage, fsReadText } from '../contracts.ts'
import { isHomeSecret, isSecretFile } from '../secret-files.ts'
import { FilesBeside } from './files-beside.ts'

/**
 * One file in a browser tab of its own. It is read as the Files panel reads it (`fs.readText`, `fs.readImage`), so only
 * from the thread's workspace and the folders its reads reach, on the real path. A page an agent wrote is untrusted: it is
 * drawn in the sandboxed frame (`SandboxedPage`), where its scripts run and reach neither the server, the network nor this page. The pictures and
 * styles in its own folder are read the same way and written into its text (`FilesBeside`).
 */

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/'
/** Whether a file holds a password or a key: by its name, or as part of a test home an agent ran in a scratch folder. */
const isSecret = (path: string) => isSecretFile(path) || (path.includes('/.tmp/') && isHomeSecret(path.slice(path.lastIndexOf('/.tmp/') + 6).split('/')))
const isPage = (path: string) => /\.html?$/iu.test(path)
const isPicture = (path: string) => /\.(?:png|jpe?g|webp|gif)$/iu.test(path)

/** What helps beside Copy path: read again, take the file as it is, open its folder to reads, or nothing. */
const Step = Schema.Literals(['retry', 'download', 'folder', 'none'])

/** The setting that opens another folder to reads, in Settings. */
const foldersSetting = '/?view=settings&settings=config:tools&configQ=tools.readRoots'

const MissingFile = Schema.Struct({ kind: Schema.Literals(['picture', 'style', 'other']), path: Schema.String, reason: Schema.String })

export const Shown = UiSchema.TaggedEnum({
  Loading: {},
  /** The page is read, and the files beside it are on their way. */
  Gathering: { source: Schema.String },
  /** `missing` is each file the page asked for and did not get, and why. */
  Page: { source: Schema.String, missing: Schema.Array(MissingFile) },
  Text: { text: Schema.String },
  Picture: { src: Schema.String },
  /** Why the file is not shown, in one line, the step that helps, and where the file really is ('' when the server does not say). */
  Refused: { reason: Schema.String, step: Step, real: Schema.String },
})

/** What a copy button copies: the file's whole path, or the folder to add to the setting. */
const Part = Schema.Literals(['path', 'folder'])

export const FilePageMessage = UiSchema.TaggedEnum({
  Read: { shown: Shown },
  PressedRetry: {},
  PressedDownload: {},
  Downloaded: { problem: Schema.String },
  PressedCopy: { text: Schema.String, part: Part },
  CopiedPath: { part: Part, copied: Schema.Boolean },
})

/** What helps for each refusal of the reads, which the page draws as a button; any other failure says its own next step. */
const steps = new Map<string, typeof Step.Type>([
  ['PathOutsideWorkspace', 'folder'],
  ['FileNotFound', 'retry'],
  ['NotAFile', 'retry'],
  ['BinaryFile', 'download'],
  ['FileTooLarge', 'download'],
])
export const refusal = (error: { readonly _tag: string; readonly real?: string | undefined }, path: string) => {
  const real = error.real ?? ''
  if (error._tag === 'PathOutsideWorkspace') {
    // Opening its folder would not open such a file, or should not. The name in the message can be a link to one.
    if (isSecret(path) || isSecret(real))
      return Shown.Refused({ reason: 'This file can hold a password or a key, so it is never shown here.', step: 'none', real })
    if (nameOf(real).startsWith('.')) return Shown.Refused({ reason: 'This is a hidden file of another folder, so it is not shown here.', step: 'none', real })
  }
  const step = steps.get(error._tag)
  return step === undefined
    ? Shown.Refused({ reason: describeError(error), step: 'retry', real })
    : Shown.Refused({ reason: explainError(error).said, step, real })
}

const target = { thread: Schema.String, path: Schema.String }
const inputOf = (args: { readonly thread: string; readonly path: string }) =>
  args.thread === '' ? { path: args.path } : { path: args.path, thread: args.thread }

export class ReadFile extends Command.Service<ReadFile>()('file-page/ReadFile', { args: target, success: FilePageMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return args =>
        Effect.gen(function* () {
          if (isPicture(args.path)) {
            const image = yield* client.invoke(fsReadImage, inputOf(args))

            return Shown.Picture({ src: `data:${image.mediaType};base64,${image.base64}` })
          }
          const { text } = yield* client.invoke(fsReadText, inputOf(args))

          if (!isPage(args.path)) return Shown.Text({ text })

          return FilesBeside.named(text) ? Shown.Gathering({ source: text }) : Shown.Page({ source: text, missing: [] })
        }).pipe(
          Effect.catch(error => Effect.succeed(refusal(error, args.path))),
          Effect.map(shown => FilePageMessage.Read({ shown })),
        )
    }),
  )
}

/** Reads the pictures and styles beside a page, each through the same checks as the page itself. */
export class GatherFiles extends Command.Service<GatherFiles>()('file-page/GatherFiles', {
  args: { ...target, source: Schema.String },
  success: FilePageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, path, source }) => {
        const beside = (relative: string) => inputOf({ thread, path: path.slice(0, path.lastIndexOf('/') + 1) + relative })
        const textOf = (relative: string) =>
          client.invoke(fsReadText, beside(relative)).pipe(
            Effect.map(file => file.text),
            Effect.mapError(error => refusal(error, relative).reason),
          )
        return FilesBeside.gather(source, {
          picture: relative =>
            /\.svg$/iu.test(relative)
              ? Effect.map(textOf(relative), text => `data:image/svg+xml,${encodeURIComponent(text)}`)
              : client.invoke(fsReadImage, beside(relative)).pipe(
                  Effect.map(image => `data:${image.mediaType};base64,${image.base64}`),
                  Effect.mapError(error => refusal(error, relative).reason),
                ),
          style: relative => (/\.css$/iu.test(relative) ? textOf(relative) : Effect.fail('This is not a style file.')),
        }).pipe(Effect.map(page => FilePageMessage.Read({ shown: Shown.Page({ source: page.source, missing: page.missing }) })))
      }
    }),
  )
}

export class SaveFile extends Command.Service<SaveFile>()('file-page/SaveFile', { args: target, success: FilePageMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return args =>
        client.invoke(fsDownload, inputOf(args)).pipe(
          Effect.flatMap(link => startDownload(link.url)),
          Effect.map(started => FilePageMessage.Downloaded({ problem: started ? '' : 'This file could not be downloaded.' })),
          Effect.catch(error => Effect.succeed(FilePageMessage.Downloaded({ problem: describeError(error) }))),
        )
    }),
  )
}

export class CopyPath extends Command.Service<CopyPath>()('file-page/CopyPath', { args: { text: Schema.String, part: Part }, success: FilePageMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text, part }: { readonly text: string; readonly part: typeof Part.Type }) =>
      Effect.map(copyText(text), copied => FilePageMessage.CopiedPath({ part, copied })),
    ),
  )
}

const styles = {
  // A page an agent wrote brings its own colours: it is drawn on the browser's plain light page, as when the file is opened.
  page: css.class({ position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column' }),
  missing: css.class({ flexShrink: 0, maxHeight: '50%', overflow: 'auto', paddingInline: 2, backgroundColor: 'bg', color: 'fg', fontSize: 'sm' }),
  missingLine: css.class({ minHeight: '44px', alignContent: 'center', cursor: 'pointer' }),
  missingList: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0, padding: 0, paddingBottom: 2, listStyle: 'none' }),
  missingPath: css.class({ color: 'fg-muted', fontFamily: 'mono', overflowWrap: 'anywhere', userSelect: 'text' }),
  frame: css.class({ flexGrow: 1, minHeight: 0, width: '100%', borderWidth: 0, colorScheme: 'light' }),
  scroll: css.class({ position: 'fixed', inset: 0, overflow: 'auto', backgroundColor: 'bg', color: 'fg' }),
  text: css.class({ margin: 0, padding: 2, fontFamily: 'mono', fontSize: 'sm', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  picture: css.class({ display: 'block', maxWidth: '100%', marginInline: 'auto' }),
  notice: css.class({
    position: 'fixed',
    inset: 0,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1.5,
    padding: 2,
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'md',
    textAlign: 'center',
  }),
  path: css.class({ maxWidth: '100%', color: 'fg-muted', fontFamily: 'mono', fontSize: 'sm', overflowWrap: 'anywhere', userSelect: 'text' }),
  steps: css.class({ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 1 }),
}

const FilePageDef = Html.component({
  name: 'FilePage',
  props: Schema.Struct(target),
  model: Schema.Struct({ ...target, shown: Shown, problem: Schema.String, copied: Schema.Literals(['', 'path', 'folder']) }),
  message: FilePageMessage,
})

export const FilePageNoDeps = FilePageDef.make({
  init: $ => $.set({ ...$.props, shown: Shown.Loading(), problem: '', copied: '' }).run(ReadFile.make($.props)),
  update: {
    Read: ($, { shown }) =>
      shown._tag === 'Gathering'
        ? $.evolve({ shown }).run(GatherFiles.make({ thread: $.model.thread, path: $.model.path, source: shown.source }))
        : $.evolve({ shown }),
    PressedRetry: $ => $.evolve({ shown: Shown.Loading(), problem: '' }).run(ReadFile.make({ thread: $.model.thread, path: $.model.path })),
    PressedDownload: $ => $.evolve({ problem: '' }).run(SaveFile.make({ thread: $.model.thread, path: $.model.path })),
    Downloaded: ($, { problem }) => $.evolve({ problem }),
    PressedCopy: ($, { text, part }) => $.evolve({ problem: '', copied: '' }).run(CopyPath.make({ text, part })),
    CopiedPath: ($, { part, copied }) =>
      $.evolve({ copied: copied ? part : '', problem: copied ? '' : `The browser did not allow the copy. Select the ${part} below.` }),
  },
  view: (h, model) => {
    const name = nameOf(model.path)
    const copy = (part: typeof Part.Type, text: string) =>
      h.button
        .attr('type', 'button')
        .class(buttonClasses.secondarySm)
        .on('click', FilePageMessage.PressedCopy({ text, part }))
        .children(model.copied === part ? 'Copied' : `Copy ${part}`)
    return Match.valueTags(model.shown, {
      Loading: () => h.div.class(styles.notice).attr('role', 'status').children(`Opening ${name}…`),
      Gathering: () => h.div.class(styles.notice).attr('role', 'status').children(`Opening ${name} with the files beside it…`),
      Page: ({ source, missing }) =>
        h.div.class(styles.page).children(
          missing.length > 0 &&
            h.details
              .class(styles.missing)
              .attr('data-file-page', 'missing')
              .children(
                h.summary.class(styles.missingLine).children(FilesBeside.missingLine(missing)),
                h.ul
                  .class(styles.missingList)
                  .children(...missing.map(file => h.li.children(h.div.class(styles.missingPath).children(file.path), h.div.children(file.reason)))),
              ),
          SandboxedPage.fileFrame(h, { label: name, source }).attr('data-file-page', 'page').class(styles.frame),
        ),
      Text: ({ text }) => h.div.class(styles.scroll).attr('data-file-page', 'text').children(h.pre.class(styles.text).children(text)),
      Picture: ({ src }) =>
        h.div.class(styles.scroll).attr('data-file-page', 'picture').children(h.img.class(styles.picture).attr('src', src).attr('alt', name)),
      Refused: ({ reason, step, real }) =>
        h.div
          .class(styles.notice)
          .attr('role', 'alert')
          .attr('data-file-page', 'refused')
          .children(
            h.div.children(model.problem === '' ? reason : model.problem),
            h.div
              .class(styles.path)
              .attr('data-file-page', 'path')
              .children(real || model.path),
            step === 'folder' &&
              h.div.children(`To open it here, add ${real === '' ? 'its' : 'this'} folder to Read roots in Settings, then load this page again.`),
            step === 'folder' && real !== '' && h.div.class(styles.path).attr('data-file-page', 'folder').children(folderOf(real)),
            h.div
              .class(styles.steps)
              .children(
                step === 'retry' &&
                  h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', FilePageMessage.PressedRetry()).children('Try again'),
                step === 'download' &&
                  h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', FilePageMessage.PressedDownload()).children('Download'),
                copy('path', real || model.path),
                step === 'folder' && real !== '' && copy('folder', folderOf(real)),
                step === 'folder' && h.a.attr('href', foldersSetting).class(buttonClasses.secondarySm).children('Open Read roots'),
              ),
          ),
    })
  },
})

const FilePage = FilePageNoDeps.pipe(Component.provide([ReadFile.layer, GatherFiles.layer, SaveFile.layer, CopyPath.layer]))

export const mountFilePage = (options: {
  readonly path: string
  readonly thread: string
  readonly container: HTMLElement
  readonly resources: Layer.Layer<KernelClient | PageThemeHost>
}) =>
  Effect.scoped(
    Layer.build(options.resources).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          document.title = nameOf(options.path)
        }),
      ),
      Effect.flatMap(context =>
        BrowserHost.mountEffect(FilePage, { path: options.path, thread: options.thread }, options.container).pipe(Effect.provide(context)),
      ),
      Effect.andThen(Effect.never),
    ),
  )
