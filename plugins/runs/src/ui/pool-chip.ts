import { pagePart } from '@notrecode/web-plugin/page-part'
import { statusRowsIsland } from '@notrecode/web-plugin/status-rows'
import { Stream } from 'effect'
import { runsStatusItem } from '../ui-metadata.ts'
import { bounds, PoolRange } from './pool-range.ts'

const Range = pagePart('RunningRange', () => import('./pool-control.ts').then(module => module.PoolControl))

export default statusRowsIsland(runsStatusItem, {
  idle: Stream.map(bounds, saved => (saved === null ? null : PoolRange.read(saved, null).idleLabel)),
  header: h => Range(h, { key: 'pool', props: {}, onEmit: () => undefined }),
})
