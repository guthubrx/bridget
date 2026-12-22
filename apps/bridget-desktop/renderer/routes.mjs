// Ce format ne transporte qu'une destination de lecture. Il n'accepte ni
// adresse de retour, ni secret, ni nom de commande du service.
const names=new Map([
  ['activity','activity activite graphs graphes'],['energy','energy energie usage routage all accounts comptes quotas quota'],
  ['fleet','fleet machines cli flotte servers serveurs'],['actions','actions verify verifier'],
  ['settings','settings parametres updates'],['incidents','incidents mes-incidents'],['attention','attention']
].flatMap(([view,aliases])=>aliases.split(' ').map(a=>[a,view])))
const values=['sub','tab','section','layer','task','graph','step','ticket','q','window','theme','lang']
const ranges=[1,7,30,90]
function normalize(src){
  const q=new URLSearchParams()
  const key=(src.get('view')||'').trim().toLowerCase()
  if(names.has(key))q.set('view',names.get(key))
  if(/^machine:[a-z0-9._-]{1,80}$/i.test(key)){
    q.set('view','fleet')
    q.set('sub',src.get('view').trim().slice(8))
  }
  for(const name of values){
    const value=(src.get(name)||'').trim()
    if(!value)continue
    if(name==='window'&&!ranges.includes(Number(value)))continue
    if(name==='q'?/^[\p{L}\d _.-]{1,100}$/u.test(value):/^[a-z0-9_.:-]{1,128}$/i.test(value))q.set(name,value)
  }
  if(q.has('task')||q.has('graph')||!q.has('view')&&q.has('q'))q.set('view','activity')
  if(['accounts','comptes','quotas','quota'].includes(key)&&!q.has('tab'))q.set('tab','limits')
  if(key==='updates'&&!q.has('sub'))q.set('sub','updates')
  return q
}
export function favorite(src){
  const p=normalize(src),view=p.get('view'),tab=p.get('tab')
  const days=Number(p.get('window'))||7
  const special={screen:'tools',tool:view}
  if(view==='activity')return p.has('graph')||p.has('task')||p.has('q')?special:{screen:'activity',tab:'missions'}
  if(view==='fleet')return ['sub','layer','tab','section'].some(k=>p.has(k))?special:{screen:'activity',tab:'machines'}
  // L'ancien « Mes incidents » désigne les tickets de support du titulaire.
  // Les signalements techniques sont dans Activité et ont un autre périmètre.
  if(view==='incidents')return special
  if(view==='energy')return tab==='efficiency'||p.has('sub')?special:
    {screen:'usage',tab:['cost','limits'].includes(tab)?tab:'tokens',days}
  if(view==='settings'||view==='actions')return special
  if(view==='attention')return {screen:'attention'}
  return null
}
export function returnPath(src){
  const q=normalize(src)
  return '/bureau/'+(q.has('view')?'?'+q:'')
}
export function toolPath(src){
  const q=normalize(src)
  if(q.get('view')==='attention')q.set('view','actions')
  if(q.get('view')==='activity'&&(q.has('graph')||q.has('task')))q.set('embed','drawer')
  return '/outils'+(q.has('view')?'?'+q:'')
}

export function accountLoginUrl(origin,{engine,email,machine,action}){
  if(!['antigravity','claude','codex'].includes(engine)||!['connecter','changer'].includes(action)||
    typeof email!=='string'||email.length>254||!/^[a-z0-9.!#$%&'*+=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)||
    typeof machine!=='string'||!/^[a-z0-9._-]{1,80}$/i.test(machine))throw Error('Compte ou machine non identifié. Actualisez le relevé.')
  const url=new URL('/outils?view=energy&tab=limits',origin)
  if(url.protocol!=='https:'||url.origin!==origin)throw Error('Adresse de gestion indisponible.')
  url.hash=new URLSearchParams({compte:email,moteur:engine,machine,action}).toString()
  return url.href
}
