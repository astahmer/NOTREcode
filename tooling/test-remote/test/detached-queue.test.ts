import { stubRows } from './stub-part.ts'

/** What a host's own queue decides: whose turn it is, how many run together, and what a waiting run leaves behind. */
stubRows('the queue of one host', {
  newer: 11,
  memory: 6,
  outlives: 3,
  once: 5,
  workers: 5,
  heavy: 3,
  order: 4,
  limits: 6,
  full: 6,
  live: 5,
  restart: 2,
  urgent: 3,
  batch: 1,
  places: 2,
  strangers: 2,
  landing: 3,
  looks: 4,
  short: 3,
  notes: 5,
  limit: 4,
  turns: 5,
  'worker-limit': 6,
})
