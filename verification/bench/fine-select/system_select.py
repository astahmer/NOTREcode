"""Over the landings of --baseline: which recorded system files ran a module the landing changed. system_select.py REC BASELINE DURATIONS.tsv"""
import json,subprocess,sys
R={}
for l in open(sys.argv[1]):
    r=json.loads(l)
    if r['passed'] and not r['failed']: R[r['file']]=r
B=json.load(open(sys.argv[2])); D={}
for l in open(sys.argv[3]):
    f,v=l.rstrip().split('\t'); D[f]=sorted(map(int,v.split(',')))[len(v.split(','))//2]/1000
q=lambda v:(sorted(v)[len(v)//2],sorted(v)[int(len(v)*.9)])
rows=[]
for r in B['rows']:
    ch=set(subprocess.check_output(['git','diff','--name-only','--no-renames',r['base'],r['tip']],text=True).split())
    got=[f for f,x in R.items() if ch&set(x['modules']) or f in ch]
    rows.append((len(got),round(sum(D.get(f,0) for f in got)),len([p for p in ch if p.endswith('.ts') and '/src/' in p])))
print(len(R),'files,',round(sum(D.get(f,0) for f in R)),'s; per landing selected files p50/p90',q([x[0] for x in rows]),'seconds',q([x[1] for x in rows]),'none',sum(x[0]==0 for x in rows),'all',sum(x[0]==len(R) for x in rows),'of',len(rows))
print('modules per file',sorted(len(x['modules']) for x in R.values()),'child processes',sorted(x['children'] for x in R.values()),'raw MB',sorted(x['mb'] for x in R.values()))
