import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/**
 * What `voice.transcribe` offers each channel, as data: a CLI command, an MCP/agent tool and a palette action from the
 * same declaration.
 */
export const voiceExposureEntries = [
  {
    _tag: 'Tool',
    operation: 'voice.transcribe',
    title: 'Transcribe speech to text',
    readOnly: true,
    cli: { path: ['voice', 'transcribe'] },
    render: { _tag: 'Text', lines: ['{text}'] },
  },
] as const satisfies ReadonlyArray<Exposure>
