/**
 * Quarter-octave duration buckets: bucket `b` holds the calls that took more than 2^((b-1)/4) and at most 2^(b/4)
 * microseconds, so a rank read from merged buckets overstates the call's own duration by less than a fifth.
 */
export class DurationBuckets {
  static readonly bucketOf = (micros: number) => (micros <= 1 ? 0 : Math.ceil(4 * Math.log2(micros)))

  /** The longest duration a bucket holds, in microseconds: what a rank read from buckets reports. */
  static readonly ceilingUs = (bucket: number) => Math.round(2 ** (bucket / 4))

  /** The nearest-rank duration at `rank` (1-based) of merged `[bucket, calls]` pairs, or null when they hold fewer calls. */
  static readonly rankedUs = (buckets: ReadonlyArray<readonly [number, number]>, rank: number) => {
    let seen = 0
    for (const [bucket, calls] of [...buckets].sort((left, right) => left[0] - right[0])) {
      seen += calls
      if (seen >= rank) return DurationBuckets.ceilingUs(bucket)
    }
    return null
  }
}
