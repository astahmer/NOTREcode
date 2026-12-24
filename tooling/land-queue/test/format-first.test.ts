import { describe } from '@effect/vitest'

import { stubParts } from './stub-parts.ts'

/** `format_line` in `land-git.sh`: the line's unformatted files are one commit before any step starts, and it never refuses a line. */
describe.concurrent('format first', () => {
  stubParts('./format-first-stub.sh', {
    'formats what a batch changed, and nothing else': { part: 'batch', checks: 4 },
    'commits nothing for a formatted line': { part: 'nothing', checks: 1 },
    'leaves the tree as staged when a file cannot be read': { part: 'broken', checks: 1 },
    'uses the oxfmt the install brings, or none': { part: 'install', checks: 3 },
    'runs before a re-gate plans': { part: 'regate', checks: 2 },
    'names the staged commit for the other lane': { part: 'staged', checks: 3 },
  })
})
