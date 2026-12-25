import { stubRows } from './stub-part.ts'

/** What a host's own queue decides: whose turn it is, how many run together, and what a waiting run leaves behind. */
stubRows('the queue of one host', {
  once: 5,
  memory: 6,
  heavy: 3,
  outlives: 3,
  workers: 3,
  readings: 2,
  landing: 3,
  urgent: 3,
  short: 3,
  order: 4,
  limits: 6,
  live: 5,
  places: 2,
  restart: 2,
  batch: 1,
  full: 6,
  strangers: 2,
  limit: 4,
  'worker-limit': 10,
  looks: 4,
  notes: 5,
  turns: 9,
})
