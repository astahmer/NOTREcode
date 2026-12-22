"""Which modules a system file's processes run, server children included: NODE_V8_COVERAGE is inherited by every child Node.
system_record.py SHARD N FILE... : appends to .fine/sys-rec.jsonl. A child killed with SIGKILL writes nothing; `spawned` counts what did write."""
import glob,json,os,shutil,subprocess,sys,time
i,n=int(sys.argv[1]),int(sys.argv[2]); root=os.path.realpath('.')
for f in sys.argv[3:][i::n]:
    d=f'{root}/.fine/v8-{i}'; shutil.rmtree(d,ignore_errors=True); os.makedirs(d)
    res=f'{d}.json'
    if os.path.exists(res): os.remove(res)
    t=time.time()
    with open(f'.fine/sysrec-{i}.log','a') as log:
        try: rc=subprocess.run(['nice','-n','10','node','node_modules/vitest/vitest.mjs','run','--project','system','--maxWorkers=1','--reporter=json','--outputFile='+res,f],stdout=log,stderr=log,timeout=150,env={**os.environ,'NODE_V8_COVERAGE':d,'NOTRECODE_HEAVY_QUEUE':'off'}).returncode
        except subprocess.TimeoutExpired: rc='timeout'
    s=round(time.time()-t,1); by={}; procs=0; children=0; size=0
    for p in glob.glob(d+'/coverage-*.json'):
        size+=os.path.getsize(p)
        try: rows=json.load(open(p))['result']
        except Exception: by.setdefault('?',set()).add('unreadable'); continue
        procs+=1; urls=[r for r in rows if r['url'].startswith(f'file://{root}/') and '/node_modules/' not in r['url']]
        child=not any('/node_modules/vitest/' in r['url'] for r in rows); children+=child
        for r in urls:
            m=r['url'][len(f'file://{root}/'):].split('?')[0]
            for fn in r['functions']:
                if fn['ranges'][0]['count']>0: by.setdefault(m,set()).add(f"{fn['ranges'][0]['startOffset']}-{fn['ranges'][0]['endOffset']}")
    tests=[a['status'] for x in json.load(open(res))['testResults'] for a in x['assertionResults']] if os.path.exists(res) else []
    row=dict(file=f,rc=rc,s=s,passed=tests.count('passed'),failed=tests.count('failed'),processes=procs,children=children,mb=round(size/1e6),modules={k:len(v) for k,v in by.items()})
    open('.fine/sys-rec.jsonl','a').write(json.dumps(row)+'\n'); print({**row,'modules':len(by)},flush=True)
    shutil.rmtree(d,ignore_errors=True)
