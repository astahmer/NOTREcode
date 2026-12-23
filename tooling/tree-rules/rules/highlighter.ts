import { treeRule } from '../rule.ts'

const highlighter = 'packages/web-plugin/src/highlight.ts'
const shiki = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](?:shiki|@shikijs)(?:\/[^'"]*)?['"]/u

/**
 * One syntax highlighter (golden rule 15): every view draws code through `Highlight` of `@notrecode/web-plugin`, the only
 * module that loads shiki, so the page ships one engine and one set of grammars.
 */
export const oneHighlighter = treeRule({
  id: 'one-highlighter',
  reads: path => /^(?:apps|packages|plugins)\/[^/]+\/src\/.*\.ts$/u.test(path) && path !== highlighter,
  scan: file => (shiki.test(file.text) ? [`${file.path} loads shiki itself`] : undefined),
})
