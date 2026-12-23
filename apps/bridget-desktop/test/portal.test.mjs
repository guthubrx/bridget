import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { favorite,toolPath,returnPath,accountLoginUrl } from '../renderer/routes.mjs'
import { transform } from '../scripts/portal.mjs'

test('le retour d’identification préserve la connexion ciblée vers la console',()=>{
  const source=readFileSync(new URL('../renderer/portal-entry.js',import.meta.url),'utf8')
  const origin='https://gestion.example.test'
  const url=new URL(accountLoginUrl(origin,{engine:'codex',email:'studio+dev@example.test',machine:'berges',action:'connecter'}))
  const returned=new URL('/bureau/?view=energy&tab=limits'+url.hash,origin)
  function follow(hash,path=returned.pathname){
    let dest
    runInNewContext(source,{URLSearchParams,location:{pathname:path,search:returned.search,hash,replace:value=>{dest=value}}})
    return dest
  }
  assert.equal(follow(returned.hash),url.pathname+url.search+url.hash)
  assert.equal(follow(returned.hash+'&machine=cartae'),undefined)
  assert.equal(follow(returned.hash.replace('action=connecter','action=logout')),undefined)
  assert.equal(follow(returned.hash,'/outils'),undefined)
  assert.equal(follow('#bt=jeton-fictif'),'/outils'+returned.search+'#bt=jeton-fictif')
})

test('la connexion ouvre la console pour un seul compte et une seule machine',()=>{
  const origin='https://gestion.example.test'
  const target={engine:'codex',email:'studio+dev@example.test',machine:'berges',action:'connecter'}
  const url=new URL(accountLoginUrl(origin,target))
  assert.equal(url.origin,origin)
  assert.equal(url.pathname,'/outils')
  assert.equal(url.search,'?view=energy&tab=limits')
  assert.deepEqual(Object.fromEntries(new URLSearchParams(url.hash.slice(1))),{
    compte:target.email,moteur:'codex',machine:'berges',action:'connecter'})
  assert.throws(()=>accountLoginUrl(origin,{...target,machine:'berges&machine=cartae'}))
  assert.throws(()=>accountLoginUrl('http://gestion.example.test',target))
  assert.throws(()=>accountLoginUrl(origin,{...target,action:'logout_first'}))
})

test('les anciens favoris rejoignent la fonction demandée, sans accepter une cible externe',()=>{
  const read=q=>favorite(new URLSearchParams(q))
  for(const name of ['energy','usage','energie','all'])assert.equal(read('view='+name).tab,'tokens')
  assert.deepEqual(read('view=usage&tab=cost&window=30'),{screen:'usage',tab:'cost',days:30})
  assert.equal(read('view=energy&tab=limits').tab,'limits')
  assert.equal(read('view=accounts').tab,'limits')
  assert.equal(read('view=machines').tab,'machines')
  assert.equal(read('view=machine:poste').tool,'fleet')
  assert.equal(read('view=machines&layer=disk').tool,'fleet')
  assert.equal(read('view=verify').tool,'actions')
  for(const name of ['incidents','mes-incidents'])assert.equal(read('view='+name).tool,'incidents')
  assert.equal(read('view=fleet&section=atelier').tool,'fleet')
  assert.equal(toolPath(new URLSearchParams('view=settings&tab=incidents&ticket=inc-12&token=secret')),'/outils?view=settings&tab=incidents&ticket=inc-12')
  assert.equal(read('view=graphs').tab,'missions')
  assert.deepEqual(read('view=energy&tab=efficiency&window=30'),{screen:'usage',tab:'efficiency',days:30})
  assert.equal(read('view=settings&sub=quotas').tool,'settings')
  assert.equal(read('task=abc-1').tool,'activity')
  assert.equal(read('graph=g1&step=2').tool,'activity')
  assert.equal(read('view=unknown'),null)
  assert.equal(read('view=constructor'),null)
  assert.equal(read('view=usage&window=40').days,7)
  const q=new URLSearchParams('task=id-1&url=https://autre&token=non&view=activity&k=1&step=3')
  assert.equal(toolPath(q),'/outils?view=activity&task=id-1&step=3&embed=drawer')
  assert.equal(returnPath(q),'/bureau/?view=activity&task=id-1&step=3')
  assert.equal(returnPath(new URLSearchParams('action=send&view=javascript:alert(1)')),'/bureau/')
  assert.equal(returnPath(new URLSearchParams('view=energy&window=90&tab=cost&token=non')),'/bureau/?view=energy&tab=cost&window=90')
  assert.doesNotMatch(toolPath(new URLSearchParams('view=settings&sub=//cible&redirect_uri=evil')),/cible|evil/)
})

test('la règle de façade est idempotente et réversible, sans toucher aux autres applications ou services',()=>{
  const base='autre.site {\n    redir /bureau /bureau/ 308\n}\nbridget.cartae.app {\n    import tailscale_seul\n    redir /bureau /bureau/ 308\n    handle /bureau/* {\n        reverse_proxy 127.0.0.1:9469\n    }\n    handle {\n        reverse_proxy 127.0.0.1:9468\n    }\n}\n'
  const updated=transform(base)
  assert.equal(transform(updated),updated)
  assert.equal(transform(updated,true),base)
  assert.match(updated,/method GET HEAD/)
  assert.match(updated,/path \/\n/)
  assert.match(updated,/not query token=/)
  assert.match(updated,/not query embed=/)
  assert.match(updated,/handle \/outils /)
  assert.equal(updated.split('autre.site')[1].split('bridget.cartae.app')[0],base.split('autre.site')[1].split('bridget.cartae.app')[0])
  assert.throws(()=>transform(base.replace('tailscale_seul','inconnu')))
  assert.throws(()=>transform(base+base))
  assert.throws(()=>transform(updated.replace('GET HEAD','POST'),true))
})
