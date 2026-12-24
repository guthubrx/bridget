import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile, access } from 'node:fs/promises'
import { Store } from '../main/store.mjs'
import { Links, suggest, cleanUrl } from '../main/links.mjs'
import { enabled } from '../main/bridge.mjs'

test('huit combinaisons de liaisons et aucun appel pour les liaisons coupées',async t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/projet')
  const f=store.newThread(store.agent(p.id,{name:'Profil',kind:'local'}).id)
  store.draft(f.id,0,{text:'Conserver'})
  const calls=[]
  const links=new Links(store,async (file,args)=>{
    calls.push(file)
    if(file==='iris')return {ok:true,etat:'prête à vérifier',branche:'branche',tache:'T1'}
    if(args[0]==='brief')return {item:{id:'T1',titre:'Passage',resultat:'Une rampe'},project:'ville'}
    if(args[0]==='knowledge')return {project:'ville',items:[{titre:'Note',pieces:[{nom:'preuve',mediaId:'1'.repeat(64)}]}]}
    return {project:'ville',items:[{id:'T1',titre:'Passage'}]}
  })
  for(let n=0;n<8;n++){
    calls.length=0
    const settings={bridget:!!(n&1),kairn:!!(n&2),iris:!!(n&4)}
    const pr=store.editProject(p.id,{settings})
    assert.equal(enabled(store,pr,'bridget'),settings.bridget)
    if(settings.kairn){
      const linked=await links.link(f.id,'T1',true)
      assert.equal(linked.kairn.project,'ville')
      const detail=await links.context(f.id)
      assert.equal(detail.title,'Passage')
      assert.equal(detail.knowledge[0].pieces.length,1)
    }else await assert.rejects(links.context(f.id))
    if(settings.iris) assert.equal((await links.iris(p.id)).task,'T1')
    else await assert.rejects(links.iris(p.id))
    assert.equal(calls.includes('iris'),settings.iris)
    assert.equal(calls.includes('roadmap'),settings.kairn)
    assert.equal(store.getThread(f.id).draft.text,'Conserver')
  }
  assert.equal((await links.link(f.id,null)).kairn,null)
})
test('un rapprochement ne devient pas un lien sans validation',()=>{
  const choices=[{id:'a',title:'Créer la rampe côté est'},{id:'b',title:'Revoir les matériaux'}]
  assert.equal(suggest('contrôle de la rampe',choices)[0].id,'a')
  assert.deepEqual(suggest('autre travail',choices),[])
  assert.throws(()=>cleanUrl('javascript:alert(1)'))
  assert.throws(()=>cleanUrl('file:///etc/hosts'))
  assert.throws(()=>cleanUrl('https://user:code@invalid.example'))
  assert.throws(()=>cleanUrl('http://www.example.org/'))
  assert.ok(cleanUrl('http://127.0.0.1:8000'))
})
test('un service qui répond pour un autre projet ne change pas le rattachement',async()=>{
  const s=new Store(':memory:')
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{kairn:true,kairnProject:'ville'}})
  const f=s.newThread(s.agent(p.id,{name:'A',kind:'local'}).id)
  const links=new Links(s,async()=>({project:'autre',item:{id:'X',titre:'Autre'}}))
  await assert.rejects(links.link(f.id,'X'))
  assert.equal(s.getThread(f.id).kairn,null)
  s.close()
})

test('un changement de projet pendant la lecture empêche de rattacher le précédent',async t=>{
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{kairn:true,kairnProject:'ville'}})
  const f=s.newThread(s.agent(p.id,{name:'A',kind:'local'}).id)
  const links=new Links(s,async()=>{
    s.editProject(p.id,{settings:{kairn:true,kairnProject:'autre'}})
    return {project:'ville',item:{id:'X',titre:'Ancien'}}
  })
  await assert.rejects(links.link(f.id,'X',true),/changé/)
  assert.equal(s.getThread(f.id).kairn,null)
})

test('actualiser une ancienne fiche ne rétablit jamais le partage retiré entre-temps',async t=>{
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{kairn:true,kairnProject:'ville'}})
  const f=s.newThread(s.agent(p.id,{name:'A',kind:'local'}).id)
  const before={item:'X',project:'ville',title:'Ancien',share:true}
  s.editThread(f.id,{kairn:before})
  const links=new Links(s,async(_name,args)=>{
    if(args[0]==='brief')return {project:'ville',item:{id:'X',titre:'Nouveau'}}
    s.editThread(f.id,{kairn:{...before,share:false}})
    return {project:'ville',items:[]}
  })
  await links.context(f.id)
  assert.deepEqual(s.getThread(f.id).kairn,{...before,title:'Nouveau',share:false})
})

test('retirer le lien pendant la demande empêche le retour tardif des notes',async t=>{
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{kairn:true}})
  const f=s.newThread(s.agent(p.id,{name:'A',kind:'local'}).id)
  const before={item:'X',project:'ville',title:'Ancien',share:true}
  s.editThread(f.id,{kairn:before})
  const links=new Links(s,async(_name,args)=>{
    if(args[0]==='brief')return {project:'ville',item:{id:'X',titre:'Nouveau'}}
    await links.link(f.id,null)
    return {project:'ville',items:[{titre:'Ancienne note'}]}
  })
  await assert.rejects(links.context(f.id),/changé/)
  assert.equal(s.getThread(f.id).kairn,null)
})

test('un retrait annule aussi un rattachement pas encore confirmé',async t=>{
  const s=new Store(':memory:')
  t.after(()=>s.close())
  const p=s.project('/projet')
  s.editProject(p.id,{settings:{kairn:true}})
  const f=s.newThread(s.agent(p.id,{name:'A',kind:'local'}).id)
  const links=new Links(s,async()=>({project:'ville',item:{id:'X',titre:'Ancien'}}))
  const pending=links.link(f.id,'X',true)
  await links.link(f.id,null)
  await assert.rejects(pending,/changé/)
  assert.equal(s.getThread(f.id).kairn,null)
})

const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
const media=createHash('sha256').update(image).digest('hex')

function proofFixture(t,source) {
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const p=store.project('/projet')
  store.editProject(p.id,{settings:{kairn:true}})
  const f=store.newThread(store.agent(p.id,{name:'Profil',kind:'local'}).id)
  const pair={legende:'Tableau de contrôle',avantMediaId:'1'.repeat(64),apresMediaId:media,animeUrl:'https://example.invalid/interdit'}
  const links=new Links(store,async (file,args)=>{
    assert.equal(file,'roadmap')
    if(args[0]==='brief')return {project:'ville',item:{id:'T1',titre:'Passage',preuvesVisuelles:[pair]},
      briefing:{livrables:['Plan de la rampe','Relevé de contrôle']}}
    if(args[0]==='knowledge')return {project:'ville',items:[{titre:'Trace',visuels:[pair]}]}
    assert.equal(args[0],'source')
    assert.deepEqual(args.slice(-2),['--project','ville'])
    assert.equal(args[2],'--output')
    assert.match(args[3],/^\/.*bridget-piece-[a-zA-Z0-9]+\/source$/)
    return source(args,store,p)
  })
  return {store,p,f,links}
}

test('la tâche sépare les livrables attendus des images vérifiées, ouvertes à la demande',async t=>{
  let path
  const {p,f,links}=proofFixture(t,async args=>{
    path=args[3]
    await writeFile(path,image,{flag:'wx'})
    return {fichier:path,octets:image.length,mediaId:media}
  })
  await links.link(f.id,'T1')
  const data=await links.context(f.id)
  assert.deepEqual(data.deliverables,['Plan de la rampe','Relevé de contrôle'])
  assert.deepEqual(data.visuals,[{caption:'Tableau de contrôle',files:[
    {label:'Avant',media:'1'.repeat(64)},{label:'Après',media}]}])
  assert.deepEqual(data.knowledge[0].visuals,data.visuals)
  assert.equal(path,undefined)
  await assert.rejects(links.source(p.id,'autre',media))
  await assert.rejects(links.source(p.id,'ville','2'.repeat(64)))
  assert.equal(path,undefined)
  const after=await links.source(p.id,'ville',media)
  assert.equal(after.src,'data:image/png;base64,'+image.toString('base64'))
  await assert.rejects(access(path),e=>e.code==='ENOENT')
  await links.link(f.id,null)
  await assert.rejects(links.source(p.id,'ville',media))
})
test('un fichier différent de la preuve annoncée est écarté et retiré du dossier temporaire',async t=>{
  let path
  const {p,f,links}=proofFixture(t,async args=>{
    path=args[3]
    await writeFile(path,'données incorrectes',{flag:'wx'})
    return {fichier:path,octets:image.length,mediaId:media}
  })
  await links.link(f.id,'T1')
  await links.context(f.id)
  await assert.rejects(links.source(p.id,'ville',media),/pièce|image/i)
  assert.ok(path)
  await assert.rejects(access(path),e=>e.code==='ENOENT')
})
test('retirer le lien pendant la lecture de la preuve ne laisse ni fichier ni aperçu',async t=>{
  let path
  const {p,f,links}=proofFixture(t,async args=>{
    path=args[3]
    await writeFile(path,image,{flag:'wx'})
    await links.link(f.id,null)
    return {fichier:path,octets:image.length,mediaId:media}
  })
  await links.link(f.id,'T1')
  await links.context(f.id)
  await assert.rejects(links.source(p.id,'ville',media))
  assert.ok(path)
  await assert.rejects(access(path),e=>e.code==='ENOENT')
})
