import {manualModel} from '../renderer/model-confirmation.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {readFileSync,mkdtempSync,rmSync,statSync,existsSync,writeFileSync,chmodSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {Actions} from '../main/actions.mjs'
import {localHost} from '../main/bridge.mjs'
import {Workspace,exportPiece} from '../main/workspace.mjs'
import {Store} from '../main/store.mjs'
import {join} from 'node:path'
import {PieceUploads} from '../main/piece-uploads.mjs'
import {partSize,imageLimit,downloadSize} from '../renderer/piece-limits.mjs'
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
  assert.throws(()=>put({...first,total:imageLimit+1}),/32 Mio/)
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

test('380 - la remise conserve les noms et le lien Kairn, une seule copie privée vérifiée sans synchronisation',async t=>{
  const {workspace:w,p,actions,calls,message,store}=sample(t)
  const bytes=Buffer.alloc(partSize+31,18)
  bytes.writeUInt32BE(0x89504e47)
  const [first,again]=await Promise.all(['t3:a','t3:b'].map(key=>w.saveBytes(p,'Vue.png',bytes,key)))
  assert.equal(first.id,again.id)
  const other=store.project(join(p.root,'autre'))
  const isolated=await w.saveBytes(other,'Vue.png',bytes)
  assert.notEqual(first.id,isolated.id)
  await assert.rejects(w.pieceBinary(p,isolated.id),/autre projet/)
  const alias=await w.saveBytes(p,'Vue détaillée.png',bytes)
  const link='https://roadmap.cartae.app/#exemple/connaissances/piece:'+sha(bytes)
  w.delivery.availableBytes=async()=>bytes.length
  await actions.send(message([first,alias],link))
  assert.equal(calls.length,1)
  const body=calls[0].args.body
  assert.ok(body.includes(link)&&Buffer.byteLength(body)<2048)
  const refs=references(body)
  assert.deepEqual(refs.map(r=>r.nom),[first.name,alias.name])
  assert.equal(refs[0].chemin,refs[1].chemin)
  assert.equal(refs[0].sha256,sha(bytes))
  assert.equal(refs[1].sha256,sha(bytes))
  assert.equal(refs[0].octets,bytes.length)
  assert.deepEqual(readFileSync(refs[0].chemin),bytes)
  assert.equal(readdirSync(w.delivery.dir).length,1)
  const [next]=await w.content(p,[first],false)
  await w.deliverParts([next],w.delivery.host,()=>true)
  assert.notEqual(next.reference.chemin,refs[0].chemin)
})

test('380 - la seconde référence contrôle encore l’autorisation et l’intégrité avant utilisation',async t=>{
  const {workspace:w,p}=sample(t)
  const bytes=Buffer.alloc(256,77)
  const file=await w.saveBytes(p,'Vue.png',bytes)
  const alias=await w.saveBytes(p,'Autre.png',bytes)
  const parts=await w.content(p,[file,alias],false)
  await assert.rejects(w.deliverParts(parts,w.delivery.host,()=>!parts[0].reference),/changé/)
  assert.ok(parts[0].reference&&!parts[1].reference)
  const info=await w.piece(p,alias.id,true)
  assert.equal(info.digest,sha(bytes))
  const dest=join(w.dir,'copie.png')
  writeFileSync(join(w.dir,alias.id),Buffer.alloc(bytes.length))
  await assert.rejects(exportPiece(w.dir,alias.id,alias.size,dest,info.digest))
  assert.equal(existsSync(dest),false)
  await assert.rejects(w.deliverParts(parts,w.delivery.host,()=>true),/modifiée/)
  assert.ok(!parts[1].reference)
})

test('photographie de 32 Mio et grand texte envoyés une seule fois à un contact, jamais dans le corps limité à 64 Kio',async t=>{
  const {actions,workspace:w,store,p,a,f,calls,message}=sample(t)
  const data=Buffer.alloc(imageLimit,0x68)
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
  // Par défaut (30 jours), une copie à 8 jours reste conservée.
  await w.delivery.clean(Date.now()+8*86400000)
  assert.ok(existsSync(ref.chemin))
  // Conservation désactivée (0) : aucune suppression même après 31 jours.
  await w.delivery.clean(Date.now()+31*86400000,{retentionDays:0})
  assert.ok(existsSync(ref.chemin))
  // Copie protégée car encore utilisée par un travail actif : conservée.
  await w.delivery.clean(Date.now()+31*86400000,{protectedPaths:new Set([ref.chemin])})
  assert.ok(existsSync(ref.chemin))
  // Une fois libre et au-delà de 30 jours, la copie intacte est purgée et la modifiée reste intacte.
  await w.delivery.clean(Date.now()+31*86400000)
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
    assert.deepEqual(part,{probe:true,remainingBytes:photo.size})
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
  assert.equal(calls[0].args.pin.model,'dessin')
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
test('une image et le modèle du fil sont remis ensemble sur le poste associé, '+model,async t=>{
  const {actions,workspace:w,store,p,f,calls,message,bridge}=sample(t,{kind:'auto',options:{workspace:'worktree',model}})
  const photo=await w.saveBytes(p,'Vue.png',Buffer.alloc(50000,9))
  w.head=async()=>'1'.repeat(40)
  bridge.catalogue=async()=>[{machine:'distant',model,tier}]
  w.delivery.paired=id=>id==='distant'
  let copies=0
  w.delivery.deliver=async()=>{copies++;return {path:'/exemple/lecture.png'}}
  const q=message([photo])
  await actions.send(q)
  assert.equal(copies,1)
  assert.equal(calls.length,1)
  assert.equal(calls[0].args.pin.model,model)
  assert.equal(calls[0].args.pin.machine_id,'distant')
  assert.equal(store.job(q.key).thread,f.id)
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

test('cent pièces distinctes sur le même envoi, la suivante laisse le brouillon intact',async t=>{
  const {actions,workspace:w,store,p,f,calls,message}=sample(t)
  const files=[]
  for(let i=0;i<101;i++)files.push(await w.saveBytes(p,'photo-'+i+'.png',Buffer.from([i,1,2])))
  const q=message(files.slice(0,100))
  assert.throws(()=>message(files),/100 pièces/)
  assert.equal(store.getThread(f.id).version,q.version)
  assert.deepEqual(store.getThread(f.id).draft.files,files.slice(0,100))
  assert.equal(calls.length,0)
  await actions.send(q)
  assert.equal(calls.length,1)
  const copies=references(calls[0].args.body)
  assert.deepEqual(copies.map(c=>c.nom),files.slice(0,100).map(file=>file.name))
  for(const [i,copy] of copies.entries())assert.deepEqual(readFileSync(copy.chemin),Buffer.from([i,1,2]))
})

test('le poste contrôle le nombre de pièces avant toute lecture de contenu',async t=>{
  const {workspace:w,p}=sample(t)
  let reads=0
  w.file=()=>{reads++;throw Error('lecture imprévue')}
  await assert.rejects(w.content(p,Array.from({length:101},()=>({id:randomUUID()})),false),/100 pièces/)
  assert.equal(reads,0)
})

test('la file garde ses cent pièces et refuse un dépassement sans ligne en plus',t=>{
  const {store,f}=sample(t)
  const files=Array.from({length:100},()=>({id:randomUUID()}))
  const entry={thread:f.id,target:f.target,text:'En attente',files}
  const first=store.waiting.add(entry)
  assert.throws(()=>store.waiting.add({...entry,files:[...files,{id:randomUUID()}]}),/100 pièces/)
  assert.deepEqual(store.waiting.list(f.id).map(r=>[r.id,r.files]),[[first.id,files]])
})

test('une pièce ordinaire de 50 Mio exige un poste compatible, une image renommée garde sa limite',async t=>{
  const {workspace:w,p,store}=sample(t)
  const mib=1024*1024
  const data=Buffer.alloc(50*mib+1)
  await assert.rejects(w.saveBytes(p,'notes.bin',data),/50 Mio/)
  await assert.rejects(w.saveBytes(p,'photo.JPG',data.subarray(0,32*mib+1)),/32 Mio/)
  data.writeUInt32BE(0x89504e47)
  await assert.rejects(w.saveBytes(p,'notes.bin',data.subarray(0,32*mib+1)),/32 Mio/)
  assert.equal(store.one('SELECT count(*) n FROM files').n,0)
  data.writeUInt32BE(0)
  const payload=data.subarray(0,50*mib)
  const doc=await w.saveBytes(p,'notes.bin',payload)
  assert.equal(doc.size,50*mib)
  const calls=[]
  w.delivery.send=async(host,q)=>{calls.push(q);return {host}}
  const small=await w.saveBytes(p,'plan.png',Buffer.alloc(64))
  const batch=[{source:small},{source:doc}]
  await assert.rejects(w.deliverParts(batch,'ancien',()=>true),/Mettez à jour/)
  assert.equal(batch[0].reference,undefined)
  assert.deepEqual(calls,[{probe:true,remainingBytes:small.size+doc.size}])
  const {PieceDelivery}=await import('../main/piece-delivery.mjs')
  const peer=new PieceDelivery(join(w.dir,'copie'),w.uploads,'récent')
  w.delivery.send=async(to,q)=>peer.receive('origine',{...q,to})
  const part={source:doc}
  await w.deliverParts([part],'récent',()=>true)
  assert.equal(sha(readFileSync(part.reference.chemin)),sha(payload))
})

test('363 - une réponse perdue après chaque morceau se vérifie sans recopier la pièce',async t=>{
  const [a,b]=await stations(t,['source','cible'])
  await a.open();await b.open()
  const w=a.station.service.workspace,peer=b.station.service.workspace.delivery
  w.delivery.host=a.id
  peer.host=b.id
  const send=w.delivery.send
  const bytes=Buffer.alloc(2*partSize+7,93),writes=[],reads=[]
  w.delivery.send=async(to,q)=>{
    const ack=await send(to,q)
    if(q.probe)return ack
    if(q.pieceStatus){
      reads.push(q.at)
      assert.ok(!('data' in q))
      for(const delta of [{name:'autre.txt'},{digest:'1'.repeat(64)},{transfer:randomUUID()},{total:q.total+1},{at:q.at+1}]){
        assert.equal(await peer.receive('source',{...q,to,...delta}),null)
      }
      assert.equal(await peer.receive('autre',{...q,to}),null)
      return ack
    }
    writes.push(q.at)
    throw Error('réponse perdue')
  }
  const receipt=await w.delivery.deliver('cible','archive.zip',bytes,()=>true)
  assert.deepEqual(writes,[0,partSize,2*partSize])
  assert.deepEqual(reads,writes)
  assert.deepEqual(readFileSync(receipt.path),bytes)
  assert.equal(readdirSync(peer.dir).length,1)
})

test('363 - sans reçu exact, ancienne version ou droits retirés, aucune réémission',async t=>{
  const {workspace:w}=sample(t)
  for(const mode of ['ancien','perdu','révoqué','lecture refusée']){
    let allowed=true,writes=0,reads=0
    w.delivery.send=async(host,q)=>{
      if(q.probe)return {host,pieceReceiptsV1:mode!=='ancien'}
      if(q.pieceStatus){
        reads++
        if(mode==='lecture refusée')throw Error('lecture impossible')
        return null
      }
      writes++
      if(mode==='révoqué')allowed=false
      throw Error('accusé absent')
    }
    await assert.rejects(w.delivery.deliver('cible','archive.zip',Buffer.alloc(partSize+1),()=>allowed),
      mode==='révoqué'?/changé/:/accusé absent/)
    assert.equal(writes,1)
    assert.equal(reads,Number(mode==='perdu'||mode==='lecture refusée'))
  }
})

test('363 - une pièce en écriture ou expirée ne fournit aucun reçu et ne repart pas',async t=>{
  const {workspace:w}=sample(t)
  const {PieceDelivery}=await import('../main/piece-delivery.mjs')
  const peer=new PieceDelivery(join(w.dir,'copie'),w.uploads,'cible')
  const gate=Promise.withResolvers()
  let copies=0
  peer.keep=()=>{copies++;return gate.promise}
  const q={...fragments(Buffer.alloc(31,2))(0),to:'cible'}
  const status={...q,pieceStatus:true}
  delete status.data
  const send=peer.receive('source',q)
  assert.equal(await peer.receive('source',status),null)
  assert.throws(()=>peer.receive('source',q),/déjà/)
  gate.resolve({path:'/exemple/copie.png',size:q.total,digest:q.digest})
  const receipt=await send
  assert.deepEqual(await peer.receive('source',status),receipt)
  assert.throws(()=>peer.receive('source',q),/déjà/)
  t.mock.method(Date,'now',()=>Number.MAX_SAFE_INTEGER)
  assert.equal(await peer.receive('source',status),null)
  assert.equal(copies,1)
})

test('363 - si le lot ne tient pas sur le poste destinataire, aucune première pièce ne part',async t=>{
  const {workspace:w,p}=sample(t)
  const {PieceDelivery}=await import('../main/piece-delivery.mjs')
  const peer=new PieceDelivery(join(w.dir,'copie'),w.uploads,'cible')
  const files=await Promise.all([20,30].map(n=>w.saveBytes(p,'notes.bin',Buffer.alloc(n,n))))
  let writes=0,available=49
  w.delivery.send=async(to,q)=>{
    if(!q.probe)writes++
    return peer.receive('source',{...q,to})
  }
  for(const target of [w.delivery,peer]){
    target.availableBytes=async()=>available
    const parts=files.map(source=>({source}))
    await assert.rejects(w.deliverParts(parts,target.host,()=>true),/espace libre/)
    assert.equal(writes,0)
    assert.ok(parts.every(item=>!item.reference))
    assert.ok(!existsSync(target.dir))
  }
  // 50 octets au début, puis 30 une fois la première pièce copiée.
  peer.availableBytes=async()=>writes===0?50:30
  const parts=files.map(source=>({source}))
  await w.deliverParts(parts,peer.host,()=>true)
  assert.equal(writes,2)
  for(const {reference} of parts)assert.equal(statSync(reference.chemin).size,reference.octets)
})

test('363 - transfert direct du fichier choisi au-delà de 50 Mio, lecture par blocs et reçu final perdu',async t=>{
  const {workspace:w,p}=sample(t)
  const {truncateSync,openSync,closeSync,writeSync,createReadStream}=await import('node:fs')
  const {PieceDelivery}=await import('../main/piece-delivery.mjs')
  const size=50*1024*1024+31
  const path=join(p.root,'grand.zip')
  writeFileSync(path,'début')
  truncateSync(path,size)
  const descriptor=openSync(path,'r+')
  try{writeSync(descriptor,Buffer.from('fin'),0,3,size-3)}finally{closeSync(descriptor)}
  await w.checkSelection([path])
  const file=await w.attach(p,path)
  const parts=await w.content(p,[file],false)
  const peer=new PieceDelivery(join(p.root,'poste'),w.uploads,'cible')
  t.after(()=>peer.close())
  const sent=[]
  w.delivery.send=async(host,q)=>{assert.ok(q.probe);return {host,fileBytes:50*1024*1024}}
  await assert.rejects(w.deliverParts(parts,'cible',()=>true),/transfert direct/)
  assert.equal(parts[0].reference,undefined)
  let checks=0
  w.delivery.send=async(to,q)=>{
    const ack=await peer.receive('source',{...q,to})
    if(q.probe)return ack
    if(q.pieceStatus){checks++;return ack}
    assert.ok(q.data.length<=4*Math.ceil(partSize/3))
    assert.equal(q.at,sent.length*partSize)
    sent.push(q.at)
    if(!q.at||ack.path)throw Error('réponse perdue')
    return ack
  }
  await w.deliverParts(parts,'cible',()=>true)
  assert.equal(checks,2)
  assert.equal(sent.length,Math.ceil(size/partSize))
  const copy=parts[0].reference.chemin
  assert.equal(statSync(copy).mode&0o777,0o400)
  const hash=async path=>{
    const value=createHash('sha256')
    for await(const data of createReadStream(path))value.update(data)
    return value.digest('hex')
  }
  assert.equal(await hash(copy),await hash(path))
  assert.equal(readdirSync(peer.dir).length,1)
  await w.deliverParts(parts,w.delivery.host,()=>true)
  assert.equal(await hash(parts[0].reference.chemin),await hash(path))
  await assert.rejects(w.pieceData(p,file.id,0),/poste du fil/)
  const {exportPiece}=await import('../main/workspace.mjs')
  const info=await w.piece(p,file.id,true)
  const destination=join(p.root,'export.zip')
  await exportPiece(w.dir,file.id,size,destination,info.digest)
  assert.equal(await hash(destination),await hash(path))
  await assert.rejects(exportPiece(w.dir,file.id,size,destination,info.digest),/existe déjà/)
  const cache=join(w.dir,file.id)
  const modified=openSync(cache,'r+')
  try{writeSync(modified,Buffer.from('xxx'),0,3,size-3)}finally{closeSync(modified)}
  let partsSent=0
  w.delivery.send=async(host,q)=>{
    if(q.probe)return peer.receive('source',{...q,to:host})
    partsSent++
    throw Error('Aucun bloc altéré ne doit partir')
  }
  await assert.rejects(w.deliverParts(parts,'cible',()=>true),/modifiée/)
  assert.equal(partsSent,0)
  truncateSync(cache,1)
  await assert.rejects(w.deliverParts(parts,'cible',()=>true),/incomplète|modifiée/)
  assert.equal(sent.length,Math.ceil(size/partSize))
})

test('363 - une coupure du transfert direct ferme le fichier privé et invalide son reçu',async t=>{
  const {workspace:w,p}=sample(t)
  const {PieceDelivery}=await import('../main/piece-delivery.mjs')
  const peer=new PieceDelivery(join(p.root,'arrivée'),w.uploads,'cible')
  t.after(()=>peer.close())
  const bytes=Buffer.alloc(partSize,7)
  const q={to:'cible',name:'piece.zip',transfer:randomUUID(),digest:'1'.repeat(64),at:0,total:2*1024**3,data:bytes.toString('base64')}
  const status={...q,pieceStatus:true}
  delete status.data
  await assert.rejects(peer.receive('origine',{...q,total:q.total+1}),/2 Gio/)
  await assert.rejects(peer.receive('origine',{...q,transfer:randomUUID(),name:'image.jpeg'}),/32 Mio/)
  bytes.writeUInt32BE(0x89504e47)
  await assert.rejects(peer.receive('origine',{...q,transfer:randomUUID(),data:bytes.toString('base64')}),/32 Mio/)
  assert.equal(existsSync(peer.dir),false)
  const first={...q,transfer:randomUUID()}
  const read={...status,transfer:first.transfer}
  assert.deepEqual(await peer.receive('origine',first),{offset:partSize})
  const [temp]=readdirSync(peer.dir)
  assert.ok(temp.startsWith('.transfert-'))
  assert.equal(statSync(join(peer.dir,temp)).mode&0o777,0o600)
  await assert.rejects(peer.receive('intrus',{...first,at:partSize}),/interrompu/)
  assert.equal(await peer.receive('intrus',read),null)
  assert.deepEqual(await peer.receive('origine',read),{offset:partSize})
  await peer.close()
  assert.equal(await peer.receive('origine',read),null)
  assert.deepEqual(readdirSync(peer.dir),[])
})

test('363 - aucune publication sur empreinte erronée ou retrait en cours de copie',async t=>{
  const {workspace:w,p}=sample(t)
  const {truncateSync}=await import('node:fs')
  const source=join(p.root,'temoin.bin'),size=50*1024*1024+1
  writeFileSync(source,'pièce')
  truncateSync(source,size)
  const ref={source,size,digest:'1'.repeat(64)}
  let count=0
  await assert.rejects(w.delivery.deliverFile(w.delivery.host,'test.zip',ref,()=>++count<6),/interrompu|changé/)
  assert.deepEqual(readdirSync(w.delivery.dir),[])
  await assert.rejects(w.delivery.deliverFile(w.delivery.host,'test.zip',ref,()=>true),/modifiée/)
  assert.deepEqual(readdirSync(w.delivery.dir),[])
})

test('363 - upload du navigateur, seul le même appareil et le même projet peuvent récupérer le reçu du bloc',async t=>{
  const {workspace:w,p,store}=sample(t)
  const data=Buffer.alloc(partSize+31,47),chunk=fragments(data)
  const owner='portail:appareil1'
  for(const at of [0,partSize]){
    const q=chunk(at),ask={...q,pieceStatus:true}
    delete ask.data
    const receipt=await w.uploadPart(p,q,owner)
    assert.equal(await w.uploadPart(p,ask,'portail:appareil2'),null)
    assert.equal(await w.uploadPart({id:randomUUID()},ask,owner),null)
    for(const delta of [{name:'autre.png'},{digest:'0'.repeat(64)},{transfer:randomUUID()},{total:q.total+1},{at:at+1}])
      assert.equal(await w.uploadPart(p,{...ask,...delta},owner),null)
    assert.deepEqual(await w.uploadPart(p,ask,owner),receipt)
    assert.throws(()=>w.uploadPart(p,q,owner),/traitée|interrompu/)
  }
  assert.equal(store.one('SELECT count(*) n FROM files').n,1)
  const copy=store.one('SELECT id FROM files')
  assert.deepEqual(readFileSync(join(w.dir,copy.id)),data)
})

test('363 - la vérification du volume ne reçoit ni contenu ni identifiant de transfert',async t=>{
  const {workspace:w,p,store}=sample(t)
  const check=(q,device='portable')=>w.uploadPart(p,q,device)
  let calls=0
  w.delivery.availableBytes=async folder=>{
    assert.equal(folder,w.dir)
    calls++
    return 1024
  }
  for(const selectionBytes of [null,0,-1,'1',1.5,100*50*1024*1024+1]){
    assert.throws(()=>check({selectionBytes}),/Volume/)
  }
  for(const extra of [{data:''},{transfer:randomUUID()},{pieceStatus:true}]){
    assert.throws(()=>check({selectionBytes:1,...extra}),/Volume/)
  }
  assert.throws(()=>check({selectionBytes:1},''),/Volume/)
  assert.equal(calls,0)
  assert.deepEqual(await check({selectionBytes:1024}),{selectionBytes:1024})
  await assert.rejects(check({selectionBytes:1025}),/espace libre/)
  assert.equal(calls,2)
  assert.equal(store.one('SELECT count(*) n FROM files').n,0)
})

for(const mode of ['ancien relais','ancien service','compatible']){
  test('363 - message multilingue et pièce avant envoi au contact, '+mode,async t=>{
    const mandate='é'.repeat(100000),handoff='a'.repeat(100000),text='🌐'.repeat(150000)
    const {actions,workspace:w,store,p,a,f,calls,message,bridge}=sample(t,{mandate})
    store.changeTarget(f.id,a.id,{},handoff)
    const file=await w.saveBytes(p,'photo.png',Buffer.alloc(64))
    const q=message([file],text)
    let probes=0,copies=0
    const keep=w.delivery.keep.bind(w.delivery)
    w.delivery.keep=async(...args)=>{copies++;return keep(...args)}
    const link={longMessage:mode!=='ancien relais',checkProject:async()=>{},call:async(name,params)=>{
      assert.equal(name,'bridget_capabilities')
      assert.deepEqual(params,{compact:false})
      probes++
      return {features:{desktop_long_message_v1:mode==='compatible'}}
    }}
    bridge.session=async()=>link
    if(mode!=='compatible'){
      await assert.rejects(actions.send(q),/64 Kio/)
      assert.equal(copies,0)
      assert.equal(calls.length,0)
      assert.equal(probes,Number(mode==='ancien service'))
      assert.equal(store.getThread(f.id).draft.text,text)
      assert.equal(store.getThread(f.id).handoff,handoff)
      return
    }
    await actions.send(q)
    assert.equal(copies,1)
    assert.equal(probes,1)
    assert.equal(calls.length,1)
    assert.equal(calls[0].args.id,q.key)
    const {body}=calls[0].args
    assert.ok(body.startsWith('Consignes du profil\n'+mandate+'\n\nContexte transmis pour cet échange\n'+handoff+'\n\n'+text+'\n\n'))
    assert.equal(references(body)[0].nom,file.name)
  })
}
