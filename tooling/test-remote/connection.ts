/** The calls of `host.sh` that stay open until a run starts, ends or their time is over. */
const staysOpen: ReadonlySet<string> = new Set(['wait', 'started'])

/**
 * How the test queue's client reaches a host. The first call opens the connection and the later ones of every workspace on
 * this machine go through it, so a call costs one round trip instead of a new handshake. The shared connection ends by
 * itself after ten idle minutes, and within 15 s when the network under it froze. A host takes ten sessions on one
 * connection (`MaxSessions`) and ssh opens another for each call past them, so the calls that stay open share a
 * connection of their own: on the same one they took every place, and each short call paid for a handshake.
 */
export const sshArgs = (sshTarget: string, command: string, connectSeconds: number, verb = ''): ReadonlyArray<string> => [
  '-T',
  ...[
    'BatchMode=yes',
    `ConnectTimeout=${String(connectSeconds)}`,
    'ForwardAgent=no',
    'ControlMaster=auto',
    'ControlPersist=600',
    `ControlPath=~/.ssh/notrecode-${staysOpen.has(verb) ? 'wait' : 'test'}-%C`,
    'ServerAliveInterval=5',
    'ServerAliveCountMax=3',
  ].flatMap(option => ['-o', option]),
  '--',
  sshTarget,
  command,
]
