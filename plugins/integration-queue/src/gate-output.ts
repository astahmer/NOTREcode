import { Option } from 'effect'

/** The repair of generated files a running gate makes, in epoch seconds of its lander. */
interface GateRepair {
  readonly started: number
  readonly ended: Option.Option<number>
}

/** What a gate's output says while the gate still runs, read by the lane that waits for it and by `landq.sh status`. */
export class GateOutput {
  /** Whether this line ends one of a batch's gates (`LaneGate.finishedGates`). */
  static finishesGate(line: string) {
    return line.startsWith('BATCH_FAILED') || /^GATE_(?:RECORD|DONE) /u.test(line) || /^UNSTACKED \S+ red /u.test(line)
  }

  /** The repair the current gate started, none when it repaired nothing: a gate that ended takes its repair with it. */
  static repair(output: string): Option.Option<GateRepair> {
    let found = Option.none<GateRepair>()
    for (const line of output.split('\n')) {
      if (GateOutput.finishesGate(line)) found = Option.none()
      const [, word = '', started = '', ended = ''] = /^DERIVED_REPAIR (started|ended) (\d+)(?: (\d+))?/u.exec(line) ?? []
      if (word === 'started') found = Option.some({ started: Number(started), ended: Option.none() })
      // The follower looks twice a second: an end it saw after the gate's own last line is that gate's, not the next one's.
      if (word === 'ended') found = Option.map(found, open => ({ ...open, ended: Option.some(Number(ended)) }))
    }

    return found
  }

  /**
   * Bash for the loop that follows a detached gate: `repair_look` adds a line to the gate's output (`$b.out`) when the
   * gate starts to repair generated files, and one when it is done with that. The repair (`derived_fix` in land-git.sh)
   * writes no step file, so the lane read it as a gate whose steps had all ended and stopped it 158 s into its checks
   * (2026-12-24, seq 3723). It starts at the phase `triaged`, once `derived-regen.log` is there, and ends at `gates-end`,
   * or when the next gate empties the folder. A log older than `$b.pid` is the gate's before this one. A second follower
   * of the same gate adds no line twice.
   */
  static readonly repairLook = [
    'g=${b%-attach/*}; r=',
    'repair_phase() { v=; while read -r at name; do [ "$name" = "$1" ] && v=$at; done 2>/dev/null <"$g/phases.tsv"; echo "$v"; }',
    'repair_say() { grep -qxF "DERIVED_REPAIR $1" "$b.out" || echo "DERIVED_REPAIR $1" >>"$b.out"; }',
    'repair_end() { repair_say "ended $r $1 (generated files, $(($1 - r))s)"; }',
    'repair_look() { if [ ! -f "$g/derived-regen.log" ]; then [ -z "$r" ] || [ "$r" = done ] || repair_end "$(date +%s)"; r=; return; fi; [ "$r" != done ] || return; if [ -z "$r" ]; then [ ! "$b.pid" -nt "$g/derived-regen.log" ] || return; r=$(repair_phase triaged); [ -n "$r" ] || return; repair_say "started $r (generated files)"; fi; e=$(repair_phase gates-end); [ -z "$e" ] || { repair_end "$e"; r=done; }; }',
  ].join('; ')
}
