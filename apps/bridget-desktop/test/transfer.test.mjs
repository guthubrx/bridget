import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { appendFileSync,rmSync,readFileSync,statSync,existsSync } from 'node:fs'
import { stations } from './stations.mjs'
import { connectPeers } from '../main/peers.mjs'
import { exportPiece } from '../main/workspace.mjs'

async function setup(t){
  const [a,b]=await stations(t)
  const cut={op:'',lost:'',last:null}
  a.network=async o=>{
    const mesh=await connectPeers(o)
    a.mesh=mesh
    const manage=mesh.manage
    mesh.manage=async(to,body)=>{
      if(body.action===cut.op)throw Error('coupure')
      const result=await manage(to,body)
      if(body.action===cut.lost){
        cut.last=body
        throw Error('réponse perdue')
      }
      return result
    }
    return mesh
  }
  for(const node of [a,b]){
    await node.open()
    node.p=node.store.project(node.dir)
  }
  const group=a.store.group(a.p.id,{name:'Direction'})
  const alice=a.store.agent(a.p.id,{kind:'local',name:'Alice',groupId:group.id,favorite:true,pilot:true,mandate:'Relire les décisions.'})
  const file=await a.station.service.workspace.saveBytes(a.p,'Plan.txt',Buffer.from('PLAN'),'source:plan')
  const f=a.store.newThread(alice.id,'Plan de travail')
  const key=randomUUID()
  a.store.begin({key,kind:'local',thread:f.id,version:0,text:'Vérifier',files:[file],
    payload:{question:'Vérifier',target:alice.id,token:'à exclure',args:{secret:'à exclure'}}})
  a.store.claim(key)
  a.store.progress(key,'finished',{body:'Vérifié.'})
  a.store.history.saveStep(f.id,key,{ref:'étape',position:1,time:42,kind:'tool',label:'Lecture',detail:{output:'Lu.'}})
  a.store.draft(f.id,1,{text:'Conserver ma saisie.',files:[file]})
  const older=a.store.newThread(alice.id,'Échange classé')
  a.store.editThread(older.id,{archived:true,kairn:{project:'exemple',item:'LIEN',share:true}})
  const plan={id:randomUUID(),agent:alice.id,generation:0,station:b.id,destination:b.p.id}
  const draft={id:f.id,version:2,text:'Sur le poste actif.'}
  return {a,b,alice,f,file,key,older,plan,draft,cut}
}

test('un original de plus de 12 Mio se conserve et se transfère sans être injecté comme texte dans le modèle local',async t=>{
  const {a,b,f,plan}=await setup(t)
  const w=a.station.service.workspace
  const data=Buffer.alloc(13*1024*1024,'a')
  data.write('fin',data.length-3)
  const attached=await w.saveBytes(a.p,'copie.txt',data)
  assert.equal(attached.size,data.length)
  await assert.rejects(w.saveBytes(a.p,'image.png',Buffer.alloc(32*1024*1024+1)),/32 Mio/)
  const file=await w.saveBytes(a.p,'texte.txt',data,'t3:historique')
  a.store.message(f.id,'user','Annexe',{files:[file,attached]})
  const preview=await w.piece(a.p,file.id)
  assert.ok(preview.large&&preview.text.length<data.length)
  await assert.rejects(w.content(a.p,[file],true),/12 Mio/)
  assert.equal((await a.call('prepareTransfer',plan)).status,'ready')
  assert.equal((await a.call('commitTransfer',plan)).status,'done')
  const destination=join(b.dir,'original.txt')
  const dir=b.station.service.workspace.dir
  assert.ok(readFileSync(join(dir,attached.id)).equals(data))
  await exportPiece(dir,file.id,data.length,destination)
  assert.ok(readFileSync(destination).equals(data))
  await assert.rejects(exportPiece(dir,file.id,data.length,destination),/existe déjà/)
  await assert.rejects(exportPiece(dir,'../desktop.db',data.length,destination),/non reconnue/)
})

test('la passation copie seulement le profil, les fils, les pièces et les reçus, et permet un retour',async t=>{
  const {a,b,alice,f,file,key,older,plan,draft}=await setup(t)
  const other=a.store.agent(a.p.id,{kind:'auto',name:'Autre agent'})
  const previous=a.store.pref('prefs')
  a.store.setPref('prefs',{...previous,writer:'configuration privée'})
  const view=await a.call('transferInfo',plan)
  assert.equal(view.threads,2)
  assert.equal(view.files,1)
  assert.equal(view.projects[0].id,b.p.id)
  await assert.rejects(a.station.invoke({name:'prepareTransfer',params:plan},'mobile'),/poste/)
  const prepared=await a.call('prepareTransfer',plan)
  assert.equal(prepared.status,'ready')
  assert.equal(prepared.destinationRoot,b.p.root)
  assert.equal((await a.call('transferInfo',{agent:alice.id})).move.destinationRoot,b.p.root)
  assert.equal((await b.call('tree')).agents.length,0)
  await assert.rejects(a.call('draft',draft),/lecture|transfert/i)
  await assert.rejects(a.call('agent',{project:a.p.id,data:{id:alice.id,name:'Modification tardive'}}),/lecture|transfert/i)
  assert.equal((await a.call('commitTransfer',plan)).status,'done')
  assert.equal((await a.call('commitTransfer',plan)).status,'done')
  assert.equal((await a.call('tree')).agents.find(x=>x.id===alice.id).custody,'retired')
  await assert.rejects(a.call('draft',draft),/lecture|transfert/i)
  assert.equal((await a.call('newThread',{agent:other.id})).agent,other.id)
  await a.close()
  const btree=await b.call('tree')
  assert.equal(btree.agents.length,1)
  assert.equal(btree.groups[0].name,'Direction')
  assert.equal(btree.agents[0].mandate,alice.mandate)
  assert.equal(btree.agents[0].generation,1)
  assert.notEqual(btree.prefs.writer,'configuration privée')
  const received=await b.call('thread',{id:f.id})
  assert.equal(received.draft.text,'Conserver ma saisie.')
  assert.equal(received.messages.at(-1).body,'Vérifié.')
  assert.equal(b.store.job(key).result,received.messages.at(-1).id)
  assert.ok(!JSON.stringify(b.store.job(key)).includes('à exclure'))
  assert.equal((await b.call('piece',{id:b.p.id,file:file.id})).text,'PLAN')
  assert.equal(b.store.getThread(older.id).kairn.share,false)
  const [{id:event}]=b.store.history.steps({id:f.id,turn:key}).rows
  assert.equal(b.store.history.detail({id:f.id,event}).output,'Lu.')
  await b.call('draft',{...draft,generation:1})
  await a.open()
  const back={...plan,station:a.id,destination:a.p.id,id:randomUUID(),generation:1}
  await b.call('prepareTransfer',back)
  await b.call('commitTransfer',back)
  assert.equal((await a.call('thread',{id:f.id})).draft.text,draft.text)
  await assert.rejects(a.call('draft',{...draft,version:3}),/génération|actualis/i)
  await a.call('draft',{...draft,text:'Retour',generation:2,version:3})
  assert.equal(a.store.one('select count(*) n from messages').n,2)
  assert.equal(a.store.one('select count(*) n from files').n,1)
  const archive=join(a.dir,'transferts',alice.id+'.avant-retour')
  assert.equal(statSync(archive).mode&0o777,0o600)
  const rows=readFileSync(archive,'utf8').trimEnd().split('\n').map(l=>JSON.parse(l))
  assert.equal(rows[0][1].id,alice.id)
  assert.equal(rows.filter(([k])=>k==='messages').length,2)
  assert.equal(JSON.parse(rows.find(([k,r])=>k==='threads'&&r.id===f.id)[1].draft).text,'Conserver ma saisie.')
  assert.equal(JSON.parse(rows.find(([k])=>k==='jobs')[1].payload).args.secret,'à exclure')
  assert.equal(Buffer.from(rows.find(([k])=>k==='piece')[1].data,'base64').toString(),'PLAN')
  assert.equal(existsSync(join(b.dir,'transferts',alice.id+'.avant-retour')),false)
  assert.equal(a.store.job(key).result,a.store.thread(f.id).messages.at(-1).id)
  await assert.rejects(b.call('newThread',{agent:alice.id,generation:1}),/lecture|transfert/i)
})

test('après le gel, aucune réponse tardive ne modifie la copie et un abandon conserve le fil',async t=>{
  const {a,b,f,plan,draft,key}=await setup(t)
  await a.call('prepareTransfer',plan)
  a.store.receive(a.p.id,{id:'après gel',replyTo:key,text:'Détail tardif'})
  assert.equal(a.store.inbox(a.p.id).length,1)
  assert.equal(a.store.thread(f.id).messages.length,2)
  const result=await a.call('abortTransfer',plan)
  assert.equal(result.status,'aborted')
  await assert.rejects(a.call('draft',draft),/actualis/i)
  assert.equal(a.store.inbox(a.p.id).length,0)
  assert.equal(a.store.thread(f.id).messages.at(-1).body,'Détail tardif')
  await a.call('abortTransfer',plan)
  await a.call('draft',{...draft,generation:1})
  assert.equal(a.store.thread(f.id).messages.length,3)
  assert.equal((await b.call('tree')).agents.length,0)
  await assert.rejects(a.call('commitTransfer',plan))
  await assert.rejects(a.call('prepareTransfer',plan))
})

test('une coupure avant retrait est récupérable et deux validations ne font qu’une activation',async t=>{
  const {a,b,plan,cut}=await setup(t)
  cut.op='chunk'
  await assert.rejects(a.call('prepareTransfer',plan),/coupure/)
  assert.equal((await b.call('tree')).agents.length,0)
  cut.op=''
  await a.close()
  await a.open()
  assert.equal((await a.call('resumeTransfer',plan)).status,'ready')
  const results=await Promise.allSettled([a.call('commitTransfer',plan),a.call('commitTransfer',plan)])
  assert.ok(results.some(r=>r.status==='fulfilled'&&r.value.status==='done'))
  assert.equal((await b.call('tree')).agents.length,1)
  assert.equal(b.store.one('select count(*) n from messages').n,2)
})

for(const point of ['op','lost'])test('coupure après retrait, reprise de la même activation sans réouverture, '+point,async t=>{
  const {a,b,plan,draft,cut}=await setup(t)
  await a.call('prepareTransfer',plan)
  cut[point]='activate'
  await assert.rejects(a.call('commitTransfer',plan),/coupure|perdue/)
  await assert.rejects(a.call('abortTransfer',plan))
  await assert.rejects(a.call('draft',draft))
  assert.equal((await b.call('tree')).agents.length,point==='lost'?1:0)
  cut[point]=''
  for(const node of [a,b]){await node.close();await node.open()}
  assert.equal((await a.call('resumeTransfer',plan)).status,'done')
  await assert.rejects(a.call('draft',draft))
  assert.equal((await b.call('tree')).agents.length,1)
  assert.equal(b.store.one('select count(*) n from messages').n,2)
})

test('refus avant départ si commande inconnue, pièce absente ou dossier non autorisé',async t=>{
  const {a,b,alice,f,plan,file}=await setup(t)
  await assert.rejects(a.call('prepareTransfer',{...plan,destination:randomUUID()}))
  const key=randomUUID()
  a.store.begin({key,kind:'mission',payload:{target:alice.id},thread:f.id,version:2,text:'Commande'})
  a.store.claim(key)
  a.store.progress(key,'unknown')
  await assert.rejects(a.call('prepareTransfer',plan),/commande|travail|reçu/i)
  a.store.progress(key,'failed')
  rmSync(join(a.dir,'pieces',file.id))
  await assert.rejects(a.call('prepareTransfer',plan),/pièce/i)
  assert.equal((await b.call('tree')).agents.length,0)
})

test('un pair déjà associé ne peut pas activer sans preuve du retrait du propriétaire',async t=>{
  const {a,b,plan}=await setup(t)
  await a.call('prepareTransfer',plan)
  const {meta}=a.store.one('select * from movements where id=?',plan.id)
  await assert.rejects(a.mesh.manage(b.id,{action:'activate',meta}),/preuve|retrait/i)
  assert.equal((await b.call('tree')).agents.length,0)
  await a.call('abortTransfer',plan)
})

test('une pièce altérée après préparation bloque la confirmation et la source peut revenir',async t=>{
  const {a,b,plan,file,draft}=await setup(t)
  await a.call('prepareTransfer',plan)
  appendFileSync(join(b.dir,'transferts',plan.id+'.stage',file.id),'!')
  await assert.rejects(a.call('commitTransfer',plan),/changé/)
  assert.equal((await b.call('tree')).agents.length,0)
  await a.call('abortTransfer',plan)
  await a.call('draft',{...draft,generation:1})
})

test('une adresse extérieure reste distincte et aucune reprise de session n’est supposée',async t=>{
  const {a,b}=await setup(t)
  const address=randomUUID()
  const person=a.store.agent(a.p.id,{name:'Contact historique',address,kind:'contact'})
  const f=a.store.newThread(person.id)
  const plan={id:randomUUID(),agent:person.id,generation:0,station:b.id,destination:b.p.id,mode:'local'}
  const bridge=a.station.service.bridge
  bridge.directory=async()=>[{address,state:'busy'}]
  await assert.rejects(a.call('prepareTransfer',plan),/occupé/)
  bridge.directory=async()=>[{address,state:'connected'}]
  bridge.read=async()=>({tasks:[]})
  bridge.questions=async()=>[{state:'pending'}]
  await assert.rejects(a.call('prepareTransfer',plan),/question/)
  delete bridge.questions
  bridge.read=async()=>({status:'refused'})
  await assert.rejects(a.call('prepareTransfer',plan),/questions/)
  bridge.read=async()=>({status:'ok',items:[{owner:address,state:'submitted'}]})
  await assert.rejects(a.call('prepareTransfer',plan),/question/)
  bridge.read=async(_p,[op])=>op==='questions'?{status:'ok',items:[]}:{total_active:2,items:[{owner:randomUUID()}]}
  await assert.rejects(a.call('prepareTransfer',plan),/incomplète/)
  bridge.read=async(_p,[op])=>op==='questions'?{status:'ok',items:[]}:{total_active:0,items:[]}
  b.station.service.commands.models=async()=>[]
  await assert.rejects(a.call('prepareTransfer',plan),/modèle/)
  b.station.service.commands.models=async()=>['modèle local']
  await a.call('prepareTransfer',plan)
  await a.call('commitTransfer',plan)
  const result=b.store.must('agents',person.id)
  assert.equal(result.kind,'local')
  assert.equal(result.address,null)
  assert.equal(b.store.getThread(f.id).agent,result.id)
  assert.equal(a.store.must('agents',person.id).address,address)
  assert.equal(b.store.one('select count(*) n from jobs').n,0)
})

test('un profil local exige un moteur disponible sur la destination, y compris les choix dans les fils',async t=>{
  const {a,b,plan,f}=await setup(t)
  b.station.service.commands.models=async()=>[]
  await assert.rejects(a.call('prepareTransfer',plan),/modèle local/)
  a.store.run('UPDATE threads SET options=? WHERE id=?',JSON.stringify({localModel:'scénarios:1'}),f.id)
  b.station.service.commands.models=async()=>['autre:2']
  await assert.rejects(a.call('prepareTransfer',plan),/modèle local/)
  assert.equal((await a.call('tree')).agents[0].custody,'active')
  b.station.service.commands.models=async()=>['scénarios:1']
  assert.equal((await a.call('prepareTransfer',plan)).status,'ready')
  assert.equal((await a.call('abortTransfer',plan)).status,'aborted')
})

test('un dossier différent de celui montré bloque la préparation avant le gel',async t=>{
  const {a,b,plan,alice}=await setup(t)
  await assert.rejects(a.call('prepareTransfer',{...plan,destinationRoot:join(b.dir,'autre')}),/dossier/i)
  assert.equal((await a.call('transferInfo',{agent:alice.id})).custody,'active')
  assert.equal((await b.call('tree')).agents.length,0)
})

test('un retour refuse la perte de la sauvegarde avant de retirer le poste actif',async t=>{
  const {a,b,plan,alice}=await setup(t)
  await a.call('prepareTransfer',plan)
  await a.call('commitTransfer',plan)
  const back={...plan,station:a.id,destination:a.p.id,id:randomUUID(),generation:1}
  await b.call('prepareTransfer',back)
  appendFileSync(join(a.dir,'transferts',back.id+'.stage','avant-retour'),'!')
  await assert.rejects(b.call('commitTransfer',back),/changé|sauvegarde/)
  assert.equal((await b.call('transferInfo',{agent:alice.id})).custody,'frozen')
  await b.call('abortTransfer',back)
  assert.equal((await b.call('transferInfo',{agent:alice.id})).custody,'active')
  assert.equal((await a.call('transferInfo',{agent:alice.id})).custody,'retired')
})

test('après annulation, seules les réponses attribuables sortent de la boîte, même après cent arrivées',async t=>{
  const {a,f,plan,key}=await setup(t)
  await a.call('prepareTransfer',plan)
  const matched={id:'certain',replyTo:key,text:'Retour précis'}
  a.store.receive(a.p.id,matched)
  for(let i=0;i<110;++i)a.store.receive(a.p.id,{id:'autre'+i,replyTo:randomUUID(),text:'Sans fil'})
  await a.call('abortTransfer',plan)
  assert.equal(a.store.receive(a.p.id,matched),f.id)
  assert.equal(a.store.thread(f.id).messages.length,3)
  assert.equal(a.store.one('SELECT count(*) n FROM incoming WHERE thread IS NULL').n,110)
})

test('un pair de consultation ne peut ni dresser la liste de transfert ni préparer un départ',async t=>{
  const {a,b,plan}=await setup(t)
  b.config.peers[0].control=false
  await assert.rejects(a.call('transferInfo',plan),/contrôle/)
  await assert.rejects(a.call('prepareTransfer',plan),/contrôle/)
  assert.equal((await a.call('transferInfo',{agent:plan.agent})).custody,'active')
  assert.equal((await b.call('tree')).agents.length,0)
})

test('recevoir un retour du serveur ne lui confère pas le contrôle des navigateurs ou du Mac',async t=>{
  const {a,b,plan,alice}=await setup(t)
  const link=b.config.peers[0]
  link.control=false
  link.receiveTransfers=true
  await assert.rejects(a.mesh.manage(b.id,{action:'issue'}),/contrôle/)
  await assert.rejects(a.mesh.manage(b.id,{action:'list'}),/contrôle/)
  await assert.rejects(a.mesh.manage(b.id,{action:'control',name:'transferInfo',params:{agent:alice.id}}),/contrôle/)
  assert.equal((await a.call('transferInfo',plan)).projects[0].id,b.p.id)
  await a.call('prepareTransfer',plan)
  await a.call('commitTransfer',plan)
  assert.equal((await b.call('transferInfo',{agent:alice.id})).custody,'active')
})

test('les allers-retours numérotent les messages du profil sans multiplier les identifiants',async t=>{
  const {a,b,plan,f,key}=await setup(t)
  let src=a,dst=b
  for(let i=0;i<6;i++){
    const go={...plan,generation:i,station:dst.id,destination:dst.p.id,id:randomUUID()}
    await src.call('prepareTransfer',go)
    await src.call('commitTransfer',go)
    const thread=dst.store.thread(f.id)
    assert.equal(dst.store.job(key).result,thread.messages.at(-1).id)
    assert.ok(thread.messages.at(-1).id<=(i+1)*2)
    const previous=src
    src=dst
    dst=previous
  }
})

test('une passation ne peut pas faire disparaître la protection Silenio',async t=>{
  const {a,b,f,plan}=await setup(t)
  a.store.setSilenioScope('thread:'+f.id,{enabled:true})
  await assert.rejects(a.call('prepareTransfer',plan),/Silenio/)
  assert.equal(a.store.getThread(f.id).draft.text,'Conserver ma saisie.')
  assert.equal(b.store.one('SELECT id FROM threads WHERE id=?',f.id),undefined)
})

test('380 - les images d’étapes suivent le profil une seule fois et un poste ancien refuse avant envoi',async t=>{
  const {a,b,f,plan,key}=await setup(t)
  const manage=a.mesh.manage
  a.mesh.manage=async(to,q)=>{
    const result=await manage(to,q)
    if(q.action==='check')delete result.stepImagesV1
    return result
  }
  const bytes=Buffer.from('89504e470d0a1a0a0000000d49484452','hex')
  const image=await a.station.service.workspace.saveBytes(a.p,'Plan.png',bytes)
  a.store.history.saveImage(f.id,key,'étape',image.id)
  a.store.history.saveStep(f.id,key,{ref:'suite',position:2,time:43,kind:'tool',label:'Comparer',detail:{output:'Lu.'}})
  a.store.history.saveImage(f.id,key,'suite',image.id)
  assert.equal((await a.call('transferInfo',plan)).files,2)
  await assert.rejects(a.call('prepareTransfer',plan),/images des étapes/)
  assert.equal(a.store.one('SELECT count(*) n FROM movements').n,0)
  a.mesh.manage=manage
  for(const [src,dest,q] of [[a,b,plan],[b,a,{...plan,station:a.id,destination:a.p.id,id:randomUUID(),generation:1}]]){
    await src.call('prepareTransfer',q)
    await src.call('commitTransfer',q)
    assert.equal(dest.store.one('SELECT count(*) n FROM step_images WHERE thread=? AND file=?',f.id,image.id).n,2)
    assert.equal(dest.store.one('SELECT count(*) n FROM files').n,2)
    assert.deepEqual((await dest.station.service.workspace.pieceBinary(dest.p,image.id)).bytes,bytes)
  }
})

test('380 - les profils sans images d’étapes restent compatibles avec les postes anciens',async t=>{
  const {a,plan}=await setup(t)
  const manage=a.mesh.manage
  a.mesh.manage=async(to,q)=>{
    const result=await manage(to,q)
    if(q.action==='check')delete result.stepImagesV1
    return result
  }
  assert.equal((await a.call('prepareTransfer',plan)).status,'ready')
  await a.call('abortTransfer',plan)
})

test('un original de 50 Mio reste au départ si le poste ancien ne sait pas le lire, puis passe intact',async t=>{
  const {a,b,f,plan}=await setup(t)
  const data=Buffer.alloc(50*1024*1024,27)
  const file=await a.station.service.workspace.saveBytes(a.p,'archives.zip',data)
  a.store.message(f.id,'user','Dossier',{files:[file]})
  const manage=a.mesh.manage
  a.mesh.manage=async(to,q)=>{
    const result=await manage(to,q)
    return q.action==='check'?{status:result.status,root:result.root}:result
  }
  await assert.rejects(a.call('prepareTransfer',plan),/Mettez à jour/)
  assert.equal(a.store.one('SELECT count(*) n FROM movements').n,0)
  a.mesh.manage=manage
  assert.equal((await a.call('prepareTransfer',plan)).status,'ready')
  assert.equal((await a.call('commitTransfer',plan)).status,'done')
  assert.ok(readFileSync(join(b.station.service.workspace.dir,file.id)).equals(data))
})

test('363 - une pièce directe accompagne son profil par blocs uniquement sur un poste compatible',async t=>{
  const {a,b,f,plan}=await setup(t)
  const {truncateSync,writeFileSync}=await import('node:fs')
  const w=a.station.service.workspace
  const path=join(a.dir,'archive.zip')
  writeFileSync(path,'grand fichier')
  truncateSync(path,50*1024*1024+29)
  const file=await w.attach(a.p,path)
  a.store.message(f.id,'user','Grande pièce',{files:[file]})
  const manage=a.mesh.manage
  a.mesh.manage=async(to,q)=>{
    const result=await manage(to,q)
    return q.action==='check'?{status:result.status,root:result.root,fileBytes:50*1024*1024}:result
  }
  await assert.rejects(a.call('prepareTransfer',plan),/Mettez à jour/)
  assert.equal(a.store.one('SELECT count(*) n FROM movements').n,0)
  a.mesh.manage=manage
  assert.equal((await a.call('prepareTransfer',plan)).status,'ready')
  assert.equal((await a.call('commitTransfer',plan)).status,'done')
  const dest=b.station.service.workspace
  await dest.verifySource(file.id)
  assert.equal(dest.directSource(file.id).digest,w.directSource(file.id).digest)
})

test('382 - un résultat sans preuve d’arrêt du même tour bloque le changement de poste',async t=>{
  const {a,b,plan,cut}=await setup(t)
  const agent=a.store.agent(a.p.id,{kind:'auto',name:'Pilote'})
  const f=a.store.newThread(agent.id)
  plan.agent=agent.id
  const key=randomUUID(),task=randomUUID(),child=randomUUID()
  a.store.begin({key,kind:'mission',payload:{target:agent.id},thread:f.id,version:0,text:'Vérifier le quai'})
  a.store.claim(key)
  a.store.progress(key,'finished',{task,child,body:'Résultat conservé.',details:{round:2,available:true}})
  b.store.editProject(b.p.id,{settings:{bridget:true}})
  b.station.service.bridge.authorize=async()=>({})
  const receipt={task_id:task,child_agent_id:child,round:2,status:'result_available',factual_summary:{stop_confirmed:false}}
  a.station.service.bridge.call=async(_p,name,args)=>{
    assert.equal(name,'bridget_task_status')
    assert.deepEqual(args,{task_id:task})
    return receipt
  }
  await assert.rejects(a.call('prepareTransfer',plan),/arrêt/)
  receipt.factual_summary.stop_confirmed=true
  assert.equal((await a.call('prepareTransfer',plan)).status,'ready')
  receipt.round=3
  await assert.rejects(a.call('commitTransfer',plan),/arrêt/)
  assert.equal((await b.call('tree')).agents.length,0)
  receipt.round=2
  cut.lost='activate'
  await assert.rejects(a.call('commitTransfer',plan),/réponse perdue/)
  await assert.rejects(a.call('abortTransfer',plan),/déjà cédé/)
  cut.lost=''
  assert.equal((await a.call('resumeTransfer',plan)).status,'done')
  assert.equal(b.store.thread(f.id).messages.at(-1).body,'Résultat conservé.')
  assert.equal(b.store.job(key).payload.transferred,true)
  assert.equal(b.store.one('SELECT generation FROM profile_address_changes WHERE profile=?',agent.id).generation,1)
  assert.equal(b.store.pref('personalAddress:'+agent.id,null),null)
  const back={...plan,id:randomUUID(),generation:1,station:a.id,destination:a.p.id}
  a.store.editProject(a.p.id,{settings:{bridget:true}})
  a.station.service.bridge.authorize=async()=>({})
  b.station.service.bridge.call=async()=>assert.fail('Un reçu importé ne désigne pas une session sur ce poste.')
  assert.equal((await b.call('prepareTransfer',back)).status,'ready')
  assert.equal((await b.call('abortTransfer',back)).status,'aborted')
  assert.equal(b.store.one('SELECT generation FROM profile_address_changes WHERE profile=?',agent.id).generation,2)
  assert.equal(b.store.thread(f.id).messages.length,2)
})

test('382 - le contact de terminal sans projet reste vérifiable, une coupure ne vaut pas retrait',async t=>{
  const {a,b,plan}=await setup(t)
  const address=randomUUID(),agent=a.store.agent(a.p.id,{kind:'contact',name:'Terminal',address})
  const f=a.store.newThread(agent.id)
  plan.agent=agent.id
  b.store.editProject(b.p.id,{settings:{bridget:true}})
  b.station.service.bridge.directory=async()=>[{address,state:'connected'}]
  const bridge=a.station.service.bridge
  let connected=true
  bridge.directory=async(_p,all,age,recipient)=>all&&age===0&&recipient===address&&connected?[{address,state:'connected'}]:[]
  bridge.questions=async()=>[]
  bridge.read=async()=>({total_active:0,items:[]})
  assert.equal((await a.call('prepareTransfer',plan)).status,'ready')
  connected=false
  await assert.rejects(a.call('commitTransfer',plan),/occupé|disponibilité/)
  assert.equal((await b.call('tree')).agents.length,0)
  connected=true
  assert.equal((await a.call('commitTransfer',plan)).status,'done')
  assert.equal(b.store.getThread(f.id).agent,agent.id)
  assert.equal(b.store.must('agents',agent.id).address,address)
  assert.equal(b.store.one('SELECT count(*) n FROM jobs').n,0)
})
