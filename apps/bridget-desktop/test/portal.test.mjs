import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { favorite,returnPath } from '../renderer/routes.mjs'
import { transform } from '../scripts/portal.mjs'

test('le retour d’identification propose la cible dans le Bureau sans action automatique',()=>{
  const source=readFileSync(new URL('../renderer/portal-entry.js',import.meta.url),'utf8')
  const origin='https://gestion.example.test'
  const url=new URL('/outils?view=energy&tab=limits#compte=studio%2Bdev%40example.test&moteur=codex&machine=berges&action=connecter',origin)
  const returned=new URL('/bureau/?view=energy&tab=limits'+url.hash,origin)
  function follow(hash,path=returned.pathname){
    const window={},location={pathname:path,search:returned.search,hash}
    let cleaned
    runInNewContext(source,{URLSearchParams,window,location,history:{replaceState:(_,__,value)=>{cleaned=value}}})
    if(path==='/bureau/')assert.equal(cleaned,'/bureau/'+limits)
    return window.bridgetAccountTarget
  }
  const limits=returned.search
  assert.deepEqual({...follow(returned.hash)},{email:'studio+dev@example.test',machine:'berges',engine:'codex',action:'connecter'})
  assert.equal(follow(returned.hash+'&machine=cartae'),undefined)
  assert.equal(follow(returned.hash.replace('action=connecter','action=logout')),undefined)
  assert.equal(follow(returned.hash,'/outils'),undefined)
  assert.equal(follow('#bt=jeton-fictif'),undefined)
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
  assert.equal(returnPath(new URLSearchParams('view=settings&tab=incidents&ticket=inc-12&token=secret')),'/bureau/?view=settings&tab=incidents&ticket=inc-12')
  assert.equal(read('view=graphs').tab,'missions')
  assert.deepEqual(read('view=energy&tab=efficiency&window=30'),{screen:'usage',tab:'efficiency',days:30})
  assert.equal(read('view=settings&sub=quotas').tool,'settings')
  assert.equal(read('task=abc-1').tool,'activity')
  assert.equal(read('graph=g1&step=2').tool,'activity')
  assert.equal(read('view=unknown'),null)
  assert.equal(read('view=constructor'),null)
  assert.equal(read('view=usage&window=40').days,7)
  const q=new URLSearchParams('task=id-1&url=https://autre&token=non&view=activity&k=1&step=3')
  assert.equal(returnPath(q),'/bureau/?view=activity&task=id-1&step=3')
  assert.equal(returnPath(new URLSearchParams('action=send&view=javascript:alert(1)')),'/bureau/')
  assert.equal(returnPath(new URLSearchParams('view=energy&window=90&tab=cost&token=non')),'/bureau/?view=energy&tab=cost&window=90')
  assert.doesNotMatch(returnPath(new URLSearchParams('view=settings&sub=//cible&redirect_uri=evil')),/cible|evil/)
})

test('la règle de façade est idempotente et réversible, sans toucher aux autres applications ou services',()=>{
  const base='autre.site {\n    redir /bureau /bureau/ 308\n}\nbridget.cartae.app {\n    import tailscale_seul\n    redir /bureau /bureau/ 308\n    handle /bureau/* {\n        reverse_proxy 127.0.0.1:9469\n    }\n    handle {\n        reverse_proxy 127.0.0.1:9468\n    }\n}\n'
  const updated=transform(base)
  assert.equal(transform(updated),updated)
  assert.equal(transform(updated,true),base)
  assert.match(updated,/method GET HEAD/)
  assert.ok(updated.includes("path / /index.html /outils /outils/ /bureau"))
  assert.match(updated,/not query token=/)
  assert.doesNotMatch(updated,/not query embed=/)
  assert.doesNotMatch(updated,/handle \/outils /)
  assert.equal(updated.split('autre.site')[1].split('bridget.cartae.app')[0],base.split('autre.site')[1].split('bridget.cartae.app')[0])
  assert.throws(()=>transform(base.replace('tailscale_seul','inconnu')))
  assert.throws(()=>transform(base+base))
  assert.throws(()=>transform(updated.replace('GET HEAD','POST'),true))
})

test('un lien autorisé conserve le fil et le poste sur le portail associé',()=>{
  const source=readFileSync(new URL('../renderer/portal-entry.js',import.meta.url),'utf8')
  const link='#fil=exemple-1&poste=atelier&message=231&vue=usage'
  for(const [hash,kept] of [[link,true],['#fil=liste',true],[link+'&poste=test',false],[link+'&bt=exemple',false],['#fil=test&compte=exemple',false]]){
    const window={},location={pathname:'/bureau/',search:'',hash}
    const history={replaceState(){location.hash=''}}
    runInNewContext(source,{URLSearchParams,window,history,location})
    assert.equal(location.hash,kept?hash:'')
    assert.equal(window.bridgetAccountTarget,undefined)
  }
})
