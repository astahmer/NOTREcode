import { attachmentReads, type AttachmentReads } from '@notrecode/web-plugin/attachment-reads'
import { Effect } from 'effect'

/**
 * The page half of `@notrecode/web-plugin/attachment-reads`: the artifacts and file-tool contracts the attachment cluster
 * calls, named once at boot. The panel moves into `plugins/threads`, and `artifacts → threads` (and `tools-core` through
 * `inbox`) is a workspace edge, so the panel may not name these modules itself; the page is an app and may.
 *
 * Both plugins' contracts load with the first attachment the page reads, stores or reveals, never with the boot: the
 * panel's attachment cluster was a lazy chunk of its own (`attachment-io.ts`), and its two contract modules were most of
 * what that chunk carried.
 */
const artifacts = () => Effect.promise(() => import('@notrecode/artifacts/contracts'))
const fileTools = () => Effect.promise(() => import('@notrecode/tools-core/contracts'))

const views: AttachmentReads = {
  get: (client, input) => Effect.flatMap(artifacts(), contracts => client.invoke(contracts.artifactsGet, input)),
  put: (client, input, options) => Effect.flatMap(artifacts(), contracts => client.invoke(contracts.artifactsPut, input, options)),
  putPart: (client, input, options) => Effect.flatMap(artifacts(), contracts => client.invoke(contracts.artifactsPutPart, input, options)),
  reveal: (client, id) => Effect.flatMap(artifacts(), contracts => Effect.asVoid(client.invoke(contracts.artifactsReveal, { id }))),
  readImage: (client, input) => Effect.flatMap(fileTools(), contracts => client.invoke(contracts.fsReadImage, input)),
  checkImages: (client, input) => Effect.flatMap(fileTools(), contracts => client.invoke(contracts.fsCheckImages, input)),
  copyNamed: (client, input) => Effect.flatMap(artifacts(), contracts => client.invoke(contracts.artifactsCopyNamed, input)),
}

/** Writes the page's views for every view that reads them; called once by the shell at boot (`page-registry.ts`). */
export const provideAttachmentReads = (): void => {
  attachmentReads.provide(views)
}
