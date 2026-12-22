"""per_test_table.py per-test.json: seconds of test bodies a per-test choice keeps, in files the per-file choice keeps."""
import json,sys,collections
R=json.load(open(sys.argv[1])); K=[r for r in R if r['why']!='skipped']
print('files',len({r['file'] for r in R}),'file x landing the graph keeps',len(R),'after function level',len(K))
print('tests',sum(r['tests'] for r in K),'of',sum(r['of'] for r in K),'; body s',round(sum(r['ms'] for r in K)/1000),'of',round(sum(r['total'] for r in K)/1000))
print('whole file kept anyway',sum(r['tests']==r['of'] for r in K)); print(collections.Counter(r['why'] for r in K))
q=lambda v:(round(sorted(v)[len(v)//2],1),round(sorted(v)[int(len(v)*.9)],1)); T=collections.defaultdict(lambda:[0,0])
for r in K: T[r['tip']][0]+=r['ms']/1000; T[r['tip']][1]+=r['total']/1000
print('per landing, body s p50/p90: per file',q([v[1] for v in T.values()]),'per test',q([v[0] for v in T.values()]),'landings',len(T))
