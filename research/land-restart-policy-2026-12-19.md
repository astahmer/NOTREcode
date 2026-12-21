# When should the server take a land, and the page a new build? (2026-12-19)

An idle server switched on every land, so an open tab could reload while the person browsed; a busy one could run an
hour-old build. Owner: "megacook this". Decision row: "Taking a land without disturbing the person"
([plans/09-decisions.md](../plans/09-decisions.md)).

## Round 1: rephrased need, outside seats

The need, stated without our design: a long-lived local server follows main and can rebuild and hand over in 3-6 s;
some merges swap in process (extensions), some reach only the browser, some need a switch. The person reads long
transcripts, types, or is away; they want the newest build soon but never a page jump and no restart churn while agents
run. Seats: Claude Opus 5.5, GPT-6.3 Astra, DeepSeek V4.1 Flash (opencode-go; the free tier was spent, the paid one
answered).

| Seat  | Products                                                                 | Core land                                                                                   | Page                                                                                                                                | Idea                                                                   |
| ----- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Opus  | Erlang/OTP releases, Vercel skew protection, Slack/Figma/Linear, VS Code | 90 s after the newest land, 10 min minimum uptime, 20 min longest wait, jobs move at a step | swap views in place; reload a frame change only with no edited field, no dialog, 45 s idle, scrolled to the bottom; hidden: at once | boot the new client in a hidden frame and swap it in one frame         |
| Astra | NGINX worker handover, VS Code, Chrome deferred activation               | 90 s counted from the oldest waiting land, 5 min minimum uptime, 10 min longest wait        | a visible tab never reloads itself; hidden: after 5 min if nothing is lost; a frame change shows a reload action                    | agents get a fresher build than the person; keep the old protocol 24 h |
| Flash | Erlang/OTP, VS Code / Chrome, Kubernetes readiness, Discord/Slack        | 90 s window, 10 min minimum uptime, 45 min longest wait, a step boundary drains each job    | never reload while focused and typing; blur + 60 s idle, hidden > 2 min; a pending-update pill and Reload now                       | keep the old tab 30 s and scroll-sync the new one before the swap      |

| Source                          | What it does                                                         | Verdict                                                              |
| ------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Erlang/OTP release handling     | swaps changed modules in the running node; only some changes restart | adopt: a land is sorted by what it reaches (docs, plugin, web, core) |
| Kubernetes readiness rollouts   | the successor proves ready before traffic moves                      | already ours (handover)                                              |
| VS Code pending restart, Chrome | install now, activate later, never steal the person's focus          | adopt: a visible tab shows Reload to update, never reloads itself    |
| Vercel skew protection          | old tabs keep calling the previous build                             | defer: N-2 protocol support needs versioned handlers                 |
| All three seats                 | a 90 s window and a minimum uptime; never reload a tab mid-typing    | adopt                                                                |

## Decision

1. Docs, plans and tests restart nothing; plugin sources and the web UI are served in place by a `--hot` server; a core
   land restarts under `updates.batchSeconds` (wait after the newest land), `updates.minimumUptimeMinutes` and
   `coalesceMinutes`, counted from the oldest waiting land (Astra).
2. The owner's profile is the seat medians: coalesce, 90 s, 10 min, 20 min. Defaults for an installation that never set
   them: 5 min batch, 30 min minimum uptime, 60 min longest wait (`LandPolicy.pacing`); 0 turns a wait off.
3. The page: a tab in front of the person never reloads itself; a hidden or unfocused tab reloads after 60 s without
   input; a visible one shows Reload to update after 2 min.

Deferred (plans/31): idle mode never ending its wait while runs keep driving; the hidden-frame swap (Opus), the
fresher build for agents (Astra) and N-2 protocol support.
