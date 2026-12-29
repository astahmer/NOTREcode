import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/**
 * What each operation offers every channel, as data: the generated `notre approved-command …` command with the flags its
 * Schema gives it, the agent tool, the palette row, and the text a result is printed as.
 */
export const approvedCommandExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'approvedCommand.restart',
    title: 'Restart a service after a fingerprint',
    readOnly: false,
    cli: { path: ['approved-command', 'restart'], positional: ['machine', 'service'] },
    render: { _tag: 'Text', lines: ['{message}', '[[exit {exitCode}]]', '[[{output}]]'] },
  },
  {
    _tag: 'Tool',
    operation: 'approvedCommand.pending',
    title: 'Requests waiting for a fingerprint',
    readOnly: true,
    cli: { path: ['approved-command', 'pending'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: ['{id}  {machine}  [[until {expiresAt|until}]]', '  asked by {askedBy.kind} {askedBy.id}: {reason.text}', '  {arguments|join: }'],
          empty: 'nothing is waiting for a fingerprint',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'approvedCommand.refuse',
    title: 'Refuse a waiting request',
    readOnly: false,
    cli: { path: ['approved-command', 'refuse'], positional: ['id'] },
    render: { _tag: 'Text', lines: ['{message}'] },
  },
  {
    _tag: 'Tool',
    operation: 'approvedCommand.status',
    title: 'What the approval setup is missing',
    readOnly: true,
    cli: { path: ['approved-command', 'status'] },
    render: {
      _tag: 'Text',
      lines: [
        'Mac: {mac|yes:yes}{mac|no:no}   window: {windowBuilt|yes:built}{windowBuilt|no:not built}   key: {keyMade|yes:made}{keyMade|no:not made}',
        { each: 'machines', lines: ['{machine}  ssh {ssh}'], empty: 'no machine is set up' },
        { each: 'missing', lines: ['{part}: {detail}', '  next: {next}'], empty: 'everything is ready' },
        'machines asked: {checked|yes:yes}{checked|no:no (not checked)}',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'approvedCommand.prepare',
    title: 'Set a machine up',
    readOnly: false,
    cli: { path: ['approved-command', 'prepare'], positional: ['machine', 'ssh'] },
    render: {
      _tag: 'Text',
      lines: [
        '{machine}  ssh {ssh}',
        'approver code: {approverCode}',
        'the files are in {folder}',
        '',
        'run this there as root:',
        '{install}',
        '',
        { each: 'next', lines: ['{@index}. {.}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'approvedCommand.addMachine',
    title: 'Pin a machine’s key in the window',
    readOnly: false,
    cli: { path: ['approved-command', 'add-machine'], positional: ['machine'] },
    render: { _tag: 'Text', lines: ['pinned {machine}', 'code: {code}', 'compare it with the installer’s machine-key line'] },
  },
  {
    _tag: 'Tool',
    operation: 'approvedCommand.remove',
    title: 'Forget a machine, or the whole setup',
    readOnly: false,
    cli: { path: ['approved-command', 'remove'], positional: ['machine'] },
    render: {
      _tag: 'Text',
      lines: ['{message}', { each: 'commands', lines: ['on {machine}: {command}'] }],
    },
  },
]
