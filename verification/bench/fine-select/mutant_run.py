"""mutrun.py active|pass1 SHARD N|top SHARD N|caught SHARD N|confirm : planted faults over the sample. Every row is appended to .fine/mr-*.jsonl"""
import json,os,subprocess,sys,time
M=json.load(open('.fine/mutants.json')); D=json.load(open('.fine/baseline.json'))['durations']
dur=lambda f:D.get(f) or 500
def run(name,files,env,flags=(),limit=150):
    if not files: return {}
    out=f'.fine/mr-{name}.json'
    if os.path.exists(out): os.remove(out)
    e={**os.environ,'NOTRECODE_HEAVY_QUEUE':'off','FINE_CACHE':f'node_modules/.vitest-fine-r{name}','FINE_WORKERS':os.environ.get('FINE_WORKERS','4'),**env}
    with open(f'.fine/mr-{name}.log','w') as log:
        try: subprocess.run(['nice','-n','10','node','node_modules/vitest/vitest.mjs','run','--config','verification/bench/fine-select/vitest.config.ts','--project','unit','--reporter=json','--outputFile='+out,*flags,*files],stdout=log,stderr=log,env=e,timeout=limit)
        except subprocess.TimeoutExpired: return None
    r=json.load(open(out)); cwd=os.getcwd()+'/'
    return {t['name'].replace(cwd,''):(t['status'],sum(a['status']=='passed' for a in t['assertionResults']),[a['fullName'][:120]+' :: '+(a['failureMessages'] or [''])[0][:160] for a in t['assertionResults'] if a['status']=='failed'][:2] or t.get('message','')[:200]) for t in r['testResults']}
def put(kind,row): open(f'.fine/mr-{kind}.jsonl','a').write(json.dumps(row)+'\n'); print(json.dumps(row)[:300],flush=True)
top=lambda m:m['op'].startswith('top-')
cmd=sys.argv[1]
table={}
for m in M:
    if top(m): continue
    for f in set(m['loaders'])-set(m['covered']): table.setdefault(f,[]).append(m['id'])
if cmd=='active':
    json.dump(table,open('.fine/active.json','w')); print('files with dropped faults',len(table),'pairs',sum(map(len,table.values())))
    print('pairs kept',sum(len(m['covered']) for m in M),'top',[m['id'] for m in M if top(m)])
if cmd=='pass1':
    i,n=int(sys.argv[2]),int(sys.argv[3]); files=sorted(table)[i::n]
    t=time.time(); r=run(f'p1-{i}',files,{'FINE_ACTIVE':'.fine/active.json'},limit=380)
    red={f:v for f,v in (r or {}).items() if v[0]!='passed'}
    put('p1',dict(shard=i,files=len(files),ran=len(r or {}),passed=sum(v[1] for v in (r or {}).values()),s=round(time.time()-t),red={f:[table[f],v[2]] for f,v in red.items()}))
if cmd=='ptop':
    # top-level faults: each file alone in its module registry, with every top-level fault it would be skipped for
    tt={}
    for m in M:
        if top(m):
            for f in set(m['loaders'])-set(m['covered']): tt.setdefault(f,[]).append(m['id'])
    i,n=int(sys.argv[2]),int(sys.argv[3]); load=[0]*n; mine=[]
    for f in sorted(tt,key=dur,reverse=True):
        k=load.index(min(load)); load[k]+=dur(f)
        if k==i: mine.append(f)
    json.dump(tt,open(f'.fine/active-top-{i}.json','w'))
    t=time.time(); r=run(f'pt-{i}',mine,{'FINE_ACTIVE':f'.fine/active-top-{i}.json'},['--isolate'],limit=560)
    if r is None: print('TIMED OUT'); sys.exit(3)
    put('ptop',dict(shard=i,files=len(mine),ran=len(r),passed=sum(v[1] for v in r.values()),s=round(time.time()-t),red={f:[tt[f],v[2]] for f,v in r.items() if v[0]!='passed'}))
if cmd in('gfn','gtop'):
    # what the graph alone would skip, functions apart from top-level code: each file with every fault it would be skipped for
    tt={}
    for m in M:
        if top(m)==(cmd=='gtop'):
            for f in set(m['loaders'])-set(m['static']): tt.setdefault(f,[]).append(m['id'])
    i,n=int(sys.argv[2]),int(sys.argv[3]); load=[0]*n; mine=[]
    for f in sorted(tt,key=dur,reverse=True):
        k=load.index(min(load)); load[k]+=dur(f)
        if k==i: mine.append(f)
    json.dump(tt,open(f'.fine/active-{cmd}-{i}.json','w'))
    t=time.time(); r=run(f'{cmd}-{i}',mine,{'FINE_ACTIVE':f'.fine/active-{cmd}-{i}.json'},['--isolate'] if cmd=='gtop' else [],limit=560)
    if r is None: print('TIMED OUT'); sys.exit(3)
    put(cmd,dict(shard=i,files=len(mine),ran=len(r),passed=sum(v[1] for v in r.values()),s=round(time.time()-t),red={f:[tt[f],v[2]] for f,v in r.items() if v[0]!='passed'}))
if cmd in('caught','top'):
    i,n=int(sys.argv[2]),int(sys.argv[3]); T0=time.time(); done={r['id'] for r in map(json.loads,open(f'.fine/mr-{cmd}.jsonl')) if not any(x[0]=='timeout' for x in r['red'])} if os.path.exists(f'.fine/mr-{cmd}.jsonl') else set()
    for m in [m for m in M if cmd=='caught' or top(m)][i::n]:
        if m['id'] in done: continue
        if time.time()-T0>470: print('stopped before the limit'); break
        near='/'.join(m['path'].split('/')[:2])+'/'; stem=os.path.basename(m['path']).split('.')[0]
        files=sorted(m['static'] if cmd=='caught' else set(m['loaders'])-set(m['covered']),key=lambda f:(f not in m['covered'],stem not in f,not f.startswith(near),dur(f)) if cmd=='caught' else dur(f))
        if cmd=='caught': files=files[:int(os.environ.get('CAUGHT_MAX','48'))]
        t=time.time(); found=[]; ran=0
        iso=['--isolate'] if top(m) else []
        for k in range(0,len(files),16):
            r=run(f'{cmd}-{i}',files[k:k+16],{'FINE_ONLY':str(m['id'])},iso,limit=120)
            if r is None: found.append(['timeout',files[k:k+16]]); break
            ran+=len(r); found+=[[f,v[2]] for f,v in r.items() if v[0]!='passed']
            if found and cmd=='caught': break
        put(cmd,dict(id=m['id'],op=m['op'],path=m['path'],line=m['line'],loaders=len(m['loaders']),static=len(m['static']),covered=len(m['covered']),ran=ran,s=round(time.time()-t),red=found[:6]))
if cmd=='confirm':
    # every red of pass 1, one fault at a time, and with none
    kind=sys.argv[2]; iso=['--isolate'] if kind in('ptop','gtop') else []
    done={json.loads(l)['file'] for l in open(f'.fine/mr-confirm-{kind}.jsonl')} if os.path.exists(f'.fine/mr-confirm-{kind}.jsonl') else set()
    for l in open(f'.fine/mr-{kind}.jsonl'):
        for f,(ids,_) in json.loads(l)['red'].items():
            if f in done: continue
            done.add(f)
            base=run('cf',[f],{'FINE_ONLY':'-1'},iso); bad=base is None or any(v[0]!='passed' for v in base.values())
            hits=[] if bad else [i for i in ids if (lambda r:r is None or any(v[0]!='passed' for v in r.values()))(run('cf',[f],{'FINE_ONLY':str(i)},iso))]
            put('confirm-'+kind,dict(file=f,redWithoutFault=bad,missed=hits))
if cmd=='check':
    # every red that caught a fault, rerun with no fault: a red there says nothing about the fault
    kind='check'; seen={json.loads(l)['file'] for l in open('.fine/mr-check.jsonl')} if os.path.exists('.fine/mr-check.jsonl') else set()
    fs=sorted({x[0] for l in open('.fine/mr-caught.jsonl') for x in json.loads(l)['red'] if x[0]!='timeout'}-seen)
    r=run('check',fs,{'FINE_ONLY':'-1'},['--isolate'],limit=560) or {}
    for f in fs: put('check',dict(file=f,red=r.get(f,('absent',))[0]!='passed',why=str(r.get(f))[:200]))
if cmd=='pairs':
    for a in sys.argv[2:]:
        i,f=a.split('=',1); got=[]
        for k in range(3):
            r=run('pairs',[f],{'FINE_ONLY':i},['--isolate'],limit=100); v=(r or {}).get(f)
            got.append('none' if v is None else 'pass' if v[0]=='passed' else 'timeout' if 'imed out' in str(v[2]) else 'red')
        put('pairs',dict(id=int(i),file=f,got=got))
