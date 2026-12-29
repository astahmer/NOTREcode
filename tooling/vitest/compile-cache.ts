import { beforeAll, expect } from '@effect/vitest'
import { inject } from 'vitest'
import type {} from './compile-cache-global.ts'

/** A test about the CLI's own compile cache: Node takes its directory from the variable before the CLI can name one. */
const measuresItself = /[/-]compile-cache\./u

/**
 * Every Node child a system test starts reads and fills one V8 compile cache for this checkout. A test gives its child a
 * scratch `NOTRECODE_HOME`, where the CLI keeps its own cache, so each start used to strip and compile every module and
 * throw the result away. Node checks an entry against the file's content, so an edited file is compiled again.
 *
 * Set per file, not in `vitest.config.ts`, because workers run several files in one process and a file `measuresItself`
 * matches must start without it.
 */
beforeAll(() => {
  if (measuresItself.test(expect.getState().testPath ?? '')) delete globalThis.process.env['NODE_COMPILE_CACHE']
  else globalThis.process.env['NODE_COMPILE_CACHE'] = inject('compileCache')
})
