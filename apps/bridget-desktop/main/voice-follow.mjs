import { requireThat,uuid } from './validation.mjs'
import { writable } from './custody.mjs'

const fresh=10*60*1000
const maxFollows=24
const peerPrefix=/^[a-z0-9][a-z0-9-]{0,47}:(?:desktop:)?/
const listenerId=value=>typeof value==='string'&&uuid(value.replace(peerPrefix,''))

export class VoiceFollow {
  constructor(store){
    this.s=store
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS voice_routes(thread TEXT PRIMARY KEY REFERENCES threads ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS voice_listeners(
        thread TEXT NOT NULL REFERENCES voice_routes ON DELETE CASCADE,
        device TEXT NOT NULL,since INTEGER NOT NULL,PRIMARY KEY(thread,device));
      CREATE INDEX IF NOT EXISTS voice_listener_device ON voice_listeners(device,thread);
      CREATE TABLE IF NOT EXISTS voice_heard(
        thread TEXT NOT NULL,device TEXT NOT NULL,answer TEXT NOT NULL,played INTEGER NOT NULL,
        PRIMARY KEY(thread,device,answer),FOREIGN KEY(thread,device) REFERENCES voice_listeners ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS voice_heard_age ON voice_heard(played);
    `)
  }
  managed(thread){
    return Boolean(this.s.one('SELECT 1 FROM voice_routes WHERE thread=?',thread))
  }
  routes(device,now=Date.now()){
    return this.s.all(`SELECT l.thread,l.since FROM voice_listeners l
      JOIN threads t ON t.id=l.thread AND t.archived=0 AND COALESCE(t.snoozed_until,0)<=?
      LEFT JOIN custody c ON c.agent=t.agent
      WHERE l.device=? AND coalesce(c.state,'active')='active'`,now,device)
  }
  set({device,thread,mode},now){
    const s=this.s,f=s.getThread(thread)
    requireThat(!f.archived,'Rouvrez cette conversation pour modifier son écoute.')
    writable(s,f.agent)
    requireThat(['transfer','also','stop'].includes(mode),'Choisissez où écouter cette conversation.')
    s.transaction(()=>{
      if(mode==='stop'){
        s.run('DELETE FROM voice_listeners WHERE thread=? AND device=?',thread,device)
        return
      }
      const exists=s.one('SELECT 1 FROM voice_listeners WHERE thread=? AND device=?',thread,device)
      const registered=s.one(`SELECT count(*) AS n FROM voice_listeners l
        JOIN threads t ON t.id=l.thread
        LEFT JOIN custody c ON c.agent=t.agent
        WHERE l.device=? AND t.archived=0 AND coalesce(c.state,'active')='active'`,device)?.n||0
      requireThat(exists||registered<maxFollows,'Arrêtez l’écoute d’une autre conversation sur cet appareil.')
      s.run('INSERT OR IGNORE INTO voice_routes(thread) VALUES (?)',thread)
      if(mode==='transfer')s.run('DELETE FROM voice_listeners WHERE thread=? AND device<>?',thread,device)
      s.run('INSERT OR IGNORE INTO voice_listeners(thread,device,since) VALUES (?,?,?)',thread,device,now)
    })
  }
  next(route,device,now){
    // L'archive fournit la vraie conclusion d'un fil importé. Le reçu
    // provisoire de sa remise ne doit pas faire parler le même tour deux fois.
    return this.s.one(`
      SELECT m.id,m.thread,m.time,coalesce(json_extract(m.meta,'$.turn'),'message:'||m.id) answer
      FROM messages m LEFT JOIN jobs j ON j.key=m.job
      WHERE m.thread=? AND m.time>=? AND m.role='assistant' AND length(trim(m.body))>0
        AND max(m.time,coalesce(json_extract(m.meta,'$.ended'),0))>=?
        AND NOT coalesce(json_extract(m.meta,'$.partial'),0) AND NOT coalesce(json_extract(m.meta,'$.inherited'),0)
        AND coalesce(json_extract(m.meta,'$.status'),'completed')='completed'
        AND (coalesce(j.kind,'')<>'message' OR NOT EXISTS
          (SELECT 1 FROM origins WHERE thread=m.thread AND source='t3'))
        AND NOT EXISTS (SELECT 1 FROM voice_heard h WHERE h.thread=m.thread AND h.device=?
          AND h.answer=coalesce(json_extract(m.meta,'$.turn'),'message:'||m.id))
      ORDER BY m.time,m.id LIMIT 1`,route.thread,now-fresh,route.since,device)
  }
  request({device,action,thread,mode,id,scope,detail},now=Date.now()){
    requireThat(listenerId(device),'Impossible de reconnaître cet appareil.')
    if(action==='set'){
      this.set({device,thread,mode},now)
      return {threads:this.routes(device,now).map(row=>row.thread)}
    }
    if(scope!==undefined)requireThat(action==='poll'&&Array.isArray(scope)&&scope.length<=4&&
      scope.every(t=>typeof t==='string'&&uuid(t)),'Zones de lecture incorrectes.')
    const routes=this.routes(device,now).filter(r=>!scope||scope.includes(r.thread))
    const threads=routes.map(row=>row.thread)
    if(action==='poll'){
      const pending=routes.map(route=>this.next(route,device,now)).filter(Boolean)
        .sort((a,b)=>a.time-b.time||a.id-b.id)[0]
      const next=pending?{id:pending.id,thread:pending.thread}:null
      if(next&&detail===true)Object.assign(next,{time:pending.time,agent:this.s.getThread(pending.thread).agent})
      return {threads,next}
    }
    requireThat(action==='claim'&&Number.isSafeInteger(id),'Demande de lecture invalide.')
    const selected=routes.find(row=>row.thread===thread)
    const item=selected&&this.next(selected,device,now)
    if(item?.id!==id)return {threads,claimed:false}
    const s=this.s
    return s.transaction(()=>{
      s.run('DELETE FROM voice_heard WHERE played<?',now-2*fresh)
      const claimed=s.run('INSERT OR IGNORE INTO voice_heard(thread,device,answer,played) VALUES (?,?,?,?)',
        thread,device,item.answer,now).changes===1
      return {threads,claimed}
    })
  }
}
