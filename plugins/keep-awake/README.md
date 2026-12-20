# @notrecode/keep-awake

Keep a machine awake while notrecode works on it, locally or as a fleet worker's coordinator. One OS sleep assertion, held
while work is in flight, released when the last piece ends.

The motivating failure: a remote worker went to sleep mid-task, and a run that was minutes from finishing was cut
short. Nothing about the run was wrong; the machine simply stopped executing.

## What holds it

The plugin observes four operations, so it never changes what they do:

| Operation    | What the machine is doing                                             |
| ------------ | --------------------------------------------------------------------- |
| `runs.drive` | a durable run this process drives: an agent turn, a `notre serve` run |
| `fleet.run`  | a shell command on a fleet worker                                     |
| `fleet.exec` | a program streamed on a fleet worker                                  |
| `tests.run`  | a test run split across workers, and the shards it waits on           |

A call in flight is one holder. The count is a reference count: two runs at once hold one assertion, and the last
release gives it back. `plugins.builtin.keep-awake.config.watched` names another set (each entry an operation id and the
words the status shows).

Released when: the last piece of work ends, the plugin's generation unloads (its scope closes), or this process exits.
Every child watches notrecode's pid, so a `SIGKILL`ed notrecode cannot leave a machine awake.

## What it holds, per OS

| Platform | Command                                                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| macOS    | `caffeinate -i -w <pid>`, `-d` for the display when `keepDisplayAwake`, `-s` for system sleep on AC power when `systemSleepOnAc`                 |
| Linux    | `systemd-inhibit --what=idle:sleep --who=notrecode --why=<reason> --mode=block sh -c 'while kill -0 "$1"; do sleep 2; done' notrecode <pid>`     |
| Windows  | `powershell -NoProfile -NonInteractive -Command '<SetThreadExecutionState loop>'`, `ES_CONTINUOUS\|ES_SYSTEM_REQUIRED` (+ `ES_DISPLAY_REQUIRED`) |

`idle` already covers the display on Linux: the desktop session sees the inhibitor and stops dimming and blanking.
A platform with none of them (`kind: none`), or one whose tool is not installed, records the failure and the work
carries on: keeping a machine awake is best effort, never a reason to refuse work. It is never a warning a one-shot
command prints: `notre doctor` adds an `inhibitor` finding with the fix, `keepAwake.status` carries the same text, and the
log entry sits below the level a person sees.

## The status query

`keepAwake.status` (`notre keep-awake status`, the MCP tool and the palette) answers, on every channel:

```json
{
  "enabled": true,
  "inhibited": true,
  "inhibitor": "caffeinate",
  "keepDisplayAwake": false,
  "unavailable": null,
  "holders": [{ "key": "runs.drive:run-1", "label": "a run in flight", "operation": "runs.drive", "subject": "run-1", "since": 1795884155886 }]
}
```

`subject` is the run, worker or thread id from the call's input, and nothing else from that input: a fleet command's
text and a test run's paths never reach the status. `unavailable` says why the platform tool could not start, with the
fix to apply; `notre doctor` reports the same failure as its `inhibitor` finding.

`keepAwake.watch` pushes the same status once on subscribing, then each time work starts or ends or the hold is let go.
The status chip follows it instead of reading the status on every run event, so an idle page asks for nothing.

## Letting the machine sleep

`keepAwake.release` (`notre keep-awake release`, and "Let this Mac sleep" in the status chip's menu) releases the OS
assertion now while the work in flight keeps running, as Amphetamine's End Session does. The work that held it stays
released, a second start of the same run included; work that starts after the release holds the machine awake again. It
answers the status that follows, and calling it with nothing held changes nothing.

## Settings

`plugins.builtin.keep-awake.config` (installation or project layer), on by default:

1. `mode`: `auto` (default) holds only while the watched work runs, so a one-shot `notre threads list` holds nothing; `on`
   holds for the whole process (a machine left to serve); `off` never holds, while the status still reports what runs.
2. `keepDisplayAwake`: macOS `-d`, Windows `ES_DISPLAY_REQUIRED`. Default false.
3. `systemSleepOnAc`: macOS `-s` only, which macOS applies on AC power. Default false.
4. `watched`: the operation ids that mean "this machine is working", with their labels.
5. `commands`: the programs to run instead of the ones on PATH, by platform.

## Scope

The plugin covers work started through operations on a machine whose runtime loads it, which is `notre serve` and every
one-shot command that drives a run, a fleet command or a test run. A worker daemon (`notre worker join`) boots no plugins,
so it holds nothing itself yet; the coordinator that sends it work does, and a worker machine needs its own inhibitor
path in the fleet worker (see VISION 11.33, `missing:`).
