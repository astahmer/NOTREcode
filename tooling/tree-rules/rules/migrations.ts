import { heavyMigrations } from '../../migration-guard/scan.ts'
import { treeRule } from '../rule.ts'

/** Every migration that rewrites an existing table in one statement (`tooling/migration-guard/scan.ts`). */
export const migrations = treeRule({
  id: 'heavy-migrations',
  reads: path => /^(?:apps|packages|plugins)\/[^/]+\/src\/.*\.ts$/u.test(path) && !path.includes('/test/'),
  scan: file => {
    if (!/id:\s*'\d{3}-/u.test(file.text)) return undefined
    const found = heavyMigrations({ file: file.path, text: file.text })
    return found.length === 0 ? undefined : found
  },
})
