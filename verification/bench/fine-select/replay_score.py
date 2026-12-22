# order6's gates plus main's intervals (only reds that stayed): what new@600 and new@900 have that today@900 misses, and the reverse; test seconds saved.
import io,contextlib,datetime
buf=io.StringIO()
with contextlib.redirect_stdout(buf): exec(open('.tmp/speed/rp/order6.py').read())
stamp=lambda s:datetime.datetime.strptime(s,'%Y-%m-%d%H:%M:%S').timestamp()
M=[]; plain=[]
for r in sorted((r for r in R if r['kind']=='main'),key=lambda r:r['index']):
    p=P[r['index']]; stays=set(p['stays']); r['t']=stamp(p['t'].replace(' ','')); r['reds']=[x for x in r['reds'] if x['file'] in stays]
    who=('main',r['index']); P[r['index']]['members']=[str(who)]
    g=rows(r); g['past']=np.array([any(r["t"]-WEEK<t<r["t"]-MARGIN for t in hist.get(f[0],())) for f in r['files']],dtype=bool)
    plain.append(g)
    if g['Y'].sum()+len(g['free'])+len(g['out']): M.append(g)
sel={'today900':(today,900,False),'new900':(new,900,True),'new600':(new,600,True)}
import os
# scans that 90ffe76a31d (12-23) moved to the always-run tree-rules.test.ts: caught by every order from then on (TREE=1)
moved={l.split('\t')[-1].strip() for l in open('.tmp/speed/rp/moved-guards.txt')} if os.environ.get('TREE') else set()
def got(gs,n):
    k,b,gr=sel[n]; a={(g['gate'],f) for g in gs for f in caught(g,k(g),b,gr)[0]}
    return a|{(g['gate'],f) for g in gs for f in [g['F'][i][0] for i in np.where(g['Y']>0)[0]]+g['out'] if f in moved}
def spent(gs,n): k,b,gr=sel[n]; return np.array([caught(g,k(g),b,gr)[2]+g['cost'][(g['tier']<=1)&(g['slow']==0)].sum() for g in gs])
for name,gs,every in (('gates',G,allg),('main intervals',M,plain),('both',G+M,allg+plain)):
    total=sum(int(g['Y'].sum())+len(g['free'])+len(g['out']) for g in gs)
    print(f'\n== {name}: {len(every)} replayed, {len(gs)} with a new red, {total} reds')
    for n in sel:
        a=got(gs,n); s=spent(every,n); print(f"  {n:9} never flaky {sum(f not in flaky for _,f in a):4} listed {sum(f in flaky for _,f in a):4}; test s p50 {np.percentile(s,50):.0f} p90 {np.percentile(s,90):.0f}")
    d=spent(every,'today900')-spent(every,'new600'); print(f"  test s saved per run at new600: p50 {np.percentile(d,50):.0f} p90 {np.percentile(d,90):.0f} min {d.min():.0f} max {d.max():.0f}")
for n in ('new600','new900'):
    a,b=got(G+M,n),got(G+M,'today900')
    for title,s in ((f'only {n} catches',a-b),(f'only today900 catches, {n} misses',b-a)):
        for fl in (False,True):
            x=sorted(y for y in s if (y[1] in flaky)==fl); print(f"\n{title} ({'listed' if fl else 'never flaky'}): {len(x)}"); [print('  ',*y) for y in x]
