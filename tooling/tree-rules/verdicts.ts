import { Array, Effect, Schema } from 'effect'
import { CompositionGuards } from '../composition/guards.ts'
import { Tree } from '../composition/tree.ts'
import { AllowedHints, HandEdits } from '../obvious/hints.ts'
import { AllowedCrossing, PluginImports } from '../plugin-boundaries/imports.ts'
import { PluginWorkspace } from '../plugin-boundaries/workspace.ts'
import type { TreeRule } from './rule.ts'
import { diskFloor, watchTail } from './rules/calls.ts'
import { clickable } from './rules/clickable.ts'
import { copy } from './rules/copy.ts'
import { oneHighlighter } from './rules/highlighter.ts'
import { errorHints, handEdits } from './rules/hints.ts'
import { glyphs } from './rules/glyphs.ts'
import { godPlugins } from './rules/god-plugins.ts'
import { imports } from './rules/imports.ts'
import { islandParams, sharedReaders } from './rules/island-params.ts'
import { migrations } from './rules/migrations.ts'
import { nodeImports } from './rules/node-imports.ts'
import { notices } from './rules/notices.ts'
import { oldProductName } from './rules/old-product-name.ts'
import { ownerNames } from './rules/owner-names.ts'
import { conflictMarkers, jjSpawns } from './rules/scripts.ts'
import { ownerVariable, serveOwner } from './rules/serve-owner.ts'
import { hoverRules, paneRecipes } from './rules/styles.ts'
import { urlState } from './rules/url-state.ts'
import { cssBindings, labels, nativeTitles } from './rules/web.ts'
import { TreeRules } from './tree.ts'
import { type Judged, lineVerdict, type Red, type TreeVerdict } from './verdict.ts'
import { compositionVerdicts } from './composition-verdicts.ts'
import { nameVerdict } from './name-verdict.ts'
import { nodeVerdicts } from './node-verdicts.ts'
import { pageVerdicts } from './page-verdicts.ts'

const readText = Effect.fn('tree verdict read')(function* (root: string, file: string) {
  const [read] = yield* Tree.read({ root, paths: [file] })

  return read?.text ?? ''
})

/** Text that is no label of the product: the file, and a part of the text that names it (`''` for the whole file). */
const authored: ReadonlyArray<readonly [string, string]> = [
  // A commit title a person wrote, in a fixture.
  ['plugins/workstream/ui/scenes.ts', 'Diffs: a folder tree or a flat list'],
  // What other products do, in their words.
  ['plugins/watchtower/src/catalog.ts', ''],
  // Prompts: a model outside this product knows what a conversation is, and nothing about a thread.
  ['plugins/agent-loop/src/compaction.ts', 'conversation'],
  ['plugins/agent-loop/src/history.ts', 'Summary of the earlier conversation'],
  ['plugins/agent-runtimes/src/history.ts', 'This conversation continues in a new'],
  ['plugins/share-links/src/plugin.ts', 'You write a short summary of a conversation'],
]

/** Each word the glossary bans, with the words to say instead: the **Say** column of every row that bans it. */
const glossaryOf = (principles: string): ReadonlyMap<string, string> => {
  const section = principles.split('### One word per concept')[1]?.split('\n## ')[0] ?? ''
  const rows = section.split('\n').filter(line => line.startsWith('|') && !line.startsWith('| --'))
  const glossary = new Map<string, string>()
  for (const row of rows.slice(1)) {
    const [, concept = '', say = '', never = ''] = row.split('|').map(cell => cell.trim())
    for (const [, word = ''] of never.matchAll(/`([^`]+)`/gu)) {
      const before = glossary.get(word)
      glossary.set(word, `${before === undefined ? '' : `${before}, or `}"${say}" (${concept})`)
    }
  }
  return glossary
}

/** What one label says wrong, or nothing: the banned word it holds and the words to say instead. */
const wordingOf = (glossary: ReadonlyMap<string, string>) => {
  const words = [...glossary.keys()].map(word => word.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
  // A word inside a CSS variable, a tag or a `{field}` of an output template is a name, not prose.
  const pattern = new RegExp(`(?<![\\w<-])(${words.join('|')})(?![\\w-])`, 'iu')

  return (label: string): string | undefined => {
    const word = pattern.exec(label.replaceAll(/`[^`]*`|\{[^{}]*\}/gu, ''))?.[1]
    return word === undefined ? undefined : `"${word}" in ${JSON.stringify(label.slice(0, 120))}: say ${glossary.get(word.toLowerCase()) ?? 'another word'}`
  }
}

/** The fewest files a rule must have read: a scan that reached nothing would pass whatever the tree holds. */
const floors: ReadonlyArray<readonly [Pick<TreeRule, 'id' | 'reads'>, number]> = [
  [imports, 3000],
  [labels, 1000],
  [islandParams, 1000],
  [cssBindings, 300],
  [nativeTitles, 300],
  [handEdits, 1000],
  [glyphs, 1000],
  [godPlugins, 1000],
  [hoverRules, 200],
  [migrations, 1000],
  [notices, 50],
  [oldProductName, 8000],
  [ownerNames, 1000],
  [paneRecipes, 1],
  [serveOwner, 100],
  [urlState, 200],
  [clickable, 200],
  [conflictMarkers, 300],
  [copy, 1000],
  [diskFloor, 1000],
  [jjSpawns, 1000],
  [nodeImports, 5000],
  [oneHighlighter, 3000],
  [watchTail, 200],
]

const reach: TreeVerdict = {
  id: 'reach',
  title: 'every rule reached the files it judges',
  judge: ({ tree }) =>
    Effect.sync(() => [
      ...tree.unreadable.map(file => ({ file, message: `${file} could not be read, so no rule judged it: restore its permissions` })),
      ...TreeRules.all.flatMap(rule => {
        const least = floors.find(([floored]) => floored.id === rule.id)?.[1] ?? 0
        const count = tree.readBy(rule).length
        return count > least ? [] : [{ file: 'tooling/tree-rules/tree.ts', message: `${rule.id} read ${count} file(s), expected more than ${least}` }]
      }),
    ]),
}

const vocabulary: TreeVerdict = {
  id: 'vocabulary',
  title: 'no label or description says a word PRINCIPLES.md bans',
  judge: Effect.fn('vocabulary judge')(function* ({ root, tree }) {
    const glossary = glossaryOf(yield* readText(root, 'PRINCIPLES.md'))
    const lost = ['conversation', 'diffs', 'change set'].filter(word => !glossary.has(word))
    if (!Array.isReadonlyArrayEmpty(lost)) return [{ file: 'PRINCIPLES.md', message: `the glossary table no longer parses: it lost ${lost.join(', ')}` }]
    const wrong = wordingOf(glossary)

    return [...tree.factsOf(labels)].flatMap(([file, found]) =>
      found.flatMap(label => {
        if (authored.some(([where, text]) => where === file && label.includes(text))) return []
        const message = wrong(label)
        return message === undefined ? [] : [{ file, message: `${message}. The words are in PRINCIPLES.md § One word per concept` }]
      }),
    )
  }),
}

const islandProvides: TreeVerdict = {
  id: islandParams.id,
  title: 'every provide of a params-reading layer in the repository builds per instance',
  judge: ({ tree }) =>
    Effect.sync(() =>
      sharedReaders(tree.factsOf(islandParams)).map(at => ({
        file: at.split(':')[0] ?? at,
        message: `${at}: pass { local: true } to this Component.provide call: its layers read the panel params`,
      })),
    ),
}

const allowedHintsFile = 'tooling/obvious/allow.json'

const hints: TreeVerdict = {
  id: handEdits.id,
  title: 'no hint sends a person to edit config.json or to paste a JSON object',
  judge: Effect.fn('hand edits judge')(function* ({ root, tree }) {
    const allow = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AllowedHints))(yield* readText(root, allowedHintsFile))
    const report = HandEdits.judge([...tree.factsOf(handEdits).values()].flat(), allow)

    return [
      ...report.violations.map(violation => ({ file: violation.path, message: `${violation.path}:${violation.line} [${violation.rule}] ${violation.text}` })),
      ...report.stale.map(entry => ({ file: allowedHintsFile, message: `stale entry, delete it: ${entry.path} ${entry.match}` })),
    ]
  }),
}

/** A test drives another plugin's real implementation on purpose: only the plugin's own code is judged. */
const crosses = (file: string) => /^plugins\/[^/]+\//u.test(file) && !file.split('/').includes('test')

const boundaries: TreeVerdict = {
  id: 'plugin-boundaries',
  title: 'the workspace has no new import of another plugin’s internals',
  judge: Effect.fn('plugin boundaries judge')(function* ({ root, tree }) {
    const AllowFile = Schema.fromJsonString(Schema.Array(AllowedCrossing))
    const allow = yield* Schema.decodeUnknownEffect(AllowFile)(yield* readText(root, 'tooling/plugin-boundaries/allow.json'))
    const packages = yield* PluginWorkspace.packages(root)
    const read = tree.readBy(imports).filter(crosses).length
    // A scan that read nothing would pass whichever way the plugins import each other: say what it covered.
    if (packages.length <= 40 || read <= 500)
      return [{ file: 'tooling/plugin-boundaries/workspace.ts', message: `the scan covered ${packages.length} plugin packages and ${read} sources` }]
    const files = [...tree.factsOf(imports)].filter(([file]) => crosses(file)).map(([path, found]) => ({ path, imports: found }))

    return PluginImports.cross({ files, plugins: packages })
      .filter(crossing => !PluginImports.allowed(crossing, allow))
      .map(crossing => ({
        file: crossing.from,
        message: `${PluginImports.describe(crossing)}: import another plugin through the specifiers its package exports`,
      }))
  }),
}

const grandfathered = 'tooling/migration-guard/heavy-migrations.allow.json'

const heavy: TreeVerdict = {
  id: migrations.id,
  title: 'every migration in the tree is light, or grandfathered as already applied',
  judge: Effect.fn('heavy migrations judge')(function* ({ root, tree }) {
    const AllowFile = Schema.fromJsonString(Schema.Array(Schema.String))
    const allowed = new Set(yield* Schema.decodeUnknownEffect(AllowFile)(yield* readText(root, grandfathered)))
    const found = [...tree.factsOf(migrations).values()].flat().map(({ file, id, reason }) => ({ file, reason, key: `${file}#${id}` }))
    const keys = new Set(found.map(({ key }) => key))

    return [
      ...found
        .filter(({ key }) => !allowed.has(key))
        .map(({ file, key, reason }) => ({
          file,
          message: `${key}: ${reason}. Rewrite an existing table with rewriteInBatches (@notrecode/storage), add instead of dropping or renaming, or mark a table that stays small with migration-guard-allow: <why>`,
        })),
      ...[...allowed].filter(key => !keys.has(key)).map(key => ({ file: grandfathered, message: `${key} is a migration the tree no longer flags: remove it` })),
    ]
  }),
}

/** The file a frozen key names: a module, or a package's manifest; the guard's frozen list when it names neither. */
const fileOf = (options: { readonly key: string; readonly fallback: string }): string => {
  const named = /^[\w.@-]+(?:\/[\w.@-]+)+/u.exec(options.key)?.[0]
  if (named === undefined) return options.fallback
  return /^(?:apps|packages|plugins)\/[^/]+$/u.test(named) ? `${named}/package.json` : named
}

const frozen = (guard: (typeof CompositionGuards.all)[number]): TreeVerdict => ({
  id: guard.id,
  title: `${guard.row}: ${guard.rule}`,
  judge: ({ root, tree }) =>
    Effect.map(CompositionGuards.judge({ root, tree: Effect.succeed(tree), guard }), verdict => {
      const list = `tooling/composition/test/${guard.id}.allow.json`
      return [
        ...verdict.grown.map(line => ({ file: fileOf({ key: line, fallback: list }), message: `${line}: ${guard.rule}` })),
        ...verdict.stale.map(line => ({ file: list, message: `${line} offends less now: shrink the list with \`${CompositionGuards.regenerate(guard)}\`` })),
      ]
    }),
})

const verdicts: ReadonlyArray<TreeVerdict> = [
  reach,
  vocabulary,
  lineVerdict(nativeTitles, 'uses data-tip, never a native title, inside the shell'),
  lineVerdict(
    cssBindings,
    'keeps style objects private to the view so the extractor emits their rules',
    'inline the style or keep it in a non-exported constant beside css.class or css',
  ),
  islandProvides,
  hints,
  lineVerdict(errorHints, 'every tagged error carries a hint, or says why it cannot'),
  boundaries,
  heavy,
  ...pageVerdicts,
  nameVerdict,
  lineVerdict(
    serveOwner,
    'every test file that spawns notre serve with a clean environment passes the test owner pid',
    `pass this process's own ${ownerVariable} (or '') in the spawn's env`,
  ),
  lineVerdict(
    copy,
    'names no id, config key or backtick in the copy about a view',
    'say what the person sees or can do, in their words, and keep the id, the config key and the backtick out of it',
  ),
  lineVerdict(
    clickable,
    'every clickable row or card is a link, a native control or a dismiss backdrop',
    'use Link.on from @notrecode/web-plugin/link, or a native button',
  ),
  lineVerdict(conflictMarkers, 'no Markdown file holds a conflict marker line', 'keep one side and delete the marker lines'),
  lineVerdict(
    diskFloor,
    'every fleet coordinator a test starts takes the test free-disk floor',
    'build it with makeTestCoordinator or hostedTestFleetPlugin from @notrecode/fleet/testing',
  ),
  lineVerdict(jjSpawns, 'every jj spawn in plugins and tooling passes --no-pager and --color=never', 'put --no-pager --color=never on its argv'),
  lineVerdict(watchTail, 'every messages.watch a view opens asks for a tail', 'pass a tail, the number of messages the view shows'),
  lineVerdict(oneHighlighter, 'shiki is imported by highlight.ts alone', 'draw code through Highlight from @notrecode/web-plugin/highlight'),
  ...nodeVerdicts,
  ...compositionVerdicts,
  ...CompositionGuards.all.map(frozen),
]

/** One verdict's reds. A judgement that cannot run (a missing or unreadable list) is a red of its own, never a pass. */
const redsOf = (verdict: TreeVerdict, options: Judged) =>
  verdict.judge(options).pipe(
    Effect.map(found => found.map((finding): Red => ({ rule: verdict.id, ...finding }))),
    Effect.catch(error =>
      Effect.succeed<ReadonlyArray<Red>>([{ rule: verdict.id, file: 'tooling/tree-rules/verdicts.ts', message: `could not judge: ${String(error)}` }]),
    ),
  )

/** Every judgement over one reading of the tree. */
export class TreeVerdicts {
  static readonly all = verdicts
  static readonly redsOf = redsOf
  static readonly glossaryOf = glossaryOf
  static readonly wordingOf = wordingOf
}
