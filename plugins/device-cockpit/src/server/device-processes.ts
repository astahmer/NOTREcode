/* oxlint-disable antislop/no-export-bag -- the process-table parser and the hub and helper identity checks are shared by the device hub and its tests; a namespace class would only wrap the table helpers. */
export interface ProcessRow {
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
  readonly started: string
  readonly command: string
}

export const parseProcessTable = (text: string): ReadonlyArray<ProcessRow> => {
  const rows: Array<ProcessRow> = []
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') {
      continue
    }
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/u.exec(line)
    if (match === null) {
      continue
    }
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      started: match[4] ?? '',
      command: match[5] ?? '',
    })
  }
  return rows
}

export interface ProcessIdentity {
  readonly pid: number
  readonly started: string
  readonly entryPath: string
  readonly stateMarker: string
}

export interface HelperIdentity {
  readonly hubRoot: string
  readonly realHubRoot?: string
  readonly hubStateDir: string
  readonly serveSimStateDir: string
}

const commandHasPath = (command: string, path: string): boolean => {
  const index = command.indexOf(path)
  if (index < 0) {
    return false
  }
  const before = index === 0 ? ' ' : command[index - 1]
  const after = command[index + path.length] ?? ' '
  return (
    (before === ' ' || before === '\t' || before === '=' || before === "'" || before === '"') &&
    (after === ' ' || after === '\t' || after === "'" || after === '"')
  )
}

const environmentHasMarker = (psEnvLine: string, key: string, value: string): boolean => {
  const marker = `${key}=${value}`
  const index = psEnvLine.indexOf(marker)
  if (index < 0) {
    return false
  }
  const after = psEnvLine[index + marker.length] ?? ' '
  return after === ' ' || after === '\t' || after === '\n' || after === '\r'
}

export const isOurHubProcess = (row: ProcessRow, psEnvLine: string, identity: ProcessIdentity): boolean =>
  row.pid === identity.pid &&
  row.started.trim() === identity.started.trim() &&
  commandHasPath(row.command, identity.entryPath) &&
  environmentHasMarker(psEnvLine, 'EXPO_DEVICE_HUB_STATE_DIR', identity.stateMarker)

const helperScriptPath = (hubRoot: string): string => `${hubRoot}/vendor/serve-sim/dist/serve-sim.js`

export const isOurHelperProcess = (row: ProcessRow, psEnvLine: string, identity: HelperIdentity): boolean =>
  (commandHasPath(row.command, helperScriptPath(identity.hubRoot)) ||
    (identity.realHubRoot !== undefined && commandHasPath(row.command, helperScriptPath(identity.realHubRoot)))) &&
  environmentHasMarker(psEnvLine, 'SERVE_SIM_STATE_DIR', identity.serveSimStateDir) &&
  environmentHasMarker(psEnvLine, 'EXPO_DEVICE_HUB_STATE_DIR', identity.hubStateDir)
