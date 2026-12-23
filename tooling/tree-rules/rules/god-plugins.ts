import { GodPlugins } from '../../composition/god-plugins.ts'
import { treeRule } from '../rule.ts'

/** What each plugin source weighs: the lines and operations the god-plugin ranking sums per plugin, tests excluded. */
export const godPlugins = treeRule({
  id: 'god-plugins',
  reads: path => /^plugins\/[^/]+\/src\/(?!test\/).+\.ts$/u.test(path) && !path.endsWith('.test.ts'),
  scan: GodPlugins.weighFile,
})
