#!/usr/bin/env python3
"""Per-commit test-selection benchmark on the Linux host.

For one commit C of origin/main: record Vitest's per-file dependencies on C~1, check out C, plant one regression in a
line C changed, run the whole unit project for the ground truth (files that fail with the bug and pass without it), then
ask each selector which files to run. Usage: bench.py <key>  (keys in BUGS). Writes out/<key>/*.json.
"""
import json, os, subprocess, sys, time

HOME = os.path.expanduser("~/scratch/testsel-bench")
WT = os.environ.get("BENCH_WT") or os.path.join(HOME, "wt")
VITEST = os.path.join(WT, "node_modules/.bin/vitest")
ENV = dict(os.environ, CI="1", FORCE_COLOR="0", PATH=os.path.expanduser("~/.local/share/pnpm/bin") + ":" + os.environ["PATH"])

# key: (commit, kind, file, old, new)
BUGS = {
    "cli": ("c9cfbc4a", "CLI", "apps/cli/src/errors.ts", "error.hint ?? deniedHint", "deniedHint"),
    "kernel": ("e4254038", "kernel", "packages/kernel/src/boundary.ts", "hint: hintOf(encoded) ?? errorHints.failed(operation.id)", "hint: errorHints.failed(operation.id)"),
    "spaces": ("cadef73d", "plugin", "plugins/spaces/src/search.ts", "order: `(${perTerm.join(' + ')}) DESC, updated_at DESC`", "order: 'updated_at DESC'"),
    "fleet": ("5d1d83d8", "plugin", "plugins/fleet/src/coordinator.ts", "while (inFlight(session) > 0 && session.status === 'live')", "while (inFlight(session) > 1 && session.status === 'live')"),
    "web": ("1a407aca", "web", "apps/web/src/web/views/islands/triggers-component.ts", "model.pending === trigger.id || model.firesFor !== trigger.id", "model.pending === trigger.id"),
    "data": ("60ef781e", "data file", "apps/cli/artifacts/render-parity/plugins-revert-same.txt", "version 2 is already serving", "version 2 is already served"),
    "config": ("c829a699", "config", "tooling/quarantine/quarantine.json", '"entries": []', '"entries": [{"file": "apps/cli/test/headless.test.ts", "name": null, "owner": "", "since": "2026-10-01", "reason": "planted", "issue": "planted"}]'),
    "newfile": ("d8e7150a", "new file", "apps/web/src/web/ui/work-status.ts", "if (facts.state === 'paused') return 'paused'", "if (facts.state === 'paused') return 'waiting'"),
    "contracts": ("df670b44", "package", "packages/runtime-contracts/src/cli-settings.ts", "Schema.Record(Schema.String, Schema.NullOr(Schema.String))", "Schema.Record(Schema.String, Schema.String)"),
    "pluginhost": ("8c4ad3be", "package", "packages/plugin-host/src/plugin-host.ts", "if (Object.keys(files).length === 0)", "if (Object.keys(files).length === -1)"),
}


MODULE_GRAPH_WALKER = r"""// Static selection over @astahmer/module-graph, for the benchmark only: every unit test file is an entrypoint,
// workspace packages are followed, type-only edges are skipped, JSON and other non-code files are leaves.
// Usage: node mg-select.mjs <absolute root> '<{"tests": [...], "packages": [...]}>' <changed files...>
// Prints {"selected": [...], "ms", "modules", "unresolved"} on stdout.
import { createModuleGraph } from '@astahmer/module-graph'

const [root, inputJson, ...changed] = process.argv.slice(2)
const input = JSON.parse(inputJson)
const t0 = performance.now()
const unresolved = []
const report = console.error
console.error = (...parts) => unresolved.push(parts.join(' '))
const graph = await createModuleGraph(input.tests, {
  basePath: root,
  external: { include: input.packages },
  foreignModules: ['**/*.json', '**/*.css', '**/*.md', '**/*.txt', '**/*.png', '**/*.snap', '**/*.yaml', '**/*.yml', '**/*.html'],
})
console.error = report
const importers = new Map()
for (const [module, dependencies] of graph.graph)
  for (const dependency of dependencies) importers.set(dependency, [...(importers.get(dependency) ?? []), module])
const tests = new Set(input.tests)
const selected = new Set()
for (const file of changed) {
  const seen = new Set([file])
  const queue = [file]
  while (queue.length > 0) {
    const current = queue.pop()
    if (tests.has(current)) selected.add(current)
    for (const importer of importers.get(current) ?? []) {
      if (seen.has(importer)) continue
      seen.add(importer)
      queue.push(importer)
    }
  }
}
console.log(JSON.stringify({ selected: [...selected].sort(), ms: performance.now() - t0, modules: graph.graph.size, unresolved: unresolved.length }))
"""


def sh(args, **k):
    return subprocess.run(args, cwd=WT, env=ENV, text=True, capture_output=True, **k)


def timed(args, out_time):
    """Run under /usr/bin/time; returns (wall, user+sys, completed)."""
    t0 = time.time()
    p = subprocess.run(["/usr/bin/time", "-f", "%e %U %S", "-o", out_time, *args], cwd=WT, env=ENV, text=True, capture_output=True)
    wall = time.time() - t0
    try:
        e, u, s = open(out_time).read().split()[-3:]
        return float(e), float(u) + float(s), p
    except Exception:
        return wall, None, p


def vitest_run(files, out_json, out_time, extra=()):
    args = [VITEST, "run", "--project", "unit", "--reporter=json", f"--outputFile={out_json}", *extra, *files]
    return timed(args, out_time)


def results(path):
    """file -> (status, duration seconds) from a Vitest JSON report."""
    d = json.load(open(path))
    out = {}
    for t in d.get("testResults", []):
        name = os.path.relpath(t["name"], WT)
        dur = max(0, (t.get("endTime") or 0) - (t.get("startTime") or 0)) / 1000
        out[name] = (t["status"], dur)
    return out


def checkout(rev):
    sh(["git", "checkout", "-q", "-f", rev], check=True)
    sh(["git", "clean", "-fdq"], check=True)
    sh(["pnpm", "install", "--frozen-lockfile", "--offline", "--silent"])


def plant(bug, on=True):
    commit, kind, path, old, new = bug
    if not on:
        sh(["git", "checkout", "--", path], check=True)
        return
    full = os.path.join(WT, path)
    text = open(full).read()
    assert text.count(old) == 1, f"{path}: {old!r} found {text.count(old)} times"
    open(full, "w").write(text.replace(old, new))


def vitest_list(out_json, out_time, record):
    extra = ["--experimental.recordDependencies"] if record else []
    wall, cpu, p = timed([VITEST, "list", "--project", "unit", "--changed", "HEAD~1", "--filesOnly", f"--json={out_json}", *extra], out_time)
    try:
        files = sorted({os.path.relpath(x["file"], WT) for x in json.load(open(out_json))})
    except Exception as e:
        files = None
        print("list failed", record, p.stderr[-800:])
    return {"selected": files, "select_wall": wall, "select_cpu": cpu}


def main(key):
    bug = BUGS[key]
    commit = bug[0]
    out = os.path.join(HOME, "out", key)
    os.makedirs(out, exist_ok=True)
    o = lambda n: os.path.join(out, n)
    summary = {"key": key, "commit": commit, "kind": bug[1], "bug_file": bug[2]}

    # 1. the runtime record on the parent (Vitest's own experimental.recordDependencies), also the parent's baseline
    if not os.path.exists(o("base.json")):
        checkout(commit + "~1")
        vitest_run([], o("base.json"), o("base.time"), ["--experimental.recordDependencies"])
    summary["base_full"] = dict(zip(("wall", "user", "sys"), map(float, open(o("base.time")).read().split()[-3:])))

    # 2. the commit with the bug: full run, then the failing files once more without it
    checkout(commit)
    summary["changed"] = sh(["git", "diff", "--name-only", "HEAD~1", "HEAD"]).stdout.split()
    summary["added"] = sh(["git", "diff", "--name-only", "--diff-filter=A", "HEAD~1", "HEAD"]).stdout.split()
    plant(bug)
    if not os.path.exists(o("bug.json")):
        vitest_run([], o("bug.json"), o("bug.time"))
    summary["bug_full"] = dict(zip(("wall", "user", "sys"), map(float, open(o("bug.time")).read().split()[-3:])))
    bug_res = results(o("bug.json"))
    failing = sorted(f for f, (s, _) in bug_res.items() if s != "passed")
    # a file that failed only under the whole suite's load is not evidence: it must fail twice more alone with the bug
    for again in ("bug-again", "bug-again2", "bug-again3"):
        if failing:
            # a test may rewrite the file it compares (artifacts): plant the bug afresh before every rerun
            plant(bug, on=False)
            plant(bug)
            vitest_run(failing, o(again + ".json"), o(again + ".time"))
            failing = sorted(f for f, (s, _) in results(o(again + ".json")).items() if s != "passed")
    summary["failing_full_run"] = sorted(f for f, (s, _) in bug_res.items() if s != "passed")
    plant(bug, on=False)
    passing_without = list(failing)
    for nobug in ("nobug", "nobug2"):
        if passing_without:
            vitest_run(passing_without, o(nobug + ".json"), o(nobug + ".time"))
            passing_without = [f for f, (s, _) in results(o(nobug + ".json")).items() if s == "passed"]
    summary["failing_with_bug"] = failing
    summary["ground_truth"] = sorted(set(failing) & set(passing_without))
    plant(bug)

    # 3. selectors, on the tree with the bug; a rerun keeps the first pass's answers (its record is the parent's)
    if os.environ.get("GT_ONLY") and os.path.exists(o("summary.json")):
        old = json.load(open(o("summary.json")))
        for k in ("vitest_related", "vitest_record", "module_graph", "durations"):
            summary[k] = old[k]
        plant(bug, on=False)
        json.dump(summary, open(o("summary.json"), "w"), indent=1)
        print(key, "gt", len(summary["ground_truth"]), "failing", len(failing), flush=True)
        return
    summary["vitest_related"] = vitest_list(o("list-static.json"), o("list-static.time"), record=False)
    summary["vitest_record"] = vitest_list(o("list-record.json"), o("list-record.time"), record=True)
    changed_now = sh(["git", "diff", "--name-only", "HEAD~1"]).stdout.split()
    t0 = time.time()
    tests = [f for f in sh(["git", "ls-files", "*.test.ts", "*.test.tsx"]).stdout.split() if ".system.test." not in f]
    packages = []
    for manifest in sh(["git", "ls-files", "package.json", "*/package.json"]).stdout.split():
        name = json.load(open(os.path.join(WT, manifest))).get("name")
        if name:
            packages.append(name)
    graph_input = json.dumps({"tests": tests, "packages": packages})
    # the walker reads argv, which notrecode source may not (tooling/tree-rules/node-adapters.ts), so it lives
    # here as text and is written next to the installed module-graph on the bench host
    walker = os.path.join(HOME, "tools", "mg-select.mjs")
    open(walker, "w").write(MODULE_GRAPH_WALKER)
    p = subprocess.run(["node", walker, WT, graph_input, *changed_now], cwd=os.path.join(HOME, "tools"), text=True, capture_output=True)
    mg = json.loads(p.stdout)
    json.dump(mg, open(o("mg.json"), "w"))
    summary["module_graph"] = {"selected": mg["selected"], "select_wall": time.time() - t0, "unresolved": mg["unresolved"]}
    summary["durations"] = {f: d for f, (_, d) in bug_res.items()}
    plant(bug, on=False)
    json.dump(summary, open(o("summary.json"), "w"), indent=1)
    print(key, "gt", len(summary["ground_truth"]), "failing", len(failing), {k: len(summary[k]["selected"] or []) for k in ("vitest_related", "vitest_record", "module_graph")})


if __name__ == "__main__":
    for k in sys.argv[1:]:
        main(k)
