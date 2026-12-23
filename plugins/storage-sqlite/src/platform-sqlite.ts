/**
 * The SQLite driver layers on their own, for the one kind of process that opens a database file itself: the backup plugin's
 * two children (`backup-main.ts`, `check-archive-main.ts`) snapshot and reread an installation's database, and need
 * `SqlitePlatform.node` without the plugin's whole registration surface. Declared in this package's `notrecode.extends`,
 * which is what makes it importable across a plugin boundary.
 */
export { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
