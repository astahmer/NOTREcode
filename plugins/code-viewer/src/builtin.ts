import { Schema } from 'effect'

const PhoneBarItem = Schema.Literals(['files', 'outline', 'previous', 'next', 'definition', 'references', 'review'])

/** How long `viewer.open` waits for a new panel is fixed (`plugin.ts`); the highlighting cap, the phone bar and the
 * tap card are settings the viewer island reads through `config.get`. */
const CodeViewerOptions = Schema.Struct({
  /** Files over this many bytes show as plain text in the code viewer and the Review panel. Default 200000. */
  highlightMaxBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20_000_000 }))).annotate({
    description: 'Files over this many bytes show as plain text in the code viewer and the Review panel. Default 200000.',
  }),
  phoneBar: Schema.optionalKey(Schema.Array(PhoneBarItem).check(Schema.isMinLength(1), Schema.isMaxLength(6))).annotate({
    description:
      'The keys along the viewer’s bottom bar on a phone, in order: files, outline, previous, next, definition, references or review (1 to 6). Default files, outline, previous, next, review.',
  }),
  phoneTapCard: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'A tap on a name in the code on a phone opens its definition and references card. Default true.',
    default: true,
  }),
})

/**
 * The `code-viewer` built-in entry, as data (the runtime builds it with its own `builtin()`, `distribution-entries.ts`).
 * On by default: it spends nothing until a viewer panel opens, and its CodeMirror chunk loads only then. It does not
 * require the workspace plugin: a panel calls `vcs.*` by id, so with workspace off it opens and says what is missing
 * instead of switching workspace on in every profile that keeps it off.
 */
export const codeViewerBuiltin = {
  id: 'code-viewer',
  description: 'Read a thread’s changes, a revision, a range, a pull request or a file as code, with a filterable tree and go to definition.',
  enabledByDefault: true,
  config: CodeViewerOptions,
  manifest: {
    tags: ['ui', 'vcs'] as const,
    area: 'general' as const,
    name: 'Code viewer',
    capabilities: { operations: ['viewer.*'] },
  },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async () => {
    const { codeViewerPlugin } = await import('./index.ts')
    return [codeViewerPlugin()]
  },
}
