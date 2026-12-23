import json,sys,statistics as st
L=[json.loads(l) for l in open(sys.argv[1])]
for l in L:
    if 'round' not in l: print({k:v for k,v in l.items() if k!='detail'})
S=[l for l in L if 'round' in l]
def q(x,p):
    x=sorted(x);i=(len(x)-1)*p;a=int(i);return round(x[a]+(x[min(a+1,len(x)-1)]-x[a])*(i-a))
R={}
for l in S:R.setdefault(l['round'],{})[l['bundler']]=l
for name,rs in [('all',list(R.values()))]+[(k,[r for r in R.values() if r['vite']['kind']==k]) for k in('view','style','constant')]:
    v=[r['vite']['ms'] for r in rs];k=[r['rspack']['ms'] for r in rs];d=[a-b for a,b in zip(v,k)]
    print(name,len(rs),'vite',q(v,.5),q(v,.9),'rspack',q(k,.5),q(k,.9),'diff p50',q(d,.5),'min',min(d),'p10',q(d,.1),'max',max(d),'n>=1000',sum(x>=1000 for x in d))
print('load',min(l['load'] for l in S),q([l['load'] for l in S],.5),max(l['load'] for l in S))
print('ok',all(l['fresh'] and not l['stale'] and l['inScript'] and not l['errors'] for l in S),'rules eq',all(r['vite']['rules']==r['rspack']['rules'] for r in R.values()),'css eq',all(r['vite']['css']==r['rspack']['css'] for r in R.values()),'distinct',len({l['rules'] for l in S}))
