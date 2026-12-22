// The unit project as the repository runs it, with a recorder or the planted faults' switch in front:
// `vitest run --config verification/bench/fine-select/vitest.config.ts --project unit <files>`.
import base from '../../../vitest.config.ts'

const config = base as { test: { projects: Array<{ test: { name: string; setupFiles: Array<string>; maxWorkers: number } }> }; root?: string; cacheDir?: string }
const extra = [
  ...(process.env['FINE_ONLY'] === undefined && process.env['FINE_ACTIVE'] === undefined ? [] : ['./verification/bench/fine-select/mutant.setup.ts']),
  ...(process.env['FINE_OUT'] === undefined ? [] : ['./verification/bench/fine-select/record.setup.ts']),
]
config.root = process.cwd()
config.cacheDir = process.env['FINE_CACHE'] ?? 'node_modules/.vitest-fine'
for (const project of config.test.projects) {
  project.test.setupFiles = [...project.test.setupFiles, ...extra]
  if (process.env['FINE_WORKERS'] !== undefined) project.test.maxWorkers = Number(process.env['FINE_WORKERS'])
}
export default config
