/** Which planted faults are live for this test file: `FINE_ONLY=<id>` one of them, else the row of `FINE_ACTIVE`. */
import fs from 'node:fs'
// oxlint-disable-next-line typescript/no-explicit-any -- the worker's own global
const worker = (globalThis as any).__vitest_worker__
const root = fs.realpathSync.native('.')
const file = String(worker.filepath).slice(root.length + 1)
const only = process.env['FINE_ONLY']
const table = process.env['FINE_ACTIVE']
const live = new Set<number>(only !== undefined ? only.split(',').map(Number) : table === undefined ? [] : (JSON.parse(fs.readFileSync(table, 'utf8'))[file] ?? []))
// oxlint-disable-next-line typescript/no-explicit-any -- read by the planted switches
;(globalThis as any).__fsOn = (id: number) => live.has(id)
