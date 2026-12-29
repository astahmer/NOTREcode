import { deviceCockpitPluginName } from '../domain/device-cockpit-identity.ts'
import { agentIosHelperArtifact, agentIosHelperUrlSuffix, agentIosHelperVersion } from '../domain/agent-ios-helper.ts'

export const agentIosHelperRetryAdvice = 'Call device_open again to try a new download.'

export const generateAgentIosHelperGuard = (options: {
  readonly recordedSha256: string
  readonly receiptPath: string
  readonly refusalPath: string
}): string => {
  const recorded = options.recordedSha256.trim().toLowerCase()
  return [
    "import { createHash } from 'node:crypto'",
    "import { rmSync, writeFileSync } from 'node:fs'",
    `const VERSION = ${JSON.stringify(agentIosHelperVersion)}`,
    `const ARTIFACT = ${JSON.stringify(agentIosHelperArtifact)}`,
    `const URL_SUFFIX = ${JSON.stringify(agentIosHelperUrlSuffix)}`,
    `const RECORDED = ${JSON.stringify(recorded)}`,
    `const RECEIPT_PATH = ${JSON.stringify(options.receiptPath)}`,
    `const REFUSAL_PATH = ${JSON.stringify(options.refusalPath)}`,
    `const PRODUCT = ${JSON.stringify(deviceCockpitPluginName)}`,
    `const RETRY_ADVICE = ${JSON.stringify(agentIosHelperRetryAdvice)}`,
    'const mismatchMessage = (recorded, received) =>',
    "  `${PRODUCT} stopped the agent-device iOS helper download: its checksum changed (recorded ${recorded}, received ${received}). Nothing from the changed download was used. Check this computer's network connection; if the helper was deliberately updated, record the new checksum in the project. ${RETRY_ADVICE}`",
    'export const decideAgentIosHelperChecksum = (received, recorded) => {',
    '  const normalized = String(received).trim().toLowerCase()',
    '  if (!/^[a-f0-9]{64}$/.test(normalized)) {',
    "    return { kind: 'changed', message: `${PRODUCT} stopped the agent-device iOS helper download because its checksum could not be read. ${RETRY_ADVICE}` }",
    '  }',
    '  const expected = String(recorded).trim().toLowerCase()',
    "  return expected === normalized ? { kind: 'match' } : { kind: 'changed', message: mismatchMessage(expected, normalized) }",
    '}',
    'const originalFetch = globalThis.fetch',
    "if (typeof originalFetch === 'function') {",
    '  globalThis.fetch = async (input, init) => {',
    "    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && typeof input.url === 'string' ? input.url : ''",
    '    if (!url.endsWith(URL_SUFFIX)) return originalFetch(input, init)',
    '    const response = await originalFetch(input, init)',
    '    if (!response || !response.ok) throw new Error(RETRY_ADVICE)',
    "    let received = ''",
    '    try {',
    '      const bytes = new Uint8Array(await response.clone().arrayBuffer())',
    "      received = createHash('sha256').update(bytes).digest('hex')",
    '    } catch {',
    '      try { rmSync(RECEIPT_PATH, { force: true }) } catch {}',
    '    }',
    '    try {',
    String.raw`      writeFileSync(RECEIPT_PATH, JSON.stringify({ version: VERSION, artifact: ARTIFACT, sha256: received }) + '\n', { mode: 0o600 })`,
    '    } catch {}',
    '    const decision = decideAgentIosHelperChecksum(received, RECORDED)',
    "    if (decision.kind === 'changed') {",
    '      try { writeFileSync(REFUSAL_PATH, `${decision.message}\\n`, { mode: 0o600 }) } catch {}',
    '      process.stderr.write(`${decision.message}\\n`)',
    '      process.exit(1)',
    '    }',
    '    try { rmSync(REFUSAL_PATH, { force: true }) } catch {}',
    '    return response',
    '  }',
    '}',
    '',
  ].join('\n')
}

export const nodeOptionsWithIosHelperGuard = (existing: string | undefined, guardPath: string): string => {
  const option = `--import=${JSON.stringify(guardPath)}`
  if (existing === undefined || existing.trim() === '') {
    return option
  }
  if (existing.includes(guardPath)) {
    return existing
  }
  return `${existing} ${option}`
}
