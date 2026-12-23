import type { Layer } from 'effect'
import type { SqlClient } from 'effect/sql'

/** The database a runtime is about to open for writing. */
export interface FreshDatabaseRequest {
  readonly filename: string
  /** The ids of the plugins that will migrate it. */
  readonly plugins: ReadonlyArray<string>
  /** Those of `plugins` the runtime itself or an entry of this build's distribution brought. */
  readonly distributed: ReadonlyArray<string>
  /** Opens a SQLite file the way this request's own file is opened. */
  readonly open: (filename: string) => Layer.Layer<SqlClient.SqlClient, unknown>
}

/** How a runtime's SQLite database is opened; undefined opens the file directly. */
interface FreshDatabaseSeam {
  open: ((request: FreshDatabaseRequest) => Layer.Layer<SqlClient.SqlClient, unknown>) | undefined
}

/**
 * A seam for test runs. The repository's Vitest setup sets `open` so a home with no database yet starts from a migrated
 * copy (`database-template.ts`); nothing else sets it. This module imports types only, so setting the seam loads nothing.
 */
export const freshDatabase: FreshDatabaseSeam = { open: undefined }
