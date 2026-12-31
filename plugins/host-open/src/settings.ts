import { Schema } from 'effect'
import { EditorId } from './editors.ts'

/**
 * `host-open`'s settings (`plugins.builtin.host-open.config`). The editor is the one `machine.open` uses when the page's
 * split button is pressed; without it, the last editor opened is the preferred one.
 */
export const HostOpenOptions = Schema.Struct({
  editor: Schema.optionalKey(EditorId).annotate({
    description:
      'The editor the header’s Open button uses, by its id (`notre machine editors` lists them). Without it, the last editor opened is the preferred one.',
  }),
  /** Where macOS app bundles live, for a server whose PATH holds none. Default `/Applications` and `~/Applications`. */
  applicationsDirs: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description: 'macOS only: where app bundles are looked for, when their command-line tools are not on PATH. Default `/Applications` and `~/Applications`.',
  }),
  cacheMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3_600_000 }))).annotate({
    description: 'How long the detected editor list is reused. Default 60000 (a minute); 0 re-reads on every call.',
  }),
  linksInDefaultBrowser: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'In the installed web app, on the machine notrecode runs on: open a link in the default browser instead of the browser the app was installed from. Default true. An ordinary browser tab keeps its own links.',
      default: true,
    }),
  ),
  launchTimeoutMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 60_000 }))).annotate({
    description:
      'How long `machine.open` waits for the editor’s command to exit before treating it as started (JetBrains CLIs block until the window closes). Default 3000.',
  }),
})
export type HostOpenOptions = typeof HostOpenOptions.Type
