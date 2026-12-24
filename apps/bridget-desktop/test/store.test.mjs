import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bridget-store-'))
  const file = join(dir,'desktop.db')
  const s = new Store(file)
  t.after(() => {s.close(); rmSync(dir,{recursive:true,force:true})})
  const p = s.project('/repo', '/repo/.git')
  const agent = s.agent(p.id, {name:'Pilote',pilot:true,kind:'auto'})
  const f = s.newThread(agent.id)
  return {s,p,agent,f,file}
}

test('un même dépôt garde une présence, un agent du projet reste unique', t => {
  const {s,p,agent,file} = setup(t)
  assert.equal(statSync(file).mode & 0o077,0)
  assert.equal(s.project('/repo','/repo/.git').id,p.id)
  const other = s.project('/worktree','/repo/.git')
  assert.equal(p.identity,other.identity)
  const a = s.group(p.id,{name:'Direction'})
  const b = s.group(p.id,{name:'Bâtiments',parent:a.id})
  const c = s.group(p.id,{name:'Équipe',parent:b.id})
  assert.throws(()=>s.group(p.id,{id:a.id,name:a.name,parent:c.id}),/boucle/)
  assert.throws(()=>s.agent(other.id,{name:'Copie',groupId:b.id,kind:'auto'}),/groupe/i)
  assert.throws(()=>s.agent(p.id,{name:'Copie',address:'123',kind:'contact'}),/identifiant/i)
  const address=randomUUID()
  const ref = s.agent(p.id,{name:'Sol',address,kind:'contact'})
  assert.equal(s.agent(p.id,{name:'Sol',address,kind:'contact'}).id,ref.id)
  assert.equal(s.agent(p.id,{...agent,groupId:c.id,mandate:'Lire les pièces'}).groupId,c.id)
  assert.equal(s.tree().agents.length,2)
  assert.equal(s.tree().groups.length,3)
})

test('brouillon, retour arrière, changement de fil et horodatage survivent', t=>{
  const {s,p,f,file,agent}=setup(t)
  const another=s.agent(p.id,{name:'Secours',kind:'local'})
  const draft={text:'Précision',files:[{id:'piece',name:'A'}]}
  assert.equal(s.draft(f.id,0,draft).version,1)
  assert.throws(()=>s.draft(f.id,0,{text:'conflit'}), /modifié/)
  s.changeTarget(f.id,another.id,{effort:'low'},'Contexte choisi')
  assert.equal(s.getThread(f.id).target,another.id)
  s.goBack(f.id)
  assert.equal(s.getThread(f.id).target,agent.id)
  const f2=s.newThread(agent.id)
  assert.notEqual(f.id,f2.id)
  s.editThread(f2.id,{archived:true,favorite:true})
  s.close()
  const next=new Store(file)
  assert.deepEqual(next.getThread(f.id).draft,draft)
  assert.equal(next.list({agent:agent.id}).rows[0].id,f.id)
  assert.equal(next.list({archived:true}).rows[0].favorite,true)
  next.close()
})

test('recherche paginée dans les archives et dans les messages',t=>{
  const {s,f,agent}=setup(t)
  s.message(f.id,'assistant','Vérification du passage final')
  s.transaction(()=>{
    for(let i=0;i<2000;i++){
      const n=s.newThread(agent.id,'Rue des Écoles '+i)
      s.editThread(n.id,{archived:true})
    }
  })
  assert.equal(s.list({archived:true}).rows.length,40)
  const page=s.list({archived:true,offset:40,query:'écoles'}).rows
  assert.equal(page.length,40)
  assert.equal(s.list({archived:true,query:'écoles 1999'}).rows[0].title,'Rue des Écoles 1999')
  assert.equal(s.list({archived:true,query:'E\u0301COLES 1999'}).rows[0].title,'Rue des Écoles 1999')
  assert.equal(s.list({archived:true,query:'pILOte'}).rows.length,40)
  const other=s.project('/autre')
  assert.deepEqual(s.list({archived:true,query:'pilote',project:other.id}).rows,[])
  assert.equal(s.list({query:'passage final'}).rows[0].id,f.id)
  assert.deepEqual(s.list({query:"' OR 1 = 1"}).rows,[])
})

test('une expression très fréquente ne mélange ni les fils ni les projets',t=>{
  const {s,p,f,agent}=setup(t)
  const old=s.newThread(agent.id,'Ancien dossier')
  const other=s.project('/ailleurs')
  const person=s.agent(other.id,{name:'Voirie',kind:'auto'})
  const external=s.newThread(person.id)
  s.transaction(()=>{
    for(let i=0;i<180;i++)s.message(external.id,'user','Rapport commun '+i)
    s.message(f.id,'assistant','Rapport commun local')
    s.message(f.id,'user','Rapport commun demandé')
    s.message(old.id,'assistant','Rapport commun conservé')
    s.editThread(old.id,{archived:true})
  })
  const query='commun'
  assert.deepEqual(s.list({query,project:p.id}).rows.map(row=>row.id),[f.id])
  assert.deepEqual(s.list({query,project:p.id,archived:true}).rows.map(row=>row.id),[old.id])
  assert.equal(s.list({query,archived:null}).rows.length,3)
  assert.equal(s.history.find({id:f.id,query}).rows.length,2)
  assert.deepEqual(s.history.find({id:f.id,query,humans:true}).rows.map(row=>row.snippet),['Rapport commun demandé'])
  assert.deepEqual(s.history.find({id:f.id,query:'commun conservé'}).rows,[])
  assert.equal(s.history.find({id:external.id,query,offset:175}).rows.length,5)
})

test('une dernière page pleine clôt la recherche et conserve le retour aux résultats',t=>{
  const {s,agent}=setup(t)
  s.transaction(()=>{
    for(let i=0;i<80;i++)s.editThread(s.newThread(agent.id,'Rapport '+i).id,{archived:true})
  })
  const filters={query:'rapport',archived:true}
  const first=s.list(filters)
  assert.equal(first.next,40)
  assert.equal(first.previous,null)
  const last=s.list({...filters,offset:first.next})
  assert.equal(last.rows.length,40)
  assert.equal(last.previous,0)
  assert.equal(last.next,null)
  assert.equal(new Set([...first.rows,...last.rows].map(f=>f.id)).size,80)
  const one=s.newThread(agent.id,'Rapport suivant')
  s.editThread(one.id,{archived:true})
  const partial=s.list({...filters,offset:80})
  assert.equal(partial.rows.length,1)
  assert.equal(partial.previous,40)
  assert.equal(partial.next,null)
  s.editThread(one.id,{archived:false})
  const vanished=s.list({...filters,offset:80})
  assert.equal(vanished.previous,40)
  assert.equal(vanished.rows.length,0)
  assert.equal(vanished.next,null)
})

test('coupure après émission, reprise sans deuxième émission, réponse tardive ciblée',t=>{
  const {s,f,file,agent}=setup(t)
  const key=randomUUID()
  const q={key,thread:f.id,kind:'mission',payload:{target:agent.id,question:'Vérifier'},text:'Vérifier',version:0}
  const job=s.begin(q)
  assert.equal(job.phase,'prepared')
  assert.ok(s.claim(key))
  assert.equal(s.claim(key),false)
  assert.throws(()=>s.begin({...q,text:'altéré'}))
  assert.throws(()=>s.begin({...q,key:randomUUID()}))
  s.close()
  const next=new Store(file)
  assert.equal(next.job(key).phase,'unknown')
  assert.equal(next.claim(key),false)
  const other=next.newThread(agent.id)
  const task=randomUUID()
  next.progress(key,'accepted',{task})
  assert.equal(next.job(key).task,task)
  const reply={id:randomUUID(),task,text:'Réponse du premier échange'}
  assert.equal(next.receive(next.getThread(f.id).project,reply),f.id)
  next.receive(next.getThread(f.id).project,reply)
  assert.equal(next.thread(f.id).messages.length,2)
  assert.equal(next.thread(other.id).messages.length,0)
  assert.equal(next.job(key).phase,'finished')
  next.progress(key,'working',{})
  assert.equal(next.job(key).phase,'finished')
  next.close()
})

test('un message orphelin et un reçu hors projet ne devinent jamais le fil',t=>{
  const {s,p,f}=setup(t)
  const m={id:randomUUID(),text:'sans référence'}
  s.receive(p.id,m);s.receive(p.id,m)
  assert.equal(s.inbox(p.id).length,1)
  assert.equal(s.thread(f.id).messages.length,0)
  assert.throws(()=>s.attachIncoming(s.project('/ailleurs').id,m.id,f.id))
  s.attachIncoming(p.id,m.id,f.id)
  assert.equal(s.thread(f.id).messages.length,1)
  assert.deepEqual(s.inbox(p.id),[])
})

test('un brouillon présente ses contraintes de placement, jamais sa saisie ni son motif',t=>{
  const {s,p,f,agent}=setup(t)
  const other=s.newThread(agent.id)
  s.draft(f.id,0,{text:'privé',files:[]})
  s.run('UPDATE threads SET options=? WHERE id=?',JSON.stringify({account:'fixe',reason:'privé'}),f.id)
  s.draft(other.id,0,{text:'',files:[{name:'privé'}]})
  const read=()=>s.list({drafts:true,project:p.id}).rows
  assert.equal(read().length,2)
  assert.doesNotMatch(JSON.stringify(read()),/privé/)
  assert.equal(read().find(d=>d.id===f.id).options.account,'fixe')
  s.editThread(other.id,{archived:true})
  assert.equal(read().length,1)
  s.draft(f.id,1,{text:'',files:[]})
  assert.deepEqual(read(),[])
})
