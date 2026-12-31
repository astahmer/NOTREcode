import { describe } from '@effect/vitest'
import { stubParts } from '../../land-queue/test/stub-parts.ts'

/** `rerun-alone.ts` and the lander's `triage` against the fake fleet: the stub carries the cases and the fake `ssh`, `rsync` and `pnpm`. */
describe.concurrent('rerun-alone', () => {
  stubParts('../../land-shard/test/rerun-alone-stub.sh', {
    'reruns here, then on the least-loaded other host, and only what is still red': { part: 'alone', checks: 10 },
    'counts no host that is away or whose run died, and exits 75 when none completes a run': { part: 'hosts', checks: 4 },
    'asks elsewhere about a test this host skips': { part: 'skips', checks: 3 },
    "ships nothing into a shard's folder while the shards run": { part: 'shards', checks: 7 },
    'ends the run over there when its client is killed': { part: 'killed', checks: 3 },
    'triages a flake apart from a real red, and names where each reran': { part: 'triage', checks: 10 },
    'names setup-lander.ts when the config is missing': { part: 'config', checks: 3 },
  })
})
