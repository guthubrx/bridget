import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'

// Brancher seulement un profil d'essai vide. Aucun accès à la source du compte.
export function attachSample(post,start){
  const dir=join(post.dir,'source-fictive')
  mkdirSync(dir)
  const sample=archiveSample(dir,start)
  const archive=post.station.service.archive
  archive.source=sample.source
  archive.identify=keys=>keys.map(k=>sample.ids[k])
  post.station.sync.available=()=>50*1024**3
  return sample
}
async function ensureProjectsView(ui){
  await ui.locator('.as-nav-stack [data-act=navView], .as-nav-stack [data-act=foldProject]').first().waitFor()
  const btn=ui.locator('[data-act=navView][data-id=projects]')
  if(await btn.count()&&await btn.getAttribute('aria-pressed')!=='true')await btn.click()
}
export async function visibleUpdate(ui,post,sample){
  const [a]=post.store.all('SELECT id,project FROM agents WHERE address=?',sample.ids.a)
  await ensureProjectsView(ui)
  const section=ui.locator('[data-act=foldProject][data-id="'+a.project+'"]')
  await section.waitFor()
  if(await section.getAttribute('aria-expanded')==='false')await section.click()
  // Un changement sur le poste peut être signalé pendant un clic. La liste
  // reste identique, le bouton doit survivre jusqu’au relâchement.
  const target=ui.locator('[data-act=agent][data-id="'+a.id+'"]')
  await target.hover()
  await ui.mouse.down()
  try{
    const attached=await target.evaluate(async el=>{
      const {go}=await import(new URL('ui.mjs',location.href).href)
      await go('refresh')
      return el.isConnected
    })
    assert.equal(attached,true,'La lecture a remplacé la ligne de l’agent pendant le clic.')
  }finally{await ui.mouse.up()}
  await ui.getByText('Après la séparation',{exact:true}).first().waitFor()
  const start=performance.now()
  const text='Message publié pendant la consultation.'
  sample.turn('a',5,[{...sample.user,text},{...sample.final,text:'La dernière réponse est ici.'}])
  await ui.getByText(text,{exact:true}).first().waitFor({timeout:9500})
  await ui.getByText('La dernière réponse est ici.',{exact:true}).first().waitFor()
  console.log('Question et réponse visibles sans recharger en '+Math.round(performance.now()-start)+' ms.')
}

export const prefix='orchestration_v2_projection_'

export async function visibleProject(ui,post,sample,capture){
  const [pilot]=post.store.all('SELECT id,project FROM agents WHERE address=?',sample.ids.b)
  const open=id=>ui.evaluate(async id=>{
    const {go}=await import(new URL('ui.mjs',location.href).href)
    await go('refresh')
    await go('profile',id)
  },id)
  await open(pilot.id)
  await ui.locator('.profile h2').waitFor()
  assert.equal(await ui.getByText('Projet Twinz · Répertoire plans', {exact:false}).count(),0)
  await capture(false)
  const draft='Conserver les consignes en cours de rédaction.'
  await ui.locator('.profile [name=mandate]').fill(draft)
  const update=sample.db.prepare('UPDATE '+prefix+'threads SET payload_json=? WHERE thread_id=?')
  update.run(JSON.stringify({group:{id:randomUUID(),name:'Twinz'}}),'a')
  update.run(JSON.stringify({group:{id:randomUUID(),name:'Twinz / D3D'}}),'b')
  await ui.waitForFunction(async id=>{
    const {api}=await import(new URL('ui.mjs',location.href).href)
    const snapshot=await api.tree()
    const a=snapshot.agents.find(a=>a.id===id)
    return snapshot.businessProjects.some(p=>p.id===a?.business_project&&p.name==='Twinz')
  },pilot.id)
  await ui.evaluate(async()=>{
    const {go}=await import(new URL('ui.mjs',location.href).href)
    await go('refresh')
  })
  await ui.getByText('Projet Twinz · Répertoire plans',{exact:false}).waitFor()
  assert.equal(await ui.locator('.profile [name=mandate]').inputValue(),draft)
  await open(pilot.id)
  await ui.getByText('Projet Twinz · Répertoire plans',{exact:false}).waitFor()
  assert.equal(post.store.must('agents',pilot.id).project,pilot.project)
  await capture(true)
}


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
    await ensureProjectsView(ui)
    const section=ui.locator('[data-act=foldProject][data-id="'+f.project+'"]')
    await section.waitFor()
    if(await section.getAttribute('aria-expanded')==='false')await section.click()
    await ui.click('[data-act=agent][data-id="'+f.agent+'"]')
    const state=ui.locator('.feed .emptyHome')
    await state.waitFor()
    await capture()
    assert.match(await state.innerText(),/Récupération des messages/)
    assert.doesNotMatch(await state.innerText(),/premier message/)
    assert.doesNotMatch(await ui.locator('.connectionNote').innerText(),/Envoi à cet agent désactivé/)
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

// Un résultat de la requête précédente est déjà à l’écran. La frappe suivante
// et Entrée précèdent la réponse du service, comme sur une liaison distante.
export async function visibleSearch(ui,post,capture){
  const field=ui.locator('#find')
  await ensureProjectsView(ui)
  const group=ui.locator('.as-nav-stack [data-act="foldGroup"][aria-expanded="true"]').filter({hasText:'Études'}).first()
  await group.click()
  await ui.locator('.as-nav-stack [data-act="foldGroup"][aria-expanded="false"]').filter({hasText:'Études'}).first().waitFor()
  await field.fill('Contrôle des plans')
  await ui.locator('.as-nav-stack [data-act=clear]').waitFor()
  const results=ui.locator('.as-nav-stack .hit,.as-nav-stack .person')
  assert.equal(await results.filter({hasText:'Contrôle des plans'}).count(),1,'Un fil retrouvé par son nom ne doit pas figurer une deuxième fois sous les agents.')
  const query='Message publié pendant'
  const {commands}=post.station.service
  const list=commands.list,requests=[]
  const gate=Promise.withResolvers()
  const sent=Promise.withResolvers()
  const timeout=setTimeout(()=>sent.reject(Error('La demande de recherche manque.')),7000)
  const state=()=>post.store.one('SELECT (SELECT count(*) FROM jobs) missions,(SELECT count(*) FROM threads) fils')
  const before=state()
  commands.list=async params=>{
    if(params?.query){
      requests.push(params.query)
      if(params.query===query)sent.resolve()
      await gate.promise
    }
    return list(params)
  }
  try{
    await field.evaluate((input,term)=>{
      input.focus()
      input.value=''
      for(const char of term){
        input.value+=char
        input.dispatchEvent(new Event('input',{bubbles:true}))
      }
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))
    },query)
    await sent.promise
    await capture(false)
    assert.equal(await field.inputValue(),query)
    assert.equal(await results.count(),0)
  }finally{
    gate.resolve()
    clearTimeout(timeout)
    commands.list=list
  }
  await ui.getByText('Message publié pendant la consultation.',{exact:true}).first().waitFor()
  assert.equal(await field.inputValue(),'')
  assert.deepEqual(requests,[query])
  assert.deepEqual(state(),before)
  await ui.locator('.as-nav-stack [data-act="foldProject"]').first().waitFor()
  const selected=ui.locator('.as-nav-stack [aria-current="true"]').first()
  await selected.waitFor()
  assert.ok(await selected.evaluate(el=>{
    const stack=el.closest('.as-nav-stack').getBoundingClientRect()
    const box=el.getBoundingClientRect()
    return box.top>=stack.top-1&&box.bottom<=stack.bottom+1
  }),'L’agent retrouvé doit être visible après le dépliage.')
  await capture(true)
  // Changer d’avis pendant la recherche ne doit jamais rouvrir le fil précédent.
  await field.fill('Contrôle des plans')
  await field.press('Escape')
  assert.equal(await field.inputValue(),'')
  assert.equal(await ui.getByText('Message publié pendant la consultation.',{exact:true}).count(),1)
}

export function archiveSample(dir,start=1600000000000){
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
  const ids={},stamp=n=>new Date(start+n*1000).toISOString()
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
