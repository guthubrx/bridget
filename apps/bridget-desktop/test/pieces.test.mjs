import {manualModel} from '../renderer/model-confirmation.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {readFileSync,mkdtempSync,rmSync,statSync,existsSync,writeFileSync,chmodSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {Actions} from '../main/actions.mjs'
import {localHost} from '../main/bridge.mjs'
import {Workspace} from '../main/workspace.mjs'
import {Store} from '../main/store.mjs'
import {join} from 'node:path'
import {PieceUploads} from '../main/piece-uploads.mjs'
import {partSize,storedLimit,downloadSize} from '../renderer/piece-limits.mjs'
import {stations} from './stations.mjs'

const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
function fragments(bytes){
  const transfer=randomUUID(),digest=sha(bytes)
  return at=>({transfer,name:'Aperçu.png',digest,total:bytes.length,at,data:bytes.subarray(at,at+partSize).toString('base64')})
}
test('les morceaux restent liés au même appareil, projet et fichier sans valider une pièce altérée',async t=>{
  const uploads=new PieceUploads()
  t.after(()=>uploads.close())
  const bytes=Buffer.alloc(partSize+7,93)
  const part=fragments(bytes)
  const put=(q,device='portable',p='projet')=>uploads.receive(device,p,q,(_name,data)=>sha(data))
  const first=part(0),last=part(partSize)
  assert.throws(()=>put(last),/interrompu/)
  assert.throws(()=>put({...first,total:storedLimit+1}),/32 Mio/)
  assert.throws(()=>put({...first,name:'../fichier.png'}),/Nom/)
  assert.deepEqual(put(first),{offset:partSize})
  assert.throws(()=>put(first),/interrompu/)
  assert.throws(()=>put(last,'autre'),/interrompu/)
  assert.throws(()=>put(last,'portable','autre'),/interrompu/)
  assert.throws(()=>put({...last,name:'Autre.png'}),/interrompu/)
  assert.throws(()=>put({...last,data:'0'}),/incomplet/)
  assert.throws(()=>put({...last,at:last.at+1}),/interrompu/)
  assert.throws(()=>put({...last,data:Buffer.alloc(7).toString('base64')}),/diffère/)
  assert.throws(()=>put(last),/interrompu/)
  put(first)
  assert.equal(put(last),sha(bytes))
  assert.throws(()=>put(last),/interrompu/)
  for(let i=0;i<4;i++)put({...first,transfer:randomUUID()})
  assert.throws(()=>put(first),/Quatre/)
  uploads.close()
  assert.throws(()=>put(last),/interrompu/)
})

test('copie distante par morceaux et relecture depuis le portail, sans changer le poste ni doubler la pièce',async t=>{
  const [target,relay]=await stations(t)
  await target.open()
  await relay.open()
  const p=target.store.project(target.dir)
  const source=Buffer.alloc(2*downloadSize+31,0xb7)
  source.write('FIN',source.length-3)
  const part=fragments(source)
  const upload=q=>relay.call('uploadPart',{id:p.id,...q},target.id)
  await assert.rejects(upload({...part(0),_expectedStation:relay.id}),/poste/i)
  let result
  for(let at=0;at<source.length;at+=partSize){
    result=await upload(part(at))
    if(at+partSize<source.length){
      assert.equal(result.offset,at+partSize)
      assert.equal(target.store.one('SELECT count(*) n FROM files').n,0)
    }
  }
  assert.equal(result.size,source.length)
  assert.equal(result.name,'Aperçu.png')
  assert.equal(target.store.one('SELECT count(*) n FROM files').n,1)
  assert.equal(relay.store.one('SELECT count(*) n FROM files').n,0)
  assert.equal(sha(readFileSync(join(target.station.service.workspace.dir,result.id))),sha(source))
  const download=offset=>relay.call('pieceData',{id:p.id,file:result.id,offset},target.id)
  const parts=[]
  for(let offset=0;offset<source.length;offset+=downloadSize){
    const row=await download(offset)
    assert.equal(row.offset,offset)
    assert.equal(row.size,source.length)
    assert.equal(row.digest,sha(source))
    parts.push(Buffer.from(row.data,'base64'))
  }
  assert.equal(sha(Buffer.concat(parts)),sha(source))
  await assert.rejects(download(-1),/position/)
  await assert.rejects(download(source.length+1),/position/)
})

function sample(t,options={}){
  const dir=mkdtempSync(join(tmpdir(),'br-remise-'))
  const store=new Store(':memory:')
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  const workspace=new Workspace(store,join(dir,'pieces'))
  const p=store.project(dir)
  store.editProject(p.id,{settings:{bridget:true}})
  const a=store.agent(p.id,{name:'Équipe',kind:'contact',address:options.kind?undefined:randomUUID(),...options})
  const f=store.newThread(a.id)
  const target={address:a.address,host:localHost,projectHost:localHost,state:'busy',root:p.root}
  const calls=[]
  const bridge={directory:async(_p,all,age)=>{
    assert.equal(all,true)
    assert.equal(age,0)
    return [{...target}]
  },catalogue:async()=>[{machine:localHost,model:'essai'}],call:async(_p,name,args)=>{
    calls.push({name,args})
    return {id:args.id,status:'stored'}
  }}
  const actions=new Actions({store,bridge,workspace,emit:()=>{}})
  const message=(files,text='Décris la pièce.')=>{
    store.draft(f.id,store.getThread(f.id).version,{text,files})
    return {key:randomUUID(),thread:f.id,text,version:store.getThread(f.id).version,target:a.id}
  }
  return {actions,workspace,store,target,bridge,p,a,f,calls,message}
}
const references=body=>JSON.parse(body.split('\n').at(-1))

test('photographie de 32 Mio et grand texte envoyés une seule fois à un contact, jamais dans le corps limité à 64 Kio',async t=>{
  const {actions,workspace:w,store,p,a,f,calls,message}=sample(t)
  const data=Buffer.alloc(storedLimit,0x68)
  data.write('fin',data.length-3)
  const photo=await w.saveBytes(p,'Capture "bureau".png',data)
  const doc=await w.saveBytes(p,'Mes notes.txt',Buffer.alloc(80000,0x43))
  const q=message([photo,doc])
  await actions.send(q)
  assert.equal(calls.length,1)
  assert.equal(calls[0].name,'bridget_send')
  const {to,body}=calls[0].args
  assert.equal(to,a.address)
  assert.ok(Buffer.byteLength(body)<2048)
  const [ref,note]=references(body)
  assert.equal(ref.nom,photo.name)
  assert.notEqual(ref.chemin,join(w.dir,photo.id))
  assert.equal(statSync(ref.chemin).mode&0o777,0o400)
  assert.equal(sha(readFileSync(ref.chemin)),sha(data))
  assert.equal(sha(readFileSync(note.chemin)),sha(Buffer.alloc(80000,0x43)))
  assert.equal(store.job(q.key).phase,'delivered')
  assert.deepEqual(store.getThread(f.id).draft.files,[])
  assert.equal(store.thread(f.id).messages.find(m=>m.role==='user').files[0].id,photo.id)
  await assert.rejects(actions.send(q))
  assert.equal(calls.length,1)
  await w.delivery.clean()
  assert.ok(existsSync(ref.chemin))
  chmodSync(note.chemin,0o600)
  writeFileSync(note.chemin,'Changement à conserver')
  chmodSync(note.chemin,0o400)
  await w.delivery.clean(Date.now()+8*86400000)
  assert.equal(existsSync(ref.chemin),false)
  assert.equal(readFileSync(note.chemin,'utf8'),'Changement à conserver')
  assert.equal(sha(readFileSync(join(w.dir,photo.id))),sha(data))
})

test('éviter tout envoi si l’hôte, le projet, la protection ou le brouillon changent',async t=>{
  const {actions,workspace:w,store,target,bridge,p,f,calls,message}=sample(t)
  const photo=await w.saveBytes(p,'Plan.pdf',Buffer.alloc(65000,3))
  const q=message([photo])
  const unchanged=()=>{
    assert.equal(store.job(q.key),undefined)
    assert.equal(calls.length,0)
    assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
  }
  target.host='ailleurs'
  await assert.rejects(actions.send(q),/poste.*Plan\.pdf/)
  unchanged()
  target.projectHost='ailleurs'
  await assert.rejects(actions.send(q),/Plan\.pdf.*poste/)
  unchanged()
  assert.ok(!existsSync(w.delivery.dir))
  target.host=target.projectHost=localHost
  actions.silenio={resolveForThread:()=>({effective:{enabled:true}})}
  await assert.rejects(actions.send(q),/Silenio.*originaux/)
  await assert.rejects(w.content(p,[photo],false,{masked:true}),/Silenio/)
  const text=await w.saveBytes(p,'Long.txt',Buffer.alloc(80000,65))
  await assert.rejects(w.content(p,[text],false,{masked:true}),/Silenio/)
  assert.ok(!existsSync(w.delivery.dir))
  unchanged()
  actions.silenio=null
  target.external=true
  await assert.rejects(actions.send(q),/autre projet/)
  assert.ok(!existsSync(w.delivery.dir))
  target.external=false
  const read=bridge.directory
  bridge.directory=async(...args)=>{
    const rows=await read(...args)
    target.host='ailleurs'
    return rows
  }
  await assert.rejects(actions.send(q),/changé/)
  unchanged()
  bridge.directory=read
  target.host=localHost
  const updated=message([photo],'Nouvelle question')
  await assert.rejects(actions.send({...q,text:updated.text}),/changé/)
  unchanged()
  assert.equal(readdirSync(w.delivery.dir).length,1)
})

test('une mission avec pièce conserve la machine, une commande locale reçoit toutes les données d’image',async t=>{
  const {actions,workspace:w,p,calls,message}=sample(t,{kind:'auto'})
  const data=Buffer.alloc(13*1024*1024,73)
  const photo=await w.saveBytes(p,'Image.png',data)
  await actions.send(message([photo],''))
  assert.equal(calls[0].name,'bridget_auto_delegate')
  assert.equal(calls[0].args.pin.machine_id,localHost)
  assert.equal(sha(readFileSync(references(calls[0].args.task)[0].chemin)),sha(data))
  assert.deepEqual(await w.content(p,[photo],true),[])
  assert.equal(sha(Buffer.from((await w.imageData([photo]))[0],'base64')),sha(data))
  await assert.rejects(w.content(p,[photo],true,{masked:true}),/Silenio/)
})

test('le poste associé doit confirmer lui-même sa machine avant tout transfert et relire le contenu',async t=>{
  const [a,b]=await stations(t)
  await a.open();await b.open()
  const origin=a.station.service.workspace.delivery,arrival=b.station.service.workspace.delivery
  origin.host=a.id
  arrival.host='ancien'
  const bytes=Buffer.alloc(2*partSize+13,76)
  await assert.rejects(origin.deliver(b.id,'Vue.png',bytes,()=>true),/poste/)
  assert.ok(!existsSync(arrival.dir))
  arrival.host=b.id
  await assert.rejects(origin.deliver('inconnu','Vue.png',bytes,()=>true),/associé/)
  let ok=2
  await assert.rejects(origin.deliver(b.id,'Vue.png',bytes,()=>ok-->0),/changé/)
  assert.ok(!existsSync(arrival.dir))
  const receipt=await origin.deliver(b.id,'Vue.png',bytes,()=>true)
  assert.equal(sha(readFileSync(receipt.path)),sha(bytes))
  assert.ok(receipt.path.startsWith(arrival.dir+'/'))
  assert.equal(readdirSync(arrival.dir).length,1)
  assert.equal(b.store.one('SELECT count(*) n FROM files').n,0)
  assert.ok(!existsSync(origin.dir))
})

test('un poste sans liaison de pièces bloque avant envoi et conserve le brouillon pour un choix explicite',async t=>{
  const {actions,workspace:w,store,target,p,f,calls,message}=sample(t)
  target.host=target.projectHost='atelier-distant'
  const photo=await w.saveBytes(p,'Plan.png',Buffer.alloc(50000,7))
  const q=message([photo],'Voici la vue.')
  w.delivery.send=async(_host,part)=>{
    assert.deepEqual(part,{probe:true})
    throw Object.assign(Error('Transfert non autorisé.'),{code:'piece_peer_unpaired'})
  }
  await assert.rejects(actions.send(q),error=>{
    assert.equal(error.code,'piece_peer_unpaired')
    assert.match(error.message,/Aucun message envoyé/)
    assert.match(error.message,/atelier-distant/)
    assert.match(error.message,/texte seul/)
    return true
  })
  assert.equal(store.job(q.key),undefined)
  assert.equal(calls.length,0)
  assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
  assert.equal(store.getThread(f.id).draft.text,q.text)
  actions.bridge.directory=async()=>[{...target}]
  await actions.send(message([],q.text))
  assert.equal(calls.length,1)
  assert.equal(calls[0].args.body,q.text)
})

test('une nouvelle conversation avec image respecte le modèle et choisit le seul poste associé compatible',async t=>{
  const {actions,workspace:w,store,p,calls,message,bridge}=sample(t,{kind:'auto',options:{workspace:'worktree',model:'dessin'}})
  const photo=await w.saveBytes(p,'Vue.png',Buffer.alloc(50000,9))
  w.head=async()=>'1'.repeat(40)
  const models=[{machine:localHost,model:'autre'},{machine:'distant',model:'dessin'}]
  bridge.catalogue=async()=>models
  w.delivery.paired=id=>id==='distant'
  let dest
  w.delivery.deliver=async host=>{dest=host;return {path:'/exemple/lecture.png'}}
  const q=message([photo])
  await actions.send(q)
  assert.equal(dest,'distant')
  assert.equal(calls.length,1)
  assert.equal(calls[0].args.pin.machine_id,'distant')
  assert.equal(calls[0].args.model,'dessin')
  assert.equal(calls[0].args.pin.model,undefined,'la pièce ne confirme pas le coût du modèle')
  assert.equal(store.job(q.key).payload.options.machine,undefined)
})

test('après un premier tour distant, proposer la reprise avec pièces sans envoyer ni arrêter, puis contrôler le choix',async t=>{
  const {actions,workspace:w,store,p,a,f,calls,message,bridge}=sample(t,{kind:'auto',lifetime:'persistent'})
  const previous=randomUUID(),task=randomUUID()
  const options={...store.pref('prefs').runtime,...store.getThread(f.id).options}
  store.begin({key:previous,thread:f.id,kind:'mission',payload:{target:a.id,options,mandate:a.mandate},text:'Comparer les toits',version:0})
  store.claim(previous)
  store.progress(previous,'finished',{task,body:'Nous avons le plan.',details:{available:true,machine:'distant'}})
  w.delivery.paired=()=>false
  w.head=async()=>'1'.repeat(40)
  bridge.authorize=async()=>({resumable:true})
  const photo=await w.saveBytes(p,'Plan.png',Buffer.alloc(128,9))
  const q={...message([photo]),reviewPieces:true}
  const {pieceChoice}=await actions.send(q)
  assert.deepEqual(pieceChoice,{after:previous,original:'distant',host:localHost})
  assert.equal(store.job(q.key),undefined)
  assert.equal(calls.length,0)
  assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
  assert.ok(!existsSync(w.delivery.dir))
  await assert.rejects(actions.send({...q,pieceChoice:{...pieceChoice,after:randomUUID()}}),/ont changé/)
  assert.equal(calls.length,0)
  await actions.send({...q,pieceChoice})
  assert.equal(calls.length,1)
  assert.equal(calls[0].name,'bridget_auto_delegate')
  assert.match(calls[0].args.task,/Nous avons le plan/)
  assert.equal(calls[0].args.pin.machine_id,localHost)
  assert.equal(store.job(q.key).payload.recap,'piece')
  assert.equal(store.job(previous).task,task)
  await assert.rejects(actions.send({...q,pieceChoice}))
  assert.equal(calls.length,1)
})

test('une reprise vérifie le modèle sur le poste du dossier avant toute copie',async t=>{
  const {actions,workspace:w,store,p,a,f,calls,message,bridge}=sample(t,{kind:'auto',lifetime:'persistent',options:{workspace:'worktree',model:'dessin'}})
  const previous=randomUUID(),task=randomUUID()
  const options={...store.pref('prefs').runtime,...a.options,...store.getThread(f.id).options}
  store.begin({key:previous,thread:f.id,kind:'mission',payload:{target:a.id,options,mandate:a.mandate},text:'Comparer les toits',version:0})
  store.claim(previous)
  store.progress(previous,'finished',{task,body:'Nous avons le plan.',details:{available:false,machine:'distant'}})
  w.delivery.paired=()=>true
  w.head=async()=>'1'.repeat(40)
  bridge.authorize=async()=>({resumable:true})
  bridge.catalogue=async()=>[{machine:localHost,model:'dessin'},{machine:'distant',model:'autre'}]
  bridge.call=async(_p,name)=>{
    if(name==='bridget_task_status')return {task_id:task,factual_summary:{stop_confirmed:true}}
    calls.push(name)
  }
  let copies=0
  w.delivery.deliver=async()=>{copies++;return {path:'/exemple/lecture.png'}}
  const photo=await w.saveBytes(p,'Vue.png',Buffer.alloc(50000,9))
  const q={...message([photo]),reviewPieces:true}
  const choice=await actions.send(q)
  assert.equal(copies,0)
  assert.deepEqual(calls,[])
  assert.equal(choice.pieceChoice.host,localHost)
  assert.equal(choice.pieceChoice.original,'distant')
  assert.equal(choice.pieceChoice.modelUnavailable,true)
  assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
  assert.equal(store.job(q.key),undefined)
})

test('même contrôle sans pièce, résumé explicite quand le modèle manque sur le poste initial',async t=>{
  const {actions,workspace:w,store,a,f,calls,message,bridge}=sample(t,{kind:'auto',lifetime:'persistent',options:{workspace:'worktree',model:'dessin'}})
  const previous=randomUUID(),task=randomUUID()
  const options={...store.pref('prefs').runtime,...a.options,...store.getThread(f.id).options}
  store.begin({key:previous,thread:f.id,kind:'mission',payload:{target:a.id,options,mandate:a.mandate},text:'Comparer les toits',version:0})
  store.claim(previous)
  store.progress(previous,'finished',{task,body:'Nous avons le plan.',details:{available:false,machine:'distant'}})
  w.head=async()=>'1'.repeat(40)
  bridge.authorize=async()=>({resumable:true})
  bridge.catalogue=async()=>[{machine:localHost,model:'dessin'}]
  const call=bridge.call
  bridge.call=async(p,name,args)=>name==='bridget_task_status'?{task_id:task,factual_summary:{stop_confirmed:true}}:call(p,name,args)
  const q={...message([],'Question suivante'),reviewRoute:true}
  const {pieceChoice}=await actions.send(q)
  assert.equal(pieceChoice.host,localHost)
  assert.equal(calls.length,0)
  assert.equal(store.getThread(f.id).draft.text,q.text)
  await actions.send({...q,pieceChoice})
  assert.equal(calls.length,1)
  assert.equal(calls[0].args.resume_task_id,undefined)
  assert.equal(calls[0].args.model,'dessin')
  assert.equal(calls[0].args.pin.machine_id,localHost)
  assert.match(calls[0].args.task,/Nous avons le plan[\s\S]*Question suivante/)
})

for(const name of ['vue.png','note.txt'])test('une pièce modifiée à taille constante ne quitte pas le poste, '+name,async t=>{
  const {actions,workspace:w,store,p,f,calls,message,bridge,target}=sample(t)
  bridge.directory=async()=>[target]
  const file=await w.saveBytes(p,name,Buffer.from('12345'))
  const q=message([file])
  writeFileSync(join(w.dir,file.id),'67890')
  await assert.rejects(actions.send(q),/modifiée|diffère/)
  assert.equal(calls.length,0)
  assert.equal(store.getThread(f.id).draft.files[0].id,file.id)
  assert.equal(existsSync(w.delivery.dir),false)
  if(name.endsWith('.png'))await assert.rejects(w.imageData([file]),/modifiée|diffère/)
})

test('une révocation pendant la dernière écriture invalide la remise locale et distante',async t=>{
  const [a,b]=await stations(t)
  await a.open();await b.open()
  const origin=a.station.service.workspace.delivery,arrival=b.station.service.workspace.delivery
  origin.host=a.id
  arrival.host=b.id
  for(const host of [a.id,b.id]){
    let checks=0
    await assert.rejects(origin.deliver(host,'Projet.txt',Buffer.from('test'),()=>++checks<=(host===a.id?1:2)),/changé/)
  }
})

for(const refusal of ['quota','association']){
  test('362 - pas de copie de pièce sur un poste imposé sans '+refusal,async t=>{
    const {actions,workspace:w,store,p,f,calls,message,bridge}=sample(t,{kind:'auto',options:{workspace:'worktree',model:'dessin',machine:'distant',reason:'Poste explicitement choisi.'}})
    const photo=await w.saveBytes(p,'Vue.png',Buffer.alloc(50000,9))
    w.head=async()=>'1'.repeat(40)
    bridge.catalogue=async()=>[{machine:'distant',model:'dessin',exhausted:refusal==='quota'},{machine:localHost,model:'dessin'}]
    w.delivery.paired=id=>id==='distant'&&refusal!=='association'
    let count=0
    w.delivery.deliver=async()=>{count++;return {path:'/exemple/lecture.png'}}
    const q=message([photo])
    await assert.rejects(actions.send(q),/quota|disponible|pièces|associé/i)
    assert.equal(count,0)
    assert.equal(calls.length,0)
    assert.ok(!store.job(q.key))
    assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
  })
}

for(const [model,tier] of [['dessin','S'],['gpt-6.3-astra'],['Claude-Opus'],['claude-fable']]){
test('362 - coût, une image ne confirme pas le modèle hérité et ne quitte pas le poste, '+model,async t=>{
  const {actions,workspace:w,store,p,f,calls,message,bridge}=sample(t,{kind:'auto',options:{workspace:'worktree',model}})
  const photo=await w.saveBytes(p,'Vue.png',Buffer.alloc(50000,9))
  w.head=async()=>'1'.repeat(40)
  bridge.catalogue=async()=>[{machine:'distant',model,tier}]
  w.delivery.paired=id=>id==='distant'
  let copies=0
  w.delivery.deliver=async()=>{copies++;return {path:'/exemple/lecture.png'}}
  const q=message([photo])
  await assert.rejects(actions.send(q),/quota.*sélecteur/i)
  assert.equal(copies,0)
  assert.equal(calls.length,0)
  assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
})
}

test('362 - un choix de modèle confirmé reste lié à la pièce sur le seul poste possible',async t=>{
  const {actions,workspace:w,p,calls,message,bridge}=sample(t,{kind:'auto',options:{workspace:'worktree',model:'dessin',reason:manualModel}})
  const photo=await w.saveBytes(p,'Vue.png',Buffer.alloc(50000,9))
  w.head=async()=>'1'.repeat(40)
  bridge.catalogue=async()=>[{machine:'distant',model:'dessin',tier:'S'}]
  w.delivery.paired=id=>id==='distant'
  const copies=[]
  w.delivery.deliver=async host=>{copies.push(host);return {path:'/exemple/lecture.png'}}
  await actions.send(message([photo]))
  assert.deepEqual(copies,['distant'])
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].args.pin,{machine_id:'distant',model:'dessin',reason:manualModel,strict:true})
})

for(const kind of ['contact','auto']){
  test('362 - aucun transfert si la liaison refuse le message avec pièce, '+kind,async t=>{
    const {actions,workspace:w,store,p,f,calls,message,bridge}=sample(t,kind==='contact'?{}:{kind})
    const photo=await w.saveBytes(p,'Façade.png',Buffer.alloc(50000,9))
    const q=message([photo])
    let copies=0
    w.delivery.deliver=async()=>{copies++;return {path:'/exemple/lecture.png'}}
    bridge.session=async()=>{throw Error('Liaison indisponible pour le projet')}
    await assert.rejects(actions.send(q),/Liaison indisponible/)
    assert.equal(copies,0)
    assert.equal(calls.length,0)
    assert.equal(store.job(q.key),undefined)
    assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
  })
  test('362 - aucune copie si la taille minimale dépasse déjà la limite, '+kind,async t=>{
    const {actions,workspace:w,store,p,f,calls,message}=sample(t,kind==='contact'?{}:{kind})
    const photo=await w.saveBytes(p,'Façade.png',Buffer.alloc(50000,9))
    const q=message([photo],'é'.repeat(32720))
    let copies=0
    w.delivery.deliver=async()=>{copies++;return {path:'/exemple/lecture.png'}}
    await assert.rejects(actions.send(q),/64 Kio/)
    assert.equal(copies,0)
    assert.equal(calls.length,0)
    assert.equal(store.job(q.key),undefined)
    assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
  })
}

for(const kind of ['contact','auto']){
  test('362 - le contexte doit toujours être le même à la fin de la connexion, '+kind,async t=>{
    const {actions,workspace:w,store,p,f,calls,message,bridge}=sample(t,kind==='contact'?{}:{kind})
    const photo=await w.saveBytes(p,'Façade.png',Buffer.alloc(50000,9))
    const q=message([photo])
    let copies=0
    w.delivery.deliver=async()=>{copies++;return {path:'/exemple/lecture.png'}}
    bridge.session=async()=>{store.run('UPDATE threads SET handoff=? WHERE id=?',JSON.stringify('Autre contexte'),f.id)}
    await assert.rejects(actions.send(q),/changé/)
    assert.equal(copies,0)
    assert.equal(calls.length,0)
    assert.equal(store.job(q.key),undefined)
    assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
  })
}

test('362 - le manque de place pour le contexte de reprise est connu avant la copie',async t=>{
  const {actions,workspace:w,store,p,f,calls,message}=sample(t,{kind:'auto'})
  store.run('UPDATE threads SET forkedFrom=? WHERE id=?',JSON.stringify({thread:randomUUID()}),f.id)
  store.message(f.id,'user','Conserver les détails du premier échange.')
  const photo=await w.saveBytes(p,'Façade.png',Buffer.alloc(50000,9))
  const q=message([photo],'é'.repeat(32500))
  let copies=0
  w.delivery.deliver=async()=>{copies++;return {path:'/exemple/lecture.png'}}
  await assert.rejects(actions.send(q),/contexte du fil/)
  assert.equal(copies,0)
  assert.equal(calls.length,0)
  assert.equal(store.job(q.key),undefined)
  assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
})

test('362 - le nom de remise et son dossier local comptent dans la limite avant écriture',async t=>{
  const {actions,workspace:w,store,p,f,calls,message}=sample(t)
  const photo=await w.saveBytes(p,'Façade.png',Buffer.alloc(50000,9))
  const q=message([photo],'é'.repeat(32600))
  let copies=0
  const keep=w.delivery.keep.bind(w.delivery)
  w.delivery.keep=async(...args)=>{copies++;return keep(...args)}
  await assert.rejects(actions.send(q),/64 Kio/)
  assert.equal(copies,0)
  assert.equal(calls.length,0)
  assert.equal(store.job(q.key),undefined)
  assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
})

test('362 - le projet non confirmé retient le fichier puis une confirmation tardive autorise une seule copie',async t=>{
  const {Bridge}=await import('../main/bridge.mjs')
  const {actions,workspace:w,store,p,f,calls,message,bridge}=sample(t)
  const binary=join(p.root,'liaison')
  writeFileSync(binary,'#!'+process.execPath+'\n'+`
    const out=v=>console.log(JSON.stringify(v))
    let open=false
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      if(!open){open=true;out({ready:'${randomUUID()}',projectCheck:true});out({projectChecked:false});return}
      out({projectChecked:true})
      out({id:JSON.parse(line).id,data:'vérifié'})
    })\n`,{mode:0o700})
  const link=new Bridge({store,binary})
  t.after(()=>link.close())
  bridge.session=project=>link.session(project)
  const photo=await w.saveBytes(p,'Carte.png',Buffer.alloc(50000,9))
  const q=message([photo])
  let copies=0
  w.delivery.deliver=async()=>{copies++;return {path:'/exemple/lecture.png'}}
  await assert.rejects(actions.send(q),/projet/)
  assert.equal(copies,0)
  assert.equal(calls.length,0)
  assert.equal(store.job(q.key),undefined)
  assert.equal(store.getThread(f.id).draft.files[0].id,photo.id)
  await link.call(p,'admission_receipt',{request_id:randomUUID()})
  await actions.send(q)
  assert.equal(copies,1)
  assert.equal(calls.length,1)
})
