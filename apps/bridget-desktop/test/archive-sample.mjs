import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'

// Brancher seulement un profil d'essai vide. Aucun accès à la source du compte.
export function attachSample(post){
  const dir=join(post.dir,'source-fictive')
  mkdirSync(dir)
  const sample=archiveSample(dir)
  const archive=post.station.service.archive
  archive.source=sample.source
  archive.identify=keys=>keys.map(k=>sample.ids[k])
  return sample
}
export async function visibleUpdate(ui,post,sample){
  const [a]=post.store.all('SELECT id,project FROM agents WHERE address=?',sample.ids.a)
  const section=ui.locator('[data-act=foldProject][data-id="'+a.project+'"]')
  await section.waitFor()
  if(await section.getAttribute('aria-expanded')==='false')await section.click()
  await ui.click('[data-act=agent][data-id="'+a.id+'"]')
  await ui.getByText('Après la séparation',{exact:true}).first().waitFor()
  const start=performance.now()
  const text='Message publié pendant la consultation.'
  sample.turn('a',5,[{...sample.user,text},{...sample.final,text:'La dernière réponse est ici.'}])
  await ui.getByText(text,{exact:true}).first().waitFor({timeout:9500})
  await ui.getByText('La dernière réponse est ici.',{exact:true}).first().waitFor()
  console.log('Question et réponse visibles sans recharger en '+Math.round(performance.now()-start)+' ms.')
}

export const prefix='orchestration_v2_projection_'

// Suspendre uniquement la lecture du premier tour de cette source fictive.
// La fenêtre doit indiquer la première copie et afficher le texte dès son arrivée.
export async function visibleHistory(ui,post,sample,capture){
  const {archive}=post.station.service
  const original=archive.copyTurn
  const gate=Promise.withResolvers(),waiting=Promise.withResolvers()
  const timeout=setTimeout(()=>waiting.reject(Error('Le rattrapage du fil ne démarre pas.')),12000)
  archive.copyTurn=async function(reader,p,f,run,...args){
    if(run.run_id==='e1'){
      waiting.resolve(f)
      await gate.promise
    }
    return original.call(this,reader,p,f,run,...args)
  }
  const text='Le contrôle a bien été effectué hier.'
  try{
    sample.thread('e')
    sample.db.exec("UPDATE "+prefix+"threads SET project_id='one',title='Contrôle des plans' WHERE thread_id='e'")
    sample.turn('e',1,[{...sample.user,text:'Où en est le contrôle des plans ?'},{...sample.final,text}])
    sample.turn('e',2,[])
    const f=await waiting.promise
    await ui.reload({waitUntil:'domcontentloaded'})
    const section=ui.locator('[data-act=foldProject][data-id="'+f.project+'"]')
    await section.waitFor()
    if(await section.getAttribute('aria-expanded')==='false')await section.click()
    await ui.click('[data-act=agent][data-id="'+f.agent+'"]')
    const state=ui.locator('.feed .emptyHome')
    await state.waitFor()
    await capture()
    assert.match(await state.innerText(),/Récupération des messages/)
    assert.doesNotMatch(await state.innerText(),/premier message/)
    assert.match(await ui.locator('.connectionNote').innerText(),/Envoi à cet agent désactivé/)
    assert.equal(await ui.locator('#send').isDisabled(),true)
  }finally{
    clearTimeout(timeout)
    archive.copyTurn=original
    gate.resolve()
  }
  await ui.getByText(text,{exact:true}).first().waitFor({timeout:9500})
  assert.equal(await ui.getByText(text,{exact:true}).count(),1)
  assert.equal(await ui.locator('.feed .emptyHome').count(),0)
}

export function archiveSample(dir){
  const source=join(dir,'statev2.sqlite')
  const db=new DatabaseSync(source)
  db.exec(`CREATE TABLE projection_projects(project_id TEXT PRIMARY KEY,workspace_root TEXT,deleted_at TEXT);
    INSERT INTO projection_projects VALUES('one','/atelier',NULL),('two','/plans',NULL);
    CREATE TABLE `+prefix+`threads(thread_id TEXT PRIMARY KEY,project_id TEXT,title TEXT,archived_at TEXT,deleted_at TEXT,
      created_at TEXT,updated_at TEXT,payload_json TEXT,fork_run_ids_json TEXT);
    CREATE TABLE `+prefix+`runs(run_id TEXT PRIMARY KEY,thread_id TEXT,ordinal INTEGER,provider TEXT,status TEXT,
      requested_at TEXT,completed_at TEXT,payload_json TEXT);
    CREATE TABLE `+prefix+`turn_items(turn_item_id TEXT PRIMARY KEY,thread_id TEXT,run_id TEXT,ordinal INTEGER,type TEXT,status TEXT,
      updated_at TEXT,payload_json TEXT,inline_work_output INTEGER)`)
  const ids={},stamp=n=>new Date(1600000000000+n*1000).toISOString()
  function thread(id,p={},runs=null,archived=null){
    ids[id]=randomUUID()
    db.prepare('INSERT INTO '+prefix+'threads VALUES(?,?,?,?,?,?,?,?,?)').run(id,id==='a'?'one':'two','Pilote',archived,null,
      stamp(0),stamp(200),JSON.stringify({group:{name:'Études / Plans'},...p}),JSON.stringify(runs))
  }
  function turn(thread,n,items,status='completed'){
    const run=thread+n
    db.prepare('INSERT INTO '+prefix+'runs VALUES(?,?,?,?,?,?,?,?)').run(run,thread,n,'moteur',status,stamp(n*10),stamp(n*10+9),JSON.stringify({startedAt:stamp(n*10)}))
    items.forEach((v,i)=>{
      const p={id:run+'-'+i,threadId:thread,runId:run,startedAt:stamp(n*10+i),status:'completed',...v}
      db.prepare('INSERT INTO '+prefix+'turn_items VALUES(?,?,?,?,?,?,?,?,?)').run(p.id,thread,run,i,p.type,p.status,p.startedAt,JSON.stringify(p),0)
    })
  }
  const user={type:'user_message',createdBy:'user',creationSource:'web',text:'Question initiale'}
  const final={type:'assistant_message',text:'Réponse complète',phase:'final_answer'}
  thread('a')
  thread('b',{forkedFrom:{type:'run',threadId:'a',runId:'a1'}},['a1'])
  thread('c',{forkedFrom:{type:'run',threadId:'a',runId:'a1'}},null,stamp(400))
  thread('d',{lineage:{relationshipToParent:'subagent'}})
  const file={id:randomUUID(),name:'Plan.txt',sizeBytes:4,mimeType:'text/plain'}
  const path=join(dir,'attachments',file.id+'.txt')
  mkdirSync(join(dir,'attachments'))
  writeFileSync(path,'PLAN')
  turn('a',1,[{...user,attachments:[file]},{type:'reasoning',text:'hors périmètre'},
    {...final,phase:'commentary',text:'Je compare les fichiers.'},{type:'command_execution',input:'lire',output:'A'.repeat(22000)+'xyz'},final])
  turn('a',2,[{...user,text:'Après la séparation'}])
  turn('b',3,[{...user,text:'Question suivante'},final])
  return {source,db,ids,path,file,thread,turn,user,final}
}
