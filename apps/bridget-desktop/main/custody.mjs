// Une seule ligne par agent, modifiée dans les mêmes transactions que ses
// données. Les gardes SQLite protègent aussi les travaux hors fenêtre.
import { AsyncLocalStorage } from 'node:async_hooks'
import { requireThat } from './validation.mjs'

const locked='Transfert en cours ou terminé. Cette copie est en lecture seule.'
const stale='Le poste responsable a changé. Actualisez le fil avant de poursuivre.'
const byId=new Set(['editThread','removeThread','draft','appendExcerpt','changeTarget','back','link'])
const byThread=new Set(['promoteMessage','terminalModel','terminalOptions','missionDialogue','migrationPreview','send','previewProtected','sendProtected','queueOffline','fork','attachIncoming','silenioForget','writeCode'])
const context=new AsyncLocalStorage()

export function installCustody(store){
  store.writes=new Map()
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS custody(
      agent TEXT PRIMARY KEY REFERENCES agents, generation INTEGER NOT NULL CHECK(generation>=0),
      state TEXT NOT NULL CHECK(state IN ('active','frozen','retired')), peer TEXT NOT NULL, move TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS movements(
      id TEXT PRIMARY KEY,agent TEXT NOT NULL,peer TEXT NOT NULL,direction TEXT NOT NULL,
      status TEXT NOT NULL,meta TEXT NOT NULL,updated INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS one_move ON movements(agent)
      WHERE status IN ('frozen','ready','retired','receiving','staged');
  `)
  store.db.function('expected_generation',agent=>{
    const command=context.getStore()
    return command?.agent===agent?command.generation:-1
  })
  // Seul le changement d'état local peut lever le gel. Un travail commencé
  // avant la passation conserve sa génération après une attente asynchrone.
  const key={agents:'@.id',threads:'@.agent',messages:'',jobs:'',waiting:'',steps:'',turns:'',origins:''}
  for(const [table,value] of Object.entries(key)){
    for(const action of ['INSERT','UPDATE','DELETE']){
      const row=action==='DELETE'?'old':'new'
      const agent=value?value.replace('@',row):'(SELECT agent FROM threads WHERE id='+row+'.thread)'
      const checks=`EXISTS(SELECT 1 FROM custody c WHERE c.agent=`+agent+
        ` AND (c.state<>'active' OR expected_generation(c.agent) NOT IN (-1,c.generation)))`
      store.db.exec('CREATE TEMP TRIGGER guard_'+table+'_'+action+' BEFORE '+action+' ON main.'+table+
        ' WHEN '+checks+" BEGIN SELECT RAISE(ABORT,'"+locked+"'); END;")
    }
  }
}

export function custody(store,id){
  return store.one('SELECT state,generation,peer,move FROM custody WHERE agent=?',id)||{state:'active',generation:0}
}
export function writable(store,id,generation){
  const lease=custody(store,id)
  requireThat(lease.state==='active',locked)
  if(generation!==undefined)requireThat(lease.generation===generation,stale)
  return lease
}
export function guardCommand(store,{name,params:q},execute){
  let agent
  if(name==='agent')agent=q.data?.id
  else if(['profileMailbox','profileWakeInfo','profileWake'].includes(name))agent=q.profile
  else if(name==='newThread')agent=q.agent
  else if(name==='decision'&&q.kind==='maintainer')agent=q.agent
  else if(byId.has(name))agent=store.getThread(q.id).agent
  else if(byThread.has(name))agent=store.getThread(q.thread).agent
  else if(name==='held'){
    const row=store.waiting.one(q.id)
    agent=store.getThread(row.thread).agent
    writable(store,row.target)
  }else if(name==='intervene'&&q.control!==undefined){
    agent=store.getThread(q.thread).agent
  }else if(name==='intervene'||name==='decision'&&q.key){
    const job=store.job(q.key)
    if(job)agent=store.getThread(job.thread).agent
  }else if(name==='transform'||name==='silenioRestoreMessage'){
    const message=store.must('messages',q.id)
    agent=store.getThread(message.thread).agent
  }else if(name==='silenioSaveScope'&&typeof q.scope==='string'){
    if(q.scope.startsWith('agent:'))agent=q.scope.slice('agent:'.length)
    else if(q.scope.startsWith('thread:'))agent=store.getThread(q.scope.slice('thread:'.length)).agent
  }
  if(name==='changeTarget')writable(store,q.target)
  if(['send','sendProtected','previewProtected','queueOffline'].includes(name))writable(store,store.getThread(q.thread).target)
  if(!agent)return execute()
  const generation=q.generation??0
  writable(store,agent,generation)
  store.writes.set(agent,(store.writes.get(agent)||0)+1)
  return context.run({agent,generation},async()=>{
    try{return await execute()}
    finally{
      const remain=store.writes.get(agent)-1
      if(remain)store.writes.set(agent,remain)
      else store.writes.delete(agent)
    }
  })
}
