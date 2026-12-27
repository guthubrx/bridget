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
  await assert.rejects(actions.send(q),/Silenio.*modèle local/)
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
