import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s code-intel rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'code.diagnostics',
    cli: { capabilities: ['tools', 'code-intel'], flags: { paths: 'file' }, positional: ['paths'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'diagnostics', lines: ['{file}:{line}:{col}\t{severity}\t{message}'] },
        '[[{diagnostics|count|map:0=1,*=|guard}{checked|count|unless:0|guard}no diagnostics in {checked|count} file(s).]]',
        { status: '{truncated|yes:more diagnostics than the cap; fix these first.}' },
        { each: 'unchecked', lines: [{ status: 'unchecked {file}: {reason}' }] },
      ],
    },
  },

  { _tag: 'Tool', operation: 'code.symbols' },

  { _tag: 'Tool', operation: 'code.renamePreview' },

  { _tag: 'Tool', operation: 'code.rename' },

  { _tag: 'Tool', operation: 'code.actions' },

  { _tag: 'Tool', operation: 'code.applyAction' },

  {
    _tag: 'Tool',
    operation: 'code.definition',
    cli: { capabilities: ['tools', 'code-intel'], flags: { path: 'file', timeoutMs: 'timeout-ms' } },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'locations', lines: ['{path}:{line}:{col}[[{external|yes:\t(external)}]]'] },
        { status: '[[{commitId|head:12} ({side})]][[{partial|yes: dependencies differ from the commit}]]' },
        { status: '{note}' },
        { status: '{hint}' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'code.references',
    cli: {
      capabilities: ['tools', 'code-intel'],
      flags: { path: 'file', timeoutMs: 'timeout-ms', includeDeclaration: 'include-declaration' },
    },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'files', lines: ['{path}[[{external|yes: (external)}]]', { each: 'references', lines: ['  {line}:{col}\t{preview}'] }] },
        { status: '[[{total} reference(s)]][[{truncated|yes:, cut at the limit; raise --limit to see more}]]' },
        { status: '[[{commitId|head:12} ({side})]][[{partial|yes: dependencies differ from the commit}]]' },
        { status: '{note}' },
        { status: '{hint}' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'code.hover',
    cli: { capabilities: ['tools', 'code-intel'], flags: { path: 'file', timeoutMs: 'timeout-ms' } },
    render: {
      _tag: 'Text',
      lines: ['{markdown}', { status: '[[{commitId|head:12} ({side})]]' }, { status: '{note}' }, { status: '{hint}' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'code.outline',
    cli: { capabilities: ['tools', 'code-intel'], flags: { path: 'file', timeoutMs: 'timeout-ms' } },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'symbols', lines: ['{line}\t{kind}\t{name}', { each: 'children', lines: ['{line}\t  {kind}\t{name}'] }] },
        { status: '[[{commitId|head:12} ({side})]]' },
        { status: '{note}' },
        { status: '{hint}' },
      ],
    },
  },
]
