import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { microvmImageBuild, microvmProbe } from './contracts.ts'

/** Every channel: agent tool, MCP tool, `notre compute microvm probe` and a palette action. */
export const microvmExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: microvmProbe.id,
    render: {
      _tag: 'Table',
      columns: [
        { label: 'host', value: '{host}' },
        { label: 'via', value: '{transport}' },
        { label: 'reachable', value: '{reachable|map:true=yes,*=no}' },
        { label: 'os', value: '{os|default:-} {arch|default:}' },
        { label: 'kvm', value: '{kvm}' },
        { label: 'engine', value: '{engine|default:refuse}' },
        { label: 'isolation', value: '{isolation.kind|default:-}' },
        { label: 'fork', value: '{canFork|map:true=yes,*=no}' },
      ],
      empty: 'no microVM machine is configured; add one under compute-microvm.hosts',
    },
  },
  {
    _tag: 'Tool',
    operation: microvmImageBuild.id,
    render: {
      _tag: 'Text',
      lines: [
        'image {hash} on {host}: {cached|map:true=cached,*=built} ({sizeMb} MiB)',
        'path {path}',
        'sha256 {imageSha256}',
        'use it: set rootfsImage of machine {host} to {path}',
      ],
    },
  },
]
