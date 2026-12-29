/** The steps a round scale may take, smallest first. */
const tickSteps = [5, 10, 20, 25, 50]
/** Most labels the axis draws: a phone's plot is 160 px high, and six labels still read there. */
const maxTicks = 6

/**
 * The cache hit chart's scale: where it starts and its round labels. Pure: the chart passes the values it draws. The labels
 * alone say where it starts (owner, 2026-12-29: "no need for the additional text").
 */
export class CacheScale {
  /**
   * Where the axis starts: a few points under the lowest drawn hit, in steps of five, so small differences read; never below
   * zero. `null` values (buckets too small to say) are not drawn and do not count.
   */
  static floor(values: ReadonlyArray<number | null>): number {
    const measured = values.flatMap(value => (value === null ? [] : [value]))
    if (measured.length === 0) return 0
    return Math.max(0, Math.floor((Math.min(...measured) - 1) / 5) * 5)
  }

  /**
   * The round values the axis labels, from `floor` up to `top`: the smallest step that gives at most six labels, so a floor of
   * 75 labels 75, 80, 85, 90, 95 and 100, and a floor of 0 labels every 20. Each label is a round number (never 81.25).
   */
  static ticks(floor: number, top = 100): ReadonlyArray<number> {
    const ticksAt = (step: number) => {
      const first = Math.ceil(floor / step) * step
      return Array.from({ length: Math.max(0, Math.floor((top - first) / step) + 1) }, (_, index) => first + index * step)
    }
    return ticksAt(tickSteps.find(step => ticksAt(step).length <= maxTicks) ?? 50)
  }
}
