"""Approach (e): replay red gates in time order; when does the first red show, by order of the same selected files?
usage: order.py gates.jsonl-extract.json baseline.json"""
import collections, heapq, json, math, random, sys
gates = json.load(open(sys.argv[1])); D = json.load(open(sys.argv[2]))['durations']
WORKERS = 6
cost = lambda f: (D.get(f) or 1000) / 1000 + .3
def folders(p):
    parts = p.split('/')
    return {'/'.join(parts[:n]) for n in range(2, len(parts))} | {p}
def first(order, reds):
    """(seconds to the first red, seconds to the last red) with WORKERS taking the list in order; calculated."""
    heap = [0.0] * WORKERS; ends = []
    for f in order:
        at = heapq.heappop(heap) + cost(f); heapq.heappush(heap, at)
        if f in reds: ends.append(at)
    return min(ends), max(ends), max(heap)
ever = collections.Counter(); pair = collections.Counter(); seen_gate = 0
out = collections.defaultdict(list); positions = collections.defaultdict(list)
for gate in gates:
    reds = set(gate['fails']); sel = list(dict.fromkeys(gate['selected'])); changed = [c for c in gate['changed'] if c]
    for r in reds: 
        if r not in sel: sel.append(r)
    # Fifteen or more reds is a broken environment, not a regression.
    if changed and len(sel) > 10 and 0 < len(reds) < 15:
        near = set().union(*[folders(c) for c in changed]); stems = {c.split('/')[-1].split('.')[0] for c in changed}
        def score(f):
            s = 3.0 * (f in changed) + 1.0 * bool(folders(f) & near) + 2.0 * (f.split('/')[-1].split('.')[0] in stems)
            s += min(3, math.log1p(ever[f])) + min(3, 1.5 * math.log1p(sum(pair[(c, f)] for c in changed)))
            return s
        rnd = sel[:]; random.Random(1).shuffle(rnd)
        plans = {'random': rnd, 'longest first': sorted(sel, key=lambda f: -cost(f)), 'shortest first': sorted(sel, key=cost),
                 'near + history': sorted(sel, key=lambda f: -score(f)), 'near + history per second': sorted(sel, key=lambda f: -(score(f) + .05) / cost(f))}
        def nearness(f): return 3.0 * (f in changed) + 1.0 * bool(folders(f) & near) + 2.0 * (f.split('/')[-1].split('.')[0] in stems)
        longest = sorted(sel, key=lambda f: -cost(f))
        plans['near only, then longest'] = sorted(sel, key=lambda f: (-nearness(f), -cost(f)))
        for k in (12, 24, 48):
            head = sorted(sel, key=lambda f: -(score(f) + .05) / math.sqrt(cost(f)))[:k]; plans[f'best {k}, then longest'] = head + [f for f in longest if f not in head]
        for name, order in plans.items():
            out[name].append(first(order, reds)); positions[name].append(min(order.index(r) for r in reds) / len(order))
    for r in reds:
        ever[r] += 1
        for c in changed: pair[(c, r)] += 1
q = lambda v, p: sorted(v)[min(len(v) - 1, int(p * len(v)))]
print('red gates replayed', len(out['random']))
for name, v in out.items():
    a = [x[0] for x in v]; b = [x[1] for x in v]; w = [x[2] for x in v]
    print(f'{name:28} first red p50 {q(a,.5):6.1f}s p90 {q(a,.9):6.1f}s | last red p50 {q(b,.5):6.1f}s p90 {q(b,.9):6.1f}s | whole run p50 {q(w,.5):6.1f}s | place p50 {q(positions[name],.5):.2f}')
