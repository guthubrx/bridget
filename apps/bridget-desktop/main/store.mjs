import { DatabaseSync } from 'node:sqlite'
import { chmodSync, lstatSync, mkdirSync, existsSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { custody,installCustody,writable } from './custody.mjs'
import { History,passageReader } from './history.mjs'

export const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
export function requireThat(condition,message) {
  if (!condition) throw Error(message)
}
export function line(value, max=180) {
  requireThat(typeof value==='string' && value.trim() && !/\p{Cc}/u.test(value) && value.length<=max,'Nom manquant, trop long ou invalide.')
  return value.trim()
}
const bit = value => value ? 1:0
const json = JSON.stringify
const empty = () => ({text:'',files:[]})
const decode = row => {
  if (!row) return row
  const result={...row}
  for(const key of ['pilot','favorite','archived','collapsed','manual','seen']) if (key in result) result[key]=Boolean(row[key])
  for(const key of ['options','links','draft','handoff','history','payload','details','settings','files','events','meta','kairn']) {
    if(typeof row[key]==='string') result[key]=JSON.parse(row[key])
  }
  return result
}
const terminal = new Set(['finished','cancelled','refused','failed'])
const inFlight = ['prepared','emitted','accepted','working','decision','delivered','unknown','paused']

export class Store {
  constructor(file) {
    if (file!==':memory:') {
      mkdirSync(dirname(file),{recursive:true,mode:0o700})
      if(existsSync(file)) requireThat(lstatSync(file).isFile(),'Base locale invalide.')
    }
    this.db=new DatabaseSync(file)
    this.statements=new Map()
    this.db.function('fold',{deterministic:true},s=>s.toLowerCase().normalize('NFC'))
    if (file!==':memory:') chmodSync(file,0o600)
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS prefs(key TEXT PRIMARY KEY, settings TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, root TEXT NOT NULL UNIQUE,
        common TEXT NOT NULL, identity TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}', collapsed INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS groups_local(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects,
        name TEXT NOT NULL, parent TEXT REFERENCES groups_local, collapsed INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects, groupId TEXT REFERENCES groups_local,
        name TEXT NOT NULL, kind TEXT NOT NULL, address TEXT, pilot INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0,
        mandate TEXT DEFAULT '', options TEXT DEFAULT '{}', lifetime TEXT NOT NULL, UNIQUE(project,address));
      CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects, agent TEXT NOT NULL REFERENCES agents,
        target TEXT NOT NULL REFERENCES agents, title TEXT NOT NULL, manual INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0,
        archived INTEGER DEFAULT 0, updated INTEGER NOT NULL, draft TEXT NOT NULL, version INTEGER DEFAULT 0, options TEXT DEFAULT '{}',
        handoff TEXT DEFAULT 'null', history TEXT DEFAULT '[]', kairn TEXT DEFAULT 'null');
      CREATE INDEX IF NOT EXISTS by_agent ON threads(agent,archived,updated DESC);
      CREATE INDEX IF NOT EXISTS by_recent ON threads(archived,favorite DESC,updated DESC);
      CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads, role TEXT NOT NULL,
        body TEXT NOT NULL, time INTEGER NOT NULL, job TEXT, files TEXT DEFAULT '[]', summary TEXT, meta TEXT DEFAULT '{}');
      CREATE INDEX IF NOT EXISTS by_thread ON messages(thread,id DESC);
      CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(thread UNINDEXED,body,tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS message_search AFTER INSERT ON messages BEGIN
        INSERT INTO search(rowid,thread,body) VALUES(new.id,new.thread,new.body);
      END;
      CREATE TABLE IF NOT EXISTS jobs(key TEXT PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads, project TEXT NOT NULL REFERENCES projects,
        kind TEXT NOT NULL, phase TEXT NOT NULL, payload TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, task TEXT, remoteId TEXT,
        child TEXT, result INTEGER REFERENCES messages, details TEXT DEFAULT '{}', events TEXT DEFAULT '[]');
      CREATE INDEX IF NOT EXISTS by_request ON jobs(project,remoteId);
      CREATE INDEX IF NOT EXISTS by_task ON jobs(project,task);
      CREATE INDEX IF NOT EXISTS by_job_thread ON jobs(thread,started DESC);
      CREATE TABLE IF NOT EXISTS incoming(project TEXT NOT NULL REFERENCES projects, id TEXT NOT NULL, payload TEXT NOT NULL,
        thread TEXT REFERENCES threads, time INTEGER NOT NULL, PRIMARY KEY(project,id));
      CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects, name TEXT NOT NULL,
        mime TEXT NOT NULL, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS alerts(id TEXT PRIMARY KEY, thread TEXT REFERENCES threads, body TEXT NOT NULL, time INTEGER NOT NULL, seen INTEGER DEFAULT 0);
      UPDATE jobs SET phase='failed',ended=unixepoch()*1000,details='{"error":"Réponse interrompue sur ce poste. Votre question reste dans le fil."}' WHERE kind='local' AND phase IN ('working','emitted');
      UPDATE jobs SET phase='unknown' WHERE phase='emitted';
      UPDATE jobs SET phase='refused', details='{"error":"Fermeture avant transmission. Le texte est récupérable."}' WHERE phase='prepared';
    `)
    this.history=new History(this)
    installCustody(this)
    this.db.exec('PRAGMA user_version=2')
  }
  close(){if(this.db.isOpen) this.db.close()}
  transaction(fn) {
    if(this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {const value=fn();this.db.exec('COMMIT');return value}
    catch(e){this.db.exec('ROLLBACK');throw e}
  }
  // Les mêmes écritures d'une conversation réutilisent leurs requêtes.
  statement(sql){
    if(!this.statements.has(sql)){
      if(this.statements.size>=128)this.statements.delete(this.statements.keys().next().value)
      this.statements.set(sql,this.db.prepare(sql))
    }
    return this.statements.get(sql)
  }
  all(sql,...args){return this.statement(sql).all(...args).map(decode)}
  one(sql,...args){return decode(this.statement(sql).get(...args))}
  run(sql,...args){return this.statement(sql).run(...args)}
  must(table,id) {
    const row=this.one('SELECT * FROM '+table+' WHERE id=?',id)
    requireThat(row, 'Élément introuvable dans ce projet.')
    return row
  }
  pref(key,fallback={}) {return this.one('SELECT settings FROM prefs WHERE key=?',key)?.settings ?? fallback}
  setPref(key,settings) {
    this.run('INSERT OR REPLACE INTO prefs(key,settings) VALUES (?,?)',key,json(settings))
    return settings
  }
  project(root,common=root,name=basename(root)||root){
    const previous=this.one('SELECT * FROM projects WHERE root=?',root)
    if(previous) {
      requireThat(previous.common===common && uuid(previous.identity),'Le dossier ou son identité a changé. Vérifiez le projet.')
      return previous
    }
    const sibling=this.one('SELECT identity FROM projects WHERE common=?',common)
    const id=randomUUID(),identity=sibling?sibling.identity:randomUUID()
    requireThat(uuid(identity),'Identité de projet manquante. Connexion suspendue.')
    this.run('INSERT INTO projects(id,name,root,common,identity) VALUES(?,?,?,?,?)',id,line(name),root,common,identity)
    return this.must('projects',id)
  }
  editProject(id,patch){
    const prev=this.must('projects',id)
    this.run('UPDATE projects SET name=?,settings=?,collapsed=? WHERE id=?',line(patch.name??prev.name),json(patch.settings??prev.settings),bit(patch.collapsed??prev.collapsed),id)
    return this.must('projects',id)
  }
  group(project,data){
    const prev=data.id?this.must('groups_local',data.id):{id:randomUUID(),project}
    const row={...prev,...data}
    requireThat(prev.project===project,'Groupe d’un autre projet.')
    const visited=new Set([row.id])
    for(let id=row.parent;id;) {
      requireThat(!visited.has(id),'Ce classement créerait une boucle.')
      visited.add(id)
      const parent=this.must('groups_local',id)
      requireThat(parent.project===project,'Groupe d’un autre projet.')
      id=parent.parent
    }
    this.run(`INSERT INTO groups_local(id,project,name,parent,collapsed) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,parent=excluded.parent,collapsed=excluded.collapsed`,
      prev.id,project,line(row.name),row.parent||null,bit(row.collapsed))
    return this.must('groups_local',prev.id)
  }
  ungroup(id){
    const g=this.must('groups_local',id)
    this.transaction(()=>{
      this.run('UPDATE agents SET groupId=? WHERE groupId=?',g.parent,id)
      this.run('UPDATE groups_local SET parent=? WHERE parent=?',g.parent,id)
      this.run('DELETE FROM groups_local WHERE id=?',id)
    })
  }
  agent(project,data){
    const old=data.id?this.must('agents',data.id):{project,id:randomUUID(),kind:'auto',lifetime:'persistent'}
    const row={...old,...data}
    requireThat(old.project===project,'Agent d’un autre projet.')
    const address=row.address||null
    requireThat(['auto','local','contact'].includes(row.kind),'Type de profil inconnu.')
    requireThat(row.kind==='contact'?uuid(address):!address,'Identifiant complet de l’agent nécessaire.')
    if (data.id) requireThat(row.kind===old.kind && address===old.address,'L’identité est fixe. Choisissez un autre agent dans la saisie.')
    if (row.groupId) requireThat(this.must('groups_local',row.groupId).project===project,'Groupe d’un autre projet.')
    if (address && !data.id) {
      const match=this.one('SELECT * FROM agents WHERE project=? AND address=?',project,address)
      if(match) return match
    }
    requireThat(typeof (row.mandate??'')==='string' && (row.mandate??'').length<=8000,'Consignes trop longues.')
    requireThat(['persistent','temporary'].includes(row.lifetime),'Durée de vie invalide.')
    this.run(`INSERT INTO agents(id,project,name,kind,address,groupId,pilot,favorite,mandate,options,lifetime) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,groupId=excluded.groupId,pilot=excluded.pilot,
      favorite=excluded.favorite,mandate=excluded.mandate,options=excluded.options,lifetime=excluded.lifetime`,
      old.id,project,line(row.name),row.kind,address,row.groupId||null,bit(row.pilot),bit(row.favorite),row.mandate??'',json(row.options??{}),row.lifetime)
    return this.must('agents',old.id)
  }
  tree() {
    return {
      projects:this.all('SELECT * FROM projects ORDER BY rowid'),
      groups:this.all('SELECT * FROM groups_local ORDER BY rowid'),
      agents:this.all(`SELECT a.*,COALESCE(c.state,'active') custody,COALESCE(c.generation,0) generation,c.peer,c.move,(SELECT id FROM threads t WHERE t.agent=a.id AND archived=0 ORDER BY updated DESC,rowid DESC LIMIT 1) AS latest,
        EXISTS(SELECT 1 FROM threads d WHERE d.agent=a.id AND archived=0 AND
          (length(json_extract(d.draft,'$.text'))>0 OR json_array_length(d.draft,'$.files')>0)) AS hasDraft FROM agents a LEFT JOIN custody c ON c.agent=a.id ORDER BY a.pilot DESC,a.favorite DESC,a.rowid`),
      alerts:this.all('SELECT * FROM alerts ORDER BY time DESC LIMIT 80'),
      jobs:this.pendingJobs(),
      prefs:this.pref('prefs'),view:this.pref('view')
    }
  }
  pendingJobs(){
    return this.all(`SELECT key,thread,project,kind,phase,child,task,started,
       (SELECT agent FROM threads t WHERE t.id=jobs.thread) AS owner,
       substr(json_extract(payload,'$.question'),1,160) AS question,
       CASE WHEN phase='decision' THEN substr(json_extract(details,'$.pending[0].summary'),1,240) END AS summary FROM jobs
       WHERE phase NOT IN ('finished','cancelled','failed','refused')
       ORDER BY phase IN ('decision','paused','unknown') DESC,started DESC LIMIT 200`)
  }
  newThread(agent,title='Nouvel échange') {
    const id=randomUUID(),a=this.must('agents',agent)
    writable(this,agent)
    this.run('INSERT INTO threads(id,project,agent,target,title,updated,draft) VALUES(?,?,?,?,?,?,?)',id,a.project,agent,agent,line(title),Date.now(),json(empty()))
    return this.getThread(id)
  }
  getThread(id){return this.must('threads',id)}
  editThread(id,patch){
    const row=this.getThread(id)
    this.run('UPDATE threads SET title=?,manual=?,archived=?,favorite=?,kairn=? WHERE id=?',
      line(patch.title??row.title),bit(patch.manual??(patch.title!==undefined||row.manual)),bit(patch.archived??row.archived),
      bit(patch.favorite??row.favorite),json('kairn' in patch?patch.kairn:row.kairn),id)
    return this.getThread(id)
  }
  changeTarget(id,target,options={},context=''){
    const f=this.getThread(id),a=this.must('agents',target)
    writable(this,target)
    requireThat(a.project===f.project,'Choisissez un agent du même projet.')
    requireThat(typeof context==='string' && context.length<=12000,'Contexte trop long.')
    const history=f.history.concat({target:f.target,options:f.options,handoff:f.handoff}).slice(-10)
    this.run('UPDATE threads SET target=?,options=?,handoff=?,history=? WHERE id=?',target,json(options),json(context),json(history),id)
    return this.getThread(id)
  }
  contextHistory(thread,target,limit){
    // null = poursuivre. Même vide, un extrait choisi ouvre un nouveau contexte.
    // La demande d'origine décide de l'ordre. Une réponse arrivée en retard ne
    // franchit donc pas la limite posée lors de la passation.
    if(thread.handoff!=null)return []
    return this.all(`SELECT m.role,m.body FROM messages m JOIN jobs j ON m.job=j.key
      WHERE m.thread=?1 AND j.thread=?1 AND j.kind IN ('local','mission')
        AND json_extract(j.payload,'$.target')=?2
        AND j.rowid>=COALESCE((SELECT rowid FROM jobs
          WHERE thread=?1 AND kind IN ('local','mission')
            AND json_extract(payload,'$.target')=?2 AND json_type(payload,'$.handoff')='text'
          ORDER BY rowid DESC LIMIT 1),0)
      ORDER BY m.id DESC LIMIT ?3`,{1:thread.id,2:target,3:limit}).reverse()
  }
  goBack(id){
    const f=this.getThread(id),prev=f.history.pop()
    requireThat(prev,'Aucune exécution précédente.')
    this.run('UPDATE threads SET target=?,options=?,handoff=?,history=? WHERE id=?',prev.target,json(prev.options),json(prev.handoff),json(f.history),id)
    return this.getThread(id)
  }
  draft(id,version,draft){
    draft={files:[],...draft}
    requireThat(typeof draft.text==='string' && draft.text.length<=150000 && Array.isArray(draft.files) && draft.files.length<=12,'Brouillon trop volumineux.')
    const change=this.run('UPDATE threads SET draft=?, version=version+1 WHERE id=? AND version=?',json(draft),id,version)
    if(change.changes!==1)throw Object.assign(Error('Brouillon modifié ailleurs. Choisissez la version à conserver.'),{status:409})
    return {version:version+1}
  }
  list({project,agent,archived=false,query='',offset=0,favorites=false,drafts=false}={}) {
    let sql=`SELECT t.id,t.agent,t.project,t.target,t.title,t.updated,t.favorite,t.archived,a.name FROM threads t JOIN agents a ON t.agent=a.id WHERE 1=1`
    const args=[]
    if(drafts===true){
      sql=`SELECT t.id,t.agent,t.project,t.target,t.title,t.version,json_remove(t.options,'$.reason') AS options
        FROM threads t JOIN agents a ON t.target=a.id
        WHERE t.archived=0 AND a.kind='auto' AND a.project=t.project
          AND (length(trim(json_extract(t.draft,'$.text')))>0 OR json_array_length(t.draft,'$.files')>0)`
    }
    if(archived!==null){sql+=' AND t.archived=?';args.push(bit(archived))}
    if(favorites) sql+=' AND t.favorite=1'
    if(project){sql+=' AND t.project=?';args.push(project)}
    if(agent){sql+=' AND t.agent=?';args.push(agent)}
    const q=query.trim().slice(0,140)
    if(q){
      sql+=' AND (instr(fold(t.title),fold(?)) OR t.agent IN (SELECT id FROM agents WHERE instr(fold(name),fold(?)))'
      args.push(q,q)
      if(q.length>=3){
        // La colonne thread du moteur de recherche n’est pas indexée. Demander
        // uniquement les identifiants, puis s’arrêter à la première occurrence
        // dans chaque fil. Le + unaire évite que SQLite essaie chaque paire
        // (fil, résultat) au lieu de parcourir les seuls index des messages.
        sql+=' OR EXISTS (SELECT 1 FROM messages m WHERE m.thread=t.id AND +m.id IN (SELECT rowid FROM search WHERE search MATCH ?))'
        args.push('"'+q.replaceAll('"','""')+'"')
      }
      sql+=')'
    }
    // Une ligne témoin suffit. Un total exact relirait tous les résultats à chaque frappe.
    const size=40
    const start=Number.isSafeInteger(offset)&&offset>0?offset:0
    sql+=' ORDER BY t.favorite DESC,t.updated DESC,t.rowid DESC LIMIT ? OFFSET ?'
    const rows=this.all(sql,...args,size+1,start)
    const next=rows.length>size?start+size:null
    if(next!==null)rows.pop()
    return {rows,previous:start?Math.max(0,start-size):null,next}
  }
  message(thread,role,body,{time=Date.now(),job=null,files=[],meta={}}={}) {
    const r=this.run('INSERT INTO messages(thread,role,body,time,job,files,meta) VALUES(?,?,?,?,?,?,?)',thread,role,body,time,job,json(files),json(meta))
    this.run('UPDATE threads SET updated=? WHERE id=?',Date.now(),thread)
    return r.lastInsertRowid
  }
  thread(id,before,around) {
    const f=this.getThread(id)
    const anchor=(before||around)?this.one('SELECT id,time FROM messages WHERE thread=? AND id=?',id,before||around):null
    if(before||around)requireThat(anchor,'Le point de lecture n’appartient pas à ce fil.')
    const messages=anchor?this.all('SELECT * FROM messages WHERE thread=? AND (time,id)<(?,?) ORDER BY time DESC,id DESC LIMIT ?',
      id,anchor.time,anchor.id,around?20:60).reverse():
      this.all('SELECT * FROM messages WHERE thread=? ORDER BY time DESC,id DESC LIMIT 60',id).reverse()
    if(around)messages.push(...this.all('SELECT * FROM messages WHERE thread=? AND (time,id)>=(?,?) ORDER BY time,id LIMIT 40',id,anchor.time,anchor.id))
    const keys=[...new Set(messages.map(m=>m.job).filter(Boolean))]
    const jobs=keys.length?this.all('SELECT * FROM jobs WHERE thread=? AND key IN ('+keys.map(()=>'?').join(',')+') ORDER BY started',id,...keys):[]
    const first=messages[0],last=messages.at(-1)
    const lease=custody(this,f.agent)
    const turn=around&&messages.find(m=>m.id===around)?.meta?.turn
    const point=turn&&passageReader(this.db)(id,turn)
    return {...f,messages,jobs,...(around?{passage:point?.message===around?point.focus:null}:{}),generation:lease.generation,custody:lease.state,origin:this.one('SELECT source,originRoot,fetched FROM origins WHERE thread=?',id),
      hasOlder:Boolean(first&&this.one('SELECT 1 FROM messages WHERE thread=? AND (time,id)<(?,?) LIMIT 1',id,first.time,first.id)),
      hasNewer:Boolean(around&&last&&this.one('SELECT 1 FROM messages WHERE thread=? AND (time,id)>(?,?) LIMIT 1',id,last.time,last.id))}
  }
  job(key){return this.one('SELECT * FROM jobs WHERE key=?',key)}
  begin({key,thread,kind,payload,text,version,consume=true,files=[]}){
    return this.transaction(()=>{
      requireThat(uuid(key) && !this.job(key),'Cette demande est déjà enregistrée.')
      const f=this.getThread(thread)
      writable(this,f.agent)
      writable(this,f.target)
      requireThat(!f.archived,'Rouvrez cet échange avant d’écrire.')
      requireThat(!consume || (version===f.version && f.target===payload.target),'La saisie ou le destinataire a changé. Vérifiez le message.')
      requireThat(!consume || !this.one(`SELECT key FROM jobs WHERE thread=? AND kind<>'delegate' AND phase IN ('prepared','emitted','unknown') LIMIT 1`,thread),'Vérifiez d’abord le reçu de la demande en attente.')
      const t=Date.now()
      this.run('INSERT INTO jobs(key,thread,project,kind,phase,payload,started) VALUES(?,?,?,?,?,?,?)',key,thread,f.project,kind,'prepared',json(payload),t)
      this.message(thread,'user',text,{job:key,files,time:t,meta:{target:payload.target}})
      if(consume) {
        this.draft(thread,version,empty())
        this.run("UPDATE threads SET handoff='null',options='{}' WHERE id=?",thread)
      }
      if(!f.manual && f.title==='Nouvel échange') {
        const title=text.replace(/\p{Cc}+/gu,' ').trim().slice(0,86) || files[0]?.name
        if(title) this.editThread(thread,{title,manual:false})
      }
      return this.job(key)
    })
  }
  claim(key){
    return this.run("UPDATE jobs SET phase='emitted' WHERE key=? AND phase='prepared'",key).changes===1
  }
  progress(key,phase,{task,remoteId,child,events,details={},body,meta}={}){
    return this.transaction(()=>{
      const old=this.job(key)
      requireThat(old && (terminal.has(phase)||inFlight.includes(phase)) && phase!=='prepared' && phase!=='emitted','Transition de demande invalide.')
      if(terminal.has(old.phase)) return old
      requireThat(!old.task || !task || old.task===task,'La référence de mission a changé.')
      let result=old.result
      if(body && phase==='finished' && !result) {
        result=this.message(old.thread,'assistant',body,{job:key,meta:{target:old.payload.target,...meta}})
      }
      this.run(`UPDATE jobs SET phase=?,task=?,remoteId=?,child=?,events=?,details=?,ended=?,result=? WHERE key=?`,
        phase,task??old.task,remoteId??old.remoteId,child??old.child,json(events??old.events),json({...old.details,...details}),
        terminal.has(phase)?Date.now():null,result,key)
      if((phase==='decision' || terminal.has(phase)) && old.phase!==phase){
        this.notify(key+':'+phase,old.thread,phase==='decision'?'Décision attendue':phase==='finished'?'Réponse disponible':phase==='cancelled'?'Mission annulée':'Envoi à vérifier')
      }
      this.resolveWaiting(old.project)
      return this.job(key)
    })
  }
  recordIntervention(key,note){
    const current=this.job(key)
    const events=[...current.events,{type:'note',time:Date.now(),text:note.text}].slice(-120)
    this.run('UPDATE jobs SET events=?,details=? WHERE key=?',json(events),json({...current.details,actionReceipt:note}),key)
    return this.job(key)
  }
  // Un journal complète la réponse, sans toucher à son reçu, à son état ni à sa date.
  recordJournal(source,page){
    if(!this.db.isOpen)return false
    return this.transaction(()=>this.writeJournal(source,page))
  }
  writeJournal(source,page){
    const j=this.job(source.key)
    if(!j||j.child!==source.child||j.remoteId!==source.remoteId||j.task!==source.task)return false
    const details={...j.details,journalUnavailable:!page}
    let events=j.events
    if(page){
      details.next=Math.max(details.next||0,page.next)
      details.journalPartial=Boolean(details.journalPartial||page.partial||page.events.some(e=>e.partial))
      const body=j.result?this.must('messages',j.result).body.trim():null
      const seen=new Set(events.map(e=>e.seq))
      const additions=[]
      for(const e of page.events){
        if(!Number.isSafeInteger(e.seq)||e.type==='note'&&e.text.trim()===body)continue
        this.history.saveStep(j.thread,j.key,{ref:String(e.seq),position:e.seq,time:e.time||j.started,kind:e.type,
          status:e.failed?'failed':'completed',label:e.text,detail:{text:e.text,input:e.input,output:e.output}})
        if(seen.has(e.seq))continue
        seen.add(e.seq)
        const text=e.text.slice(0,e.type==='note'?6000:800),output=e.output?.slice(0,2500)
        if(text!==e.text||output!==e.output||e.input)details.more=true
        additions.push({type:e.type,kind:e.kind,text,output,seq:e.seq,time:e.time,failed:e.failed})
      }
      events=events.concat(additions).filter(e=>e.type!=='note'||e.text.trim()!==body).sort((a,b)=>a.seq-b.seq).slice(-120)
      details.steps=this.one('SELECT count(*) AS n FROM steps WHERE thread=? AND turn=?',j.thread,j.key).n
    }
    const changed=json(events)!==json(j.events)
    if(!changed&&json(details)===json(j.details))return false
    this.run('UPDATE jobs SET events=?,details=? WHERE key=?',json(events),json(details),j.key)
    return changed||details.journalUnavailable!==j.details.journalUnavailable||details.journalPartial!==j.details.journalPartial
  }
  notify(id,thread,body){
    const category=id.endsWith(':decision')?'permission':id.endsWith(':finished')?'resultat':'incident'
    if(this.pref('prefs').channels?.[category]!=='coupe')
      this.run('INSERT OR IGNORE INTO alerts(id,thread,body,time) VALUES(?,?,?,?)',id,thread,body,Date.now())
  }
  markSeen(thread){this.run('UPDATE alerts SET seen=1 WHERE thread=?',thread)}
  inbox(project){
    return this.all('SELECT id,payload,time FROM incoming WHERE project=? AND thread IS NULL ORDER BY time DESC LIMIT 100',project)
  }
  resolveWaiting(project,after){
    if(after===undefined){
      for(const entry of this.inbox(project))this.route(project,entry.payload)
      return
    }
    // À l’annulation, traiter toute la période gelée, sans relire la boîte historique.
    let cursor=after
    for(;;){
      const rows=this.all('SELECT rowid,payload FROM incoming WHERE project=? AND thread IS NULL AND rowid>? ORDER BY rowid LIMIT 100',
        project,cursor)
      for(const entry of rows)this.route(project,entry.payload)
      if(rows.length<100)return
      cursor=rows.at(-1).rowid
    }
  }
  route(project,m){
    const ref=m.replyTo||null
    if(!ref && !m.task) return null
    const matches=this.all(`SELECT key,thread,phase,kind,payload,task,child FROM jobs WHERE project=? AND
      ((? IS NOT NULL AND (remoteId=? OR key=?)) OR (? IS NOT NULL AND task=?)) ORDER BY started DESC LIMIT 2`,
      project,ref,ref,ref,m.task||null,m.task||null)
    if(matches.length!==1) return null
    const job=matches[0]
    if(job.payload.transferred||custody(this,this.getThread(job.thread).agent).state!=='active')return null
    if(m.task && job.task && job.task!==m.task) return null
    if(m.from && (job.payload.address||job.child) && m.from!==(job.payload.address||job.child)) return null
    if(!this.run('UPDATE incoming SET thread=? WHERE project=? AND id=? AND thread IS NULL',job.thread,project,m.id).changes)return null
    if(!terminal.has(job.phase) && !m.notice && (job.kind==='message'||(m.task&&m.task===job.task))){
      this.progress(job.key,'finished',{body:m.text,meta:{sender:m.from,receipt:m.id}})
    }else if(!m.task || m.notice){
      this.message(job.thread,'assistant',m.text,{meta:{sender:m.from,receipt:m.id}})
    }
    return job.thread
  }
  receive(project,m){
    return this.transaction(()=>{
      requireThat(m.id && typeof m.text==='string','Retour sans référence.')
      const result=this.run('INSERT OR IGNORE INTO incoming(project,id,payload,time) VALUES(?,?,?,?)',project,m.id,json(m),Date.now())
      if(!result.changes) return this.one('SELECT thread FROM incoming WHERE project=? AND id=?',project,m.id).thread
      return this.route(project,m)
    })
  }
  attachIncoming(project,id,thread){
    this.transaction(()=>{
      requireThat(this.getThread(thread).project===project,'Cet échange appartient à un autre projet.')
      const m=this.one('SELECT * FROM incoming WHERE id=? AND project=? AND thread IS NULL',id,project)
      requireThat(m,'Réception déjà rattachée ou absente.')
      this.run('UPDATE incoming SET thread=? WHERE id=? AND project=?',thread,id,project)
      this.message(thread,'assistant',m.payload.text,{meta:{sender:m.payload.from,receipt:id}})
    })
  }
}
