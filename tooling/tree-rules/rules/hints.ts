import { Audit } from '../../audit/rules.ts'
import { HandEdits } from '../../obvious/hints.ts'
import { treeRule } from '../rule.ts'

/** The plugin, package and CLI sources whose strings a person or an agent reads. */
const reads = (path: string) => /^(?:apps\/cli|packages\/[^/]+|plugins\/[^/]+)\/src\/.*\.ts$/u.test(path)

/** Strings that send a person to edit `config.json` or to paste a JSON object (golden rule 11). */
export const handEdits = treeRule({
  id: 'hand-edits',
  reads,
  scan: file => {
    const found = HandEdits.of(file)
    return found.length === 0 ? undefined : found
  },
})

/** Tagged errors that carry no `hint` and do not say why. */
export const errorHints = treeRule({
  id: 'error-hints',
  reads,
  scan: file => {
    if (!file.text.includes('TaggedError')) return undefined
    const found = Audit.analyzeFile(file)
      .findings.filter(finding => finding.rule === 'error-hint' && finding.severity === 'warn')
      .map(finding => `${finding.path}:${finding.line} ${finding.message}`)
    return found.length === 0 ? undefined : found
  },
})
