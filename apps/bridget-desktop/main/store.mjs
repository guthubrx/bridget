import {lastProgress,progressDelay} from '../renderer/message-state.mjs'
import {checkFileCount} from '../renderer/piece-limits.mjs'
import {checkDraft,checkInstructions,checkHandoff} from '../renderer/text-size.mjs'
import { installPersonalWakes } from './personal-wake.mjs'
import { identifyMail } from './personal-inbox.mjs'
import { installProfileAddresses } from './profile-addresses.mjs'
import {headingLists,readingScopes} from '../renderer/sidebar-state.mjs'
import {waitingStates} from '../renderer/turn-states.mjs'
import {guardText} from '../renderer/secret-text.mjs'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { custody,installCustody,writable } from './custody.mjs'
import { History,passageReader } from './history.mjs'
import { conclusion } from './story.mjs'
import { fork,previewMigration,startConversation,nameBranch,references } from './branches.mjs'
import { Waiting } from './waiting.mjs'
import { VoiceFollow } from './voice-follow.mjs'

import { uuid,requireThat } from './validation.mjs'
export { uuid,requireThat }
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
  for(const key of ['pilot','favorite','archived','collapsed','manual','seen','manual_label_override','manual_name_override','quick_access','hasArchived']) if (key in result) result[key]=Boolean(row[key])
  if ('snoozed_until' in result || 'latestSnoozedUntil' in result) {
    result.snoozedUntil=Number(row.snoozed_until??row.latestSnoozedUntil??0)||0
  }
  for(const key of ['lastActivity','lastChoice','options','links','draft','handoff','history','payload','details','settings','files','events','meta','kairn','forkedFrom']) {
    if(typeof row[key]==='string') result[key]=JSON.parse(row[key])
  }
  return result
}
const toInspect="kind!='local' AND phase NOT IN ('finished','cancelled','failed','refused','emitted')"
const terminal = new Set(['finished','cancelled','refused','failed'])
const inFlight = ['prepared','emitted','accepted','working','decision','delivered','unknown','paused']

export function isExternalFts(db){
  const sql=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='search'").get()?.sql||''
  return sql.includes("content='messages'")
}
export function installFtsTriggers(db){
  if(isExternalFts(db)){
    db.exec(`
      DROP TRIGGER IF EXISTS message_search;
      DROP TRIGGER IF EXISTS message_delete;
      DROP TRIGGER IF EXISTS message_edit;
      CREATE TRIGGER message_search AFTER INSERT ON messages
        WHEN new.role<>'integration' AND json_extract(new.meta,'$.copied') IS NULL BEGIN
        INSERT INTO search(rowid,body) VALUES(new.id,new.body);
      END;
      CREATE TRIGGER message_delete AFTER DELETE ON messages
        WHEN old.role<>'integration' AND json_extract(old.meta,'$.copied') IS NULL BEGIN
        INSERT INTO search(search,rowid,body) VALUES('delete',old.id,old.body);
      END;
      CREATE TRIGGER message_edit AFTER UPDATE OF body,role,meta ON messages
        WHEN new.body<>old.body OR new.role<>old.role OR coalesce(json_extract(new.meta,'$.copied'),'')<>coalesce(json_extract(old.meta,'$.copied'),'') BEGIN
        INSERT INTO search(search,rowid,body)
          SELECT 'delete',old.id,old.body WHERE old.role<>'integration' AND json_extract(old.meta,'$.copied') IS NULL;
        INSERT INTO search(rowid,body)
          SELECT new.id,new.body WHERE new.role<>'integration' AND json_extract(new.meta,'$.copied') IS NULL;
      END;
    `)
  }else{
    db.exec(`
      DROP TRIGGER IF EXISTS message_search;
      CREATE TRIGGER message_search AFTER INSERT ON messages WHEN json_extract(new.meta,'$.copied') IS NULL BEGIN
        INSERT INTO search(rowid,thread,body) VALUES(new.id,new.thread,new.body);
      END;
      CREATE TRIGGER IF NOT EXISTS message_delete AFTER DELETE ON messages BEGIN
        DELETE FROM search WHERE rowid=old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS message_edit AFTER UPDATE OF body ON messages WHEN new.body<>old.body BEGIN
        UPDATE search SET body=new.body WHERE rowid=new.id;
      END;
    `)
  }
}

export function isTerminalSpace(project){
  return Boolean(project?.settings?.terminalSpace)
}

export class Store {
  constructor(file,{removalOnly=false}={}) {
    let freshDb=true
    if(file!==':memory:'){
      mkdirSync(dirname(file),{recursive:true,mode:0o700})
      // SQLite ouvre aussi ces fichiers pendant la récupération. Vérifier tout
      // le groupe avant de créer la base ou de resserrer un droit existant.
      const files=[file,file+'-wal',file+'-shm',file+'-journal']
      const stats=files.map(path=>lstatSync(path,{throwIfNoEntry:false}))
      requireThat(stats.every((st,i)=>!st||st.isFile()&&st.uid===process.getuid()&&st.nlink===1&&(!i||!(st.mode&0o077))),
        'Base locale invalide. Vérifiez le propriétaire et les liens des fichiers du Bureau.')
      requireThat(stats[0]||!stats.some(Boolean),'Un journal subsiste sans sa base. Conservez le dossier pour vérifier la remise.')
      freshDb=!stats[0]?.size
      if(removalOnly)requireThat(!freshDb,'Base du Bureau indisponible.')
      if(!stats[0])writeFileSync(file,'',{flag:'wx',mode:0o600})
      if(stats[0]&&(stats[0].mode&0o077))chmodSync(file,0o600)
    }else requireThat(!removalOnly,'Base du Bureau indisponible.')
    this.db=new DatabaseSync(file)
    this.statements=new Map()
    this.db.function('fold',{deterministic:true},s=>s.toLowerCase().normalize('NFC'))
    if(removalOnly){
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL')
      installCustody(this)
      return
    }
    if (freshDb) this.db.exec('PRAGMA auto_vacuum=INCREMENTAL;')
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      PRAGMA synchronous=FULL;
      PRAGMA temp_store=MEMORY;
      PRAGMA cache_size=-32768;
      PRAGMA journal_size_limit=67108864;
      CREATE TABLE IF NOT EXISTS prefs(key TEXT PRIMARY KEY, settings TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, root TEXT NOT NULL UNIQUE,
        common TEXT NOT NULL, identity TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}', collapsed INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS groups_local(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects,
        name TEXT NOT NULL, parent TEXT REFERENCES groups_local, collapsed INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects, groupId TEXT REFERENCES groups_local,
        name TEXT NOT NULL, kind TEXT NOT NULL, address TEXT, pilot INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0,
        mandate TEXT DEFAULT '', options TEXT DEFAULT '{}', lifetime TEXT NOT NULL, UNIQUE(project,address));
      CREATE TABLE IF NOT EXISTS terminal_heads(
        contact TEXT PRIMARY KEY REFERENCES agents(id) ON UPDATE CASCADE ON DELETE CASCADE,
        scope TEXT NOT NULL, manifest TEXT NOT NULL, cursor TEXT, position INTEGER, indexed TEXT);
      CREATE TABLE IF NOT EXISTS terminal_turns(
        contact TEXT NOT NULL REFERENCES agents(id) ON UPDATE CASCADE ON DELETE CASCADE,
        scope TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, body TEXT NOT NULL,
        time INTEGER NOT NULL, PRIMARY KEY(contact,seq));
      CREATE VIRTUAL TABLE IF NOT EXISTS terminal_search USING fts5(body,content='terminal_turns',content_rowid='rowid',tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS terminal_search_add AFTER INSERT ON terminal_turns BEGIN
        INSERT INTO terminal_search(rowid,body) VALUES(new.rowid,new.body);
      END;
      CREATE TRIGGER IF NOT EXISTS terminal_search_remove AFTER DELETE ON terminal_turns BEGIN
        INSERT INTO terminal_search(terminal_search,rowid,body) VALUES('delete',old.rowid,old.body);
      END;
      CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects, agent TEXT NOT NULL REFERENCES agents,
        target TEXT NOT NULL REFERENCES agents, title TEXT NOT NULL, manual INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0,
        archived INTEGER DEFAULT 0, updated INTEGER NOT NULL, draft TEXT NOT NULL, version INTEGER DEFAULT 0, options TEXT DEFAULT '{}',
        handoff TEXT DEFAULT 'null', history TEXT DEFAULT '[]', kairn TEXT DEFAULT 'null');
      CREATE INDEX IF NOT EXISTS by_agent ON threads(agent,archived,updated DESC);
      CREATE INDEX IF NOT EXISTS by_recent ON threads(archived,favorite DESC,updated DESC);
      CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads, role TEXT NOT NULL,
        body TEXT NOT NULL, time INTEGER NOT NULL, job TEXT, files TEXT DEFAULT '[]', summary TEXT, meta TEXT DEFAULT '{}');
      CREATE INDEX IF NOT EXISTS by_thread ON messages(thread,id DESC);
      CREATE INDEX IF NOT EXISTS by_protected_turn ON messages(thread,job) WHERE json_extract(meta,'$.silenio.masked')=1;
      CREATE TABLE IF NOT EXISTS read_replies(message INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        ended INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs(key TEXT PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads, project TEXT NOT NULL REFERENCES projects,
        kind TEXT NOT NULL, phase TEXT NOT NULL, payload TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, task TEXT, remoteId TEXT,
        child TEXT, result INTEGER REFERENCES messages, details TEXT DEFAULT '{}', events TEXT DEFAULT '[]');
      CREATE INDEX IF NOT EXISTS by_request ON jobs(project,remoteId);
      CREATE INDEX IF NOT EXISTS by_pending_project ON jobs(project) WHERE ${toInspect};
      CREATE INDEX IF NOT EXISTS by_task ON jobs(project,task);
      CREATE INDEX IF NOT EXISTS by_job_thread ON jobs(thread,started DESC);
      CREATE INDEX IF NOT EXISTS by_mission_profile ON jobs(json_extract(payload,'$.target'),project,started DESC)
        WHERE kind='mission' AND child IS NOT NULL AND json_valid(payload);
      CREATE INDEX IF NOT EXISTS by_mission_child ON jobs(child) WHERE kind='mission' AND child IS NOT NULL;
      CREATE TABLE IF NOT EXISTS incoming(project TEXT NOT NULL REFERENCES projects, id TEXT NOT NULL, payload TEXT NOT NULL,
        thread TEXT REFERENCES threads, time INTEGER NOT NULL, PRIMARY KEY(project,id));
      CREATE INDEX IF NOT EXISTS by_live_notice ON incoming(project,json_extract(payload,'$.liveJob')) WHERE json_extract(payload,'$.liveJob') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS by_notice_proof ON incoming(project,json_extract(payload,'$.attempt.next')) WHERE json_extract(payload,'$.attempt.next') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS by_pending_reply ON incoming(project,json_extract(payload,'$.replyTo')) WHERE thread IS NULL;
      CREATE INDEX IF NOT EXISTS by_pending_task ON incoming(project,json_extract(payload,'$.task')) WHERE thread IS NULL;
      CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects, name TEXT NOT NULL,
        mime TEXT NOT NULL, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS alerts(id TEXT PRIMARY KEY, thread TEXT REFERENCES threads, body TEXT NOT NULL, time INTEGER NOT NULL, seen INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS spoken_briefs(
        message INTEGER NOT NULL REFERENCES messages ON DELETE CASCADE,
        level TEXT NOT NULL,
        model_pref TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        text TEXT NOT NULL,
        engine TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL,
        PRIMARY KEY(message, level, model_pref, body_hash)
      );
      CREATE TABLE IF NOT EXISTS pronunciations(key TEXT PRIMARY KEY, word TEXT NOT NULL, spoken TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('manual','auto')), updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS waiting(id TEXT PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads, target TEXT NOT NULL REFERENCES agents,
        text TEXT NOT NULL, files TEXT NOT NULL DEFAULT '[]', refs TEXT NOT NULL DEFAULT '[]', position INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'held' CHECK(state IN ('held','sending','unknown')), note TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS by_waiting ON waiting(thread,position);
      CREATE TABLE IF NOT EXISTS offline_receipts(id TEXT PRIMARY KEY, digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS silenio_scopes(scope TEXT PRIMARY KEY, config TEXT NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS silenio_threads(thread TEXT PRIMARY KEY REFERENCES threads ON DELETE CASCADE, handle TEXT NOT NULL, mode TEXT NOT NULL, updated INTEGER NOT NULL);
      UPDATE waiting SET state='unknown',note='Le bureau s’est arrêté pendant l’envoi. Vérifiez la conversation avant de renvoyer.' WHERE state='sending';
      UPDATE jobs SET phase='failed',ended=unixepoch()*1000,details='{"error":"Réponse interrompue sur ce poste. Votre question reste dans le fil."}' WHERE kind='local' AND phase IN ('working','emitted');
      UPDATE jobs SET phase='unknown' WHERE phase='emitted';
      UPDATE jobs SET phase='refused', details='{"error":"Fermeture avant transmission. Le texte est récupérable."}' WHERE phase='prepared';
    `)
    if(!this.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='search'")){
      this.db.exec("CREATE VIRTUAL TABLE search USING fts5(body,content='messages',content_rowid='id',tokenize='trigram')")
    }
    installFtsTriggers(this.db)
    this.history=new History(this)
    this.waiting=new Waiting(this)
    installCustody(this)
    this.voiceFollow=new VoiceFollow(this)
    this.migrateV3()
    installProfileAddresses(this.db)
    installPersonalWakes(this.db)
    this.db.exec('PRAGMA user_version=3')
  }
  migrateV3(){
    const version=this.one('PRAGMA user_version')?.user_version||0
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS business_projects(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kairn_project TEXT NOT NULL DEFAULT '',
        settings TEXT NOT NULL DEFAULT '{}', collapsed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS t3_project_groups(
        group_id TEXT PRIMARY KEY, name TEXT NOT NULL,
        project TEXT NOT NULL UNIQUE REFERENCES business_projects);
      CREATE TABLE IF NOT EXISTS t3_agent_projects(
        agent TEXT PRIMARY KEY REFERENCES agents ON DELETE CASCADE,
        group_id TEXT NOT NULL REFERENCES t3_project_groups);
      CREATE TABLE IF NOT EXISTS labels(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, parent TEXT REFERENCES labels,
        sort_order INTEGER NOT NULL DEFAULT 0, collapsed INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS by_label_parent ON labels(parent,sort_order);
      CREATE TABLE IF NOT EXISTS agent_labels(
        agent TEXT NOT NULL REFERENCES agents ON DELETE CASCADE,
        label TEXT NOT NULL REFERENCES labels ON DELETE CASCADE,
        source TEXT NOT NULL CHECK(source IN ('t3','manual')),
        sort_order INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(agent,label));
      CREATE INDEX IF NOT EXISTS by_agent_label_order ON agent_labels(label,sort_order);
    `)
    const hasCol=(table,col)=>this.all('PRAGMA table_info('+table+')').some(c=>c.name===col)
    if(!hasCol('files','digest'))this.db.exec('ALTER TABLE files ADD COLUMN digest TEXT')
    if(!hasCol('projects','business_project'))
      this.db.exec('ALTER TABLE projects ADD COLUMN business_project TEXT REFERENCES business_projects')
    if(!hasCol('waiting','business_project'))
      this.db.exec('ALTER TABLE waiting ADD COLUMN business_project TEXT')
    if(!hasCol('waiting','recipient'))this.db.exec('ALTER TABLE waiting ADD COLUMN recipient TEXT')
    if(!hasCol('waiting','deposit'))this.db.exec('ALTER TABLE waiting ADD COLUMN deposit TEXT')
    if(!hasCol('waiting','steer_id'))this.db.exec('ALTER TABLE waiting ADD COLUMN steer_id TEXT')
    if(!hasCol('waiting','next_choice'))this.db.exec('ALTER TABLE waiting ADD COLUMN next_choice TEXT')
    if(!hasCol('waiting','wait_turn'))
      this.db.exec('ALTER TABLE waiting ADD COLUMN wait_turn TEXT')

    if(!hasCol('agents','manual_label_override'))
      this.db.exec('ALTER TABLE agents ADD COLUMN manual_label_override INTEGER NOT NULL DEFAULT 0')
    if(!hasCol('agents','quick_access'))
      this.db.exec('ALTER TABLE agents ADD COLUMN quick_access INTEGER NOT NULL DEFAULT 0')
    if(!hasCol('agents','quick_access_order'))
      this.db.exec('ALTER TABLE agents ADD COLUMN quick_access_order INTEGER NOT NULL DEFAULT 0')
    // Les anciens raccourcis deviennent des épingles. Consommer le marqueur
    // en même temps évite de réépingler une fiche après un retrait manuel.
    if(this.one('SELECT 1 FROM agents WHERE quick_access=1 LIMIT 1')){
      this.run('UPDATE agents SET favorite=1,quick_access=0 WHERE quick_access=1')
    }
    if(!hasCol('agents','sidebar_order'))
      this.db.exec('ALTER TABLE agents ADD COLUMN sidebar_order INTEGER')
    if(!hasCol('agents','hide_empty'))
      this.db.exec('ALTER TABLE agents ADD COLUMN hide_empty INTEGER NOT NULL DEFAULT 0')
    this.db.exec('CREATE TABLE IF NOT EXISTS removed_sources(source TEXT,remote TEXT,PRIMARY KEY(source,remote)) WITHOUT ROWID')
    this.db.exec('CREATE TABLE IF NOT EXISTS deleted_receipts(project TEXT,id TEXT,PRIMARY KEY(project,id)) WITHOUT ROWID')
    if(!hasCol('agents','root_order'))
      this.db.exec('ALTER TABLE agents ADD COLUMN root_order INTEGER DEFAULT NULL')
    if(!hasCol('agents','t3_pin'))
      this.db.exec('ALTER TABLE agents ADD COLUMN t3_pin INTEGER DEFAULT NULL')
    if(!hasCol('agents','manual_name_override'))
      this.db.exec('ALTER TABLE agents ADD COLUMN manual_name_override INTEGER NOT NULL DEFAULT 0')
    if(!hasCol('agents','voice'))
      this.db.exec("ALTER TABLE agents ADD COLUMN voice TEXT NOT NULL DEFAULT ''")
    if(!hasCol('agents','auto_speak'))
      this.db.exec('ALTER TABLE agents ADD COLUMN auto_speak INTEGER NOT NULL DEFAULT 0')
    if(!hasCol('agents','parent'))
      this.db.exec('ALTER TABLE agents ADD COLUMN parent TEXT DEFAULT NULL')
    if(!hasCol('agents','relation'))
      this.db.exec("ALTER TABLE agents ADD COLUMN relation TEXT NOT NULL DEFAULT ''")
    if(!hasCol('threads','forkedFrom'))
      this.db.exec("ALTER TABLE threads ADD COLUMN forkedFrom TEXT NOT NULL DEFAULT 'null'")
    if(!hasCol('threads','unread_mark'))this.db.exec('ALTER TABLE threads ADD COLUMN unread_mark TEXT')
    if(!hasCol('threads','snoozed_until'))
      this.db.exec('ALTER TABLE threads ADD COLUMN snoozed_until INTEGER NOT NULL DEFAULT 0')
    this.db.exec('CREATE INDEX IF NOT EXISTS by_snoozed ON threads(archived,snoozed_until)')

    // Rattachement 1:1 par défaut pour tout répertoire sans projet métier
    const orphanProjects=this.all('SELECT * FROM projects WHERE business_project IS NULL ORDER BY rowid')
    if(orphanProjects.length){
      this.transaction(()=>{
        for(const p of orphanProjects){
          const bpId=randomUUID()
          // Ne pas recopier p.settings.kairnProject dans business_projects (M9):
          // p.settings.kairnProject reste la source de vérité tant que l'utilisateur ne fixe pas de Kairn partagé sur le projet métier.
          this.run('INSERT INTO business_projects(id,name,kairn_project,collapsed) VALUES(?,?,?,?)',
            bpId,p.name,'',bit(p.collapsed))
          this.run('UPDATE projects SET business_project=? WHERE id=?',bpId,p.id)
        }
      })
    }

    // Migration idempotente groups_local -> labels globaux (exécutée une seule fois au passage < v3)
    // B1 : migrer les classements v2 existants en source='manual' (sans poser manual_label_override)
    // pour qu'aucun classement ou épingle posé dans Bridget v2 ne soit jamais effacé à la première synchro.
    if(version<3){
      const oldGroups=this.all('SELECT * FROM groups_local ORDER BY rowid')
      if(oldGroups.length){
        const byId=new Map(oldGroups.map(g=>[g.id,g]))
        const chainOf=g=>{
          const chain=[],seen=new Set()
          for(let cur=g;cur&&!seen.has(cur.id);cur=cur.parent?byId.get(cur.parent):null){
            seen.add(cur.id)
            chain.unshift(cur.name)
          }
          return chain
        }
        this.transaction(()=>{
          const mapped=new Map()
          for(const g of oldGroups){
            const lbl=this.ensureLabelPath(chainOf(g),{collapsed:g.collapsed})
            mapped.set(g.id,lbl.id)
          }
          const agents=this.all('SELECT id,groupId,pilot,favorite FROM agents WHERE groupId IS NOT NULL ORDER BY pilot DESC,favorite DESC,rowid')
          const seq=new Map()
          for(const a of agents){
            const lid=mapped.get(a.groupId)
            if(!lid)continue
            const n=(seq.get(lid)||0)+1
            seq.set(lid,n)
            const ord=(a.pilot||a.favorite)?n*10:500+n*10
            this.run('INSERT OR IGNORE INTO agent_labels(agent,label,source,sort_order) VALUES(?,?,?,?)',
              a.id,lid,'manual',ord)
          }
        })
      }
    }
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
  getSpokenBrief(message,level,modelPref,bodyHash){
    return this.one('SELECT text,engine,model,duration_ms,created FROM spoken_briefs WHERE message=? AND level=? AND model_pref=? AND body_hash=?',
      message,level,modelPref,bodyHash)||null
  }
  saveSpokenBrief({message,level,modelPref,bodyHash,text,engine='',model='',durationMs=0}){
    this.run(`INSERT OR REPLACE INTO spoken_briefs(message,level,model_pref,body_hash,text,engine,model,duration_ms,created)
      VALUES(?,?,?,?,?,?,?,?,?)`,message,level,modelPref,bodyHash,text,engine,model,durationMs,Date.now())
  }
  // Une proposition vide signifie « bien lu tel quel » : le mot n'est plus redemandé.
  pronunciations(){return this.all('SELECT * FROM pronunciations ORDER BY word COLLATE NOCASE')}
  savePronunciation(key,{word,spoken,source}){
    this.run('INSERT OR REPLACE INTO pronunciations(key,word,spoken,source,updated) VALUES(?,?,?,?,?)',key,word,spoken,source,Date.now())
    return this.one('SELECT word,spoken,source,updated FROM pronunciations WHERE key=?',key)
  }
  proposePronunciation(key,{word,spoken}){
    return this.run("INSERT OR IGNORE INTO pronunciations(key,word,spoken,source,updated) VALUES(?,?,?,'auto',?)",key,word,spoken,Date.now()).changes>0
  }
  removePronunciation(key){return this.run('DELETE FROM pronunciations WHERE key=?',key).changes>0}
  silenioScopes(){
    const out={}
    for(const row of this.all('SELECT scope,config FROM silenio_scopes ORDER BY scope')){
      // Une règle illisible ne doit jamais lever la protection de sa portée.
      try{
        const config=JSON.parse(row.config)
        requireThat(config&&typeof config==='object'&&!Array.isArray(config)&&
          (!('enabled' in config)||typeof config.enabled==='boolean'),'Règle Silenio illisible.')
        out[row.scope]=config
      }catch{out[row.scope]={enabled:true,maskLocal:true}}
    }
    return out
  }
  getSilenioScope(scope){
    const row=this.one('SELECT config FROM silenio_scopes WHERE scope=?',scope)
    if(!row)return null
    try{return JSON.parse(row.config)}catch{return null}
  }
  setSilenioScope(scope,config){
    if(!config){
      this.run('DELETE FROM silenio_scopes WHERE scope=?',scope)
      return null
    }
    this.run('INSERT OR REPLACE INTO silenio_scopes(scope,config,updated) VALUES(?,?,?)',scope,json(config),Date.now())
    return config
  }
  getSilenioThread(thread){
    return this.one('SELECT thread,handle,mode,updated FROM silenio_threads WHERE thread=?',thread)||null
  }
  setSilenioThread(thread,handle,mode='jetons'){
    this.run('INSERT OR REPLACE INTO silenio_threads(thread,handle,mode,updated) VALUES(?,?,?,?)',thread,handle,mode,Date.now())
    return this.getSilenioThread(thread)
  }
  deleteSilenioThread(thread){
    return this.run('DELETE FROM silenio_threads WHERE thread=?',thread).changes>0
  }
  updateMessageSilenioRestore(messageId,{body=null,raw=null,error=null}={}){
    return this.transaction(()=>{
      const m=this.one('SELECT * FROM messages WHERE id=?',messageId)
      if(!m)return null
      const meta={...m.meta}
      if(body!==null){
        meta.silenioRestored=raw!==null&&raw!==body
        if(raw!==null&&raw!==body)meta.silenioMasked=raw
        delete meta.silenioRestoreError
        this.run('UPDATE messages SET body=?,summary=NULL,meta=? WHERE id=?',body,json(meta),messageId)
        if(!isExternalFts(this.db)){
          this.run('DELETE FROM search WHERE rowid=?',messageId)
          if(meta.copied==null)this.run('INSERT INTO search(rowid,thread,body) VALUES(?,?,?)',messageId,m.thread,body)
        }
      }else if(error){
        meta.silenioRestoreError=String(error).slice(0,400)
        this.run('UPDATE messages SET meta=? WHERE id=?',json(meta),messageId)
      }
      return this.one('SELECT * FROM messages WHERE id=?',messageId)
    })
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
    const bpId=randomUUID(),cleanName=line(name)
    this.transaction(()=>{
      this.run('INSERT INTO business_projects(id,name) VALUES(?,?)',bpId,cleanName)
      this.run('INSERT INTO projects(id,name,root,common,identity,business_project) VALUES(?,?,?,?,?,?)',id,cleanName,root,common,identity,bpId)
    })
    return this.must('projects',id)
  }
  effectiveKairnProject(project){
    if(project?.settings?.kairnProject)return project.settings.kairnProject
    if(project?.business_project){
      const bp=this.one('SELECT kairn_project FROM business_projects WHERE id=?',project.business_project)
      if(bp?.kairn_project)return bp.kairn_project
    }
    return ''
  }
  businessProject(data={}){
    const prev=data.id?this.must('business_projects',data.id):{id:randomUUID(),kairn_project:'',settings:{},collapsed:false}
    const row={...prev,...data}
    const kairn=typeof row.kairnProject==='string'?row.kairnProject.trim().slice(0,240):
      typeof row.kairn_project==='string'?row.kairn_project.trim().slice(0,240):prev.kairn_project
    this.run(`INSERT INTO business_projects(id,name,kairn_project,settings,collapsed) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,kairn_project=excluded.kairn_project,
      settings=excluded.settings,collapsed=excluded.collapsed`,
      prev.id,line(row.name),kairn,json(row.settings??prev.settings??{}),bit(row.collapsed))
    return this.must('business_projects',prev.id)
  }
  assignBusinessProject(projectId,businessProjectId){
    this.must('projects',projectId)
    this.must('business_projects',businessProjectId)
    this.run('UPDATE projects SET business_project=? WHERE id=?',businessProjectId,projectId)
    return this.must('projects',projectId)
  }
  ensureLabelPath(parts,{collapsed=false}={}){
    // Nettoie les noms venus de T3 (caractères de contrôle / > 180 car.) sans bloquer la synchro (Mineur 4).
    const clean=parts.map(x=>String(x||'').replace(/\p{Cc}/gu,' ').trim().slice(0,180)).filter(Boolean).slice(0,12)
    requireThat(clean.length>0,'Nom de libellé manquant.')
    let parentId=null,current=null
    for(let i=0;i<clean.length;i++){
      const labelName=line(clean[i])
      const existing=this.one('SELECT * FROM labels WHERE parent IS ? AND fold(name)=fold(?)',parentId,labelName)
      if(existing){
        current=existing
      }else{
        const maxOrd=this.one('SELECT COALESCE(MAX(sort_order),0) AS m FROM labels WHERE parent IS ?',parentId).m
        const id=randomUUID()
        const base=parentId&&maxOrd<1000?1000:maxOrd
        this.run('INSERT INTO labels(id,name,parent,sort_order,collapsed) VALUES(?,?,?,?,?)',
          id,labelName,parentId,base+10,bit(i===clean.length-1?collapsed:false))
        current=this.must('labels',id)
      }
      parentId=current.id
    }
    return current
  }
  label(data={}){
    const prev=data.id?this.must('labels',data.id):null
    const id=prev?prev.id:randomUUID()
    const parent='parent' in data?(data.parent||null):(prev?.parent??null)
    const name=line(data.name??prev?.name)
    const collapsed='collapsed' in data?bit(data.collapsed):bit(prev?.collapsed??false)
    const visited=new Set([id])
    let depth=0
    for(let cur=parent;cur;){
      requireThat(!visited.has(cur),'Ce classement créerait une boucle.')
      requireThat(++depth<=24,'Hiérarchie de dossiers trop profonde.')
      visited.add(cur)
      cur=this.must('labels',cur).parent
    }
    // Borner sort_order pour empêcher tout dépassement d'entier SQLite (M8).
    const validOrd=Number.isSafeInteger(data.sort_order)&&Math.abs(data.sort_order)<=1000000000
    let sortOrder=validOrd?data.sort_order:prev?.sort_order
    if(sortOrder===undefined||prev&&parent!==prev.parent&&!validOrd){
      const maxOrd=this.one('SELECT COALESCE(MAX(sort_order),0) AS m FROM labels WHERE parent IS ?',parent).m
      sortOrder=(parent&&maxOrd<1000?1000:maxOrd)+10
    }
    const renamedOrMoved=Boolean(prev&&(prev.name!==name||(prev.parent||null)!==parent))
    this.transaction(()=>{
      this.run(`INSERT INTO labels(id,name,parent,sort_order,collapsed) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,parent=excluded.parent,
        sort_order=excluded.sort_order,collapsed=excluded.collapsed`,
        id,name,parent,sortOrder,collapsed)
      // M2 : renommer ou déplacer un dossier issu de T3 protège ses agents contre la recréation par la synchro.
      if(renamedOrMoved){
        const linked=this.all("SELECT agent FROM agent_labels WHERE label=? AND source='t3'",id)
        for(const row of linked){
          if(custody(this,row.agent).state!=='active')continue
          this.run("UPDATE agent_labels SET source='manual' WHERE agent=? AND label=?",row.agent,id)
          this.run('UPDATE agents SET manual_label_override=1 WHERE id=?',row.agent)
        }
      }
    })
    return this.must('labels',id)
  }
  unlabel(id){
    const row=this.must('labels',id)
    this.transaction(()=>{
      // M2 & Mineur 5 : poser manual_label_override sur les agents actifs qui avaient ce libellé T3.
      const linked=this.all("SELECT agent FROM agent_labels WHERE label=? AND source='t3'",id)
      for(const item of linked){
        if(custody(this,item.agent).state==='active')
          this.run('UPDATE agents SET manual_label_override=1 WHERE id=?',item.agent)
      }
      this.run('UPDATE labels SET parent=? WHERE parent=?',row.parent,id)
      this.run('DELETE FROM agent_labels WHERE label=?',id)
      this.run('DELETE FROM silenio_scopes WHERE scope=?','label:'+id)
      this.run('DELETE FROM labels WHERE id=?',id)
    })
  }
  setAgentLabels({agents:agentIds,add=[],remove=[],replace=null,manual=true}){
    requireThat(Array.isArray(agentIds)&&agentIds.length>=1&&agentIds.length<=200,'Choisissez entre un et deux cents agents.')
    const uniqueAgents=[...new Set(agentIds)]
    const addIds=Array.isArray(add)?[...new Set(add)]:[]
    const removeIds=Array.isArray(remove)?[...new Set(remove)]:[]
    const replaceIds=Array.isArray(replace)?[...new Set(replace)]:null
    for(const lid of [...addIds,...removeIds,...(replaceIds||[])])this.must('labels',lid)
    return this.transaction(()=>{
      for(const aid of uniqueAgents){
        this.must('agents',aid)
        writable(this,aid)
        let touchedT3=false
        if(replaceIds!==null){
          if(this.one("SELECT 1 FROM agent_labels WHERE agent=? AND source='t3' LIMIT 1",aid))touchedT3=true
          this.run('DELETE FROM agent_labels WHERE agent=?',aid)
          this.run('UPDATE agents SET root_order=NULL WHERE id=?',aid)
          for(const lid of replaceIds){
            const maxOrd=this.one('SELECT COALESCE(MAX(sort_order),0) AS m FROM agent_labels WHERE label=?',lid).m
            this.run('INSERT OR IGNORE INTO agent_labels(agent,label,source,sort_order) VALUES(?,?,?,?)',
              aid,lid,manual?'manual':'t3',maxOrd+10)
          }
        }else{
          for(const lid of removeIds){
            const prev=this.one('SELECT source FROM agent_labels WHERE agent=? AND label=?',aid,lid)
            if(prev?.source==='t3')touchedT3=true
            this.run('DELETE FROM agent_labels WHERE agent=? AND label=?',aid,lid)
          }
          for(const lid of addIds){
            const maxOrd=this.one('SELECT COALESCE(MAX(sort_order),0) AS m FROM agent_labels WHERE label=?',lid).m
            this.run('INSERT OR IGNORE INTO agent_labels(agent,label,source,sort_order) VALUES(?,?,?,?)',
              aid,lid,manual?'manual':'t3',maxOrd+10)
            this.run('UPDATE agents SET root_order=NULL WHERE id=?',aid)
          }
        }
        if(manual&&(touchedT3||replaceIds!==null)){
          this.run('UPDATE agents SET manual_label_override=1 WHERE id=?',aid)
        }
      }
      return {updated:uniqueAgents.length}
    })
  }
  desktopThreadProject(f){
    if(f.archived||f.agent!==f.target)return null
    const origins=this.all(`SELECT DISTINCT o.remote thread_id,a.address,g.group_id,g.project business_project
      FROM agents a JOIN t3_agent_projects m ON m.agent=a.id JOIN t3_project_groups g ON g.group_id=m.group_id
      JOIN threads t ON t.agent=a.id JOIN origins o ON o.thread=t.id AND o.address=a.address AND o.source='t3'
      WHERE a.id=? AND a.kind='contact' LIMIT 2`,f.agent)
    return origins.length===1?origins[0]:null
  }
  syncAgentProjectFromT3(agentId,group){
    if(group===undefined)return false
    if(!group)return this.run('DELETE FROM t3_agent_projects WHERE agent=?',agentId).changes>0
    const prior=this.one('SELECT * FROM t3_project_groups WHERE group_id=?',group.id)
    if(!prior){
      const project=this.businessProject({name:group.name})
      this.run('INSERT INTO t3_project_groups(group_id,name,project) VALUES(?,?,?)',group.id,group.name,project.id)
    }else if(prior.name!==group.name){
      this.run('UPDATE business_projects SET name=? WHERE id=? AND name=?',group.name,prior.project,prior.name)
      this.run('UPDATE t3_project_groups SET name=? WHERE group_id=?',group.name,group.id)
    }
    const membership=this.run(`INSERT INTO t3_agent_projects(agent,group_id) VALUES(?,?)
      ON CONFLICT(agent) DO UPDATE SET group_id=excluded.group_id WHERE group_id<>excluded.group_id`,agentId,group.id)
    return membership.changes>0||prior?.name!==group.name
  }
  syncAgentLabelFromT3(agentId,groupName,pinned,{threadId=null,title=null,groupProject}={}){
    if(custody(this,agentId).state!=='active')return false
    const a=this.must('agents',agentId)
    const parts=String(groupName||'').split('/').map(x=>x.replace(/\p{Cc}/gu,' ').trim().slice(0,180)).filter(Boolean).slice(0,12)
    const cleanTitle=typeof title==='string'?title.replace(/\p{Cc}/gu,' ').trim().slice(0,175):''
    return this.transaction(()=>{
      let changed=this.syncAgentProjectFromT3(agentId,groupProject)
      if(cleanTitle){
        const f=threadId?this.one('SELECT id,title,manual FROM threads WHERE id=?',threadId):null
        const threadWasManual=Boolean(f?.manual)
        if(f&&!threadWasManual&&f.title!==cleanTitle){
          this.run('UPDATE threads SET title=? WHERE id=?',cleanTitle,f.id)
          changed=true
        }
        if(!a.manual_name_override&&!threadWasManual&&a.name!==cleanTitle){
          const otherActive=threadId?this.one('SELECT 1 FROM threads WHERE agent=? AND id!=? AND archived=0 LIMIT 1',agentId,threadId):null
          if(!otherActive||(f&&a.name===f.title)){
            const pilot=cleanTitle.startsWith('★')?1:(a.name.startsWith('★')?0:bit(a.pilot))
            this.run('UPDATE agents SET name=?, pilot=? WHERE id=?',cleanTitle,pilot,agentId)
            changed=true
          }
        }
      }
      const pinBit=bit(pinned)
      if(!a.manual_label_override){
        // B1 : au premier passage (t3_pin IS NULL), ne jamais effacer une épingle déjà posée dans Bridget v2.
        // Ensuite, répliquer tout changement réel d'épingle T3 sur l'agent et ses fils T3 (Mineur 7).
        if(a.t3_pin===null||a.t3_pin===undefined){
          this.run('UPDATE agents SET t3_pin=? WHERE id=?',pinBit,agentId)
          if(pinned&&!a.favorite){
            this.run('UPDATE agents SET favorite=1 WHERE id=?',agentId)
            this.run("UPDATE threads SET favorite=1 WHERE agent=? AND id IN (SELECT thread FROM origins WHERE source='t3')",agentId)
            changed=true
          }
        }else if(Number(a.t3_pin)!==pinBit){
          this.run('UPDATE agents SET t3_pin=?, favorite=? WHERE id=?',pinBit,pinBit,agentId)
          this.run("UPDATE threads SET favorite=? WHERE agent=? AND id IN (SELECT thread FROM origins WHERE source='t3')",pinBit,agentId)
          changed=true
        }
      }
      if(a.manual_label_override)return changed
      const targetId=parts.length?this.ensureLabelPath(parts).id:null
      const currentT3=this.all("SELECT label FROM agent_labels WHERE agent=? AND source='t3'",agentId).map(r=>r.label)
      const existingManual=targetId?this.one("SELECT 1 FROM agent_labels WHERE agent=? AND label=? AND source='manual'",agentId,targetId):null
      // Mineur 1 : si le libellé manuel identique est déjà présent et aucun autre lien t3 ne traîne, rien ne change.
      if(existingManual&&currentT3.length===0)return changed
      const same=targetId?(currentT3.length===1&&currentT3[0]===targetId):currentT3.length===0
      if(same)return changed
      this.run("DELETE FROM agent_labels WHERE agent=? AND source='t3'",agentId)
      if(targetId&&!existingManual){
        const maxOrd=this.one('SELECT COALESCE(MAX(sort_order),0) AS m FROM agent_labels WHERE label=?',targetId).m
        const base=pinned||a.pilot?0:Math.max(500,maxOrd)
        this.run('INSERT OR IGNORE INTO agent_labels(agent,label,source,sort_order) VALUES(?,?,?,?)',
          agentId,targetId,'t3',(pinned||a.pilot?maxOrd:base)+10)
      }
      return true
    })
  }
  reorderTree({section,ids,scope,parent=null,moving=null,order=null,items=[],removeFromLabel=null,unclassify=false,copy=false}){
    if(section==='headings'){
      return this.transaction(()=>{
        const lists=headingLists({
          projects:this.all('SELECT id,business_project FROM projects'),
          businessProjects:this.all('SELECT id FROM business_projects'),
          groups:this.all('SELECT id,project,parent FROM groups_local')
        })
        const neighbors=new Set(lists.get(scope)?.map(row=>row.id))
        requireThat(Array.isArray(ids)&&ids.length>=2&&ids.length===neighbors.size&&
          new Set(ids).size===ids.length&&ids.every(id=>neighbors.has(id)),
        'La liste a changé. Actualisez le classement.')
        const saved=this.pref('headingOrder')
        const order={}
        for(const [key,rows] of lists){
          if(!saved[key])continue
          const present=new Set(rows.map(row=>row.id))
          order[key]=saved[key].filter(id=>present.has(id))
        }
        this.setPref('headingOrder',{...order,[scope]:ids})
        return {updated:ids.length}
      })
    }
    if(section!==undefined){
      requireThat(['quick','project','unclassified','branches'].includes(section)&&Array.isArray(ids)
        &&ids.length>=2&&ids.length<=500&&new Set(ids).size===ids.length,'Classement invalide.')
      return this.transaction(()=>{
        const first=this.must('agents',ids[0])
        const column=section==='quick'?'quick_access_order':'sidebar_order'
        for(const [index,id] of ids.entries()){
          const a=this.must('agents',id)
          writable(this,id)
          requireThat(section==='quick'?a.favorite:a.project===first.project
            &&(section!=='project'||a.groupId===first.groupId)
            &&(section!=='branches'||a.parent&&a.parent===first.parent)
            &&(section!=='unclassified'||a.root_order==null&&!this.one('SELECT 1 FROM agent_labels WHERE agent=?',id)),
          'La liste a changé. Actualisez le classement.')
          this.run('UPDATE agents SET '+column+'=? WHERE id=?',10*(index+1),id)
        }
        return {updated:ids.length}
      })
    }
    // B2 & M3 : séparer strictement les éléments déplacés (`moving`) des voisins simplement réordonnés (`order`).
    const list=Array.isArray(order)&&order.length?order:(Array.isArray(items)&&items.length?items:(Array.isArray(moving)?moving:[]))
    requireThat(Array.isArray(list)&&list.length>=1&&list.length<=500,'Ordre d’arborescence invalide.')
    if(parent!==null)this.must('labels',parent)
    if(removeFromLabel!==null)this.must('labels',removeFromLabel)
    const movingList=Array.isArray(moving)?moving:list
    const movingByKey=new Map(movingList.map(r=>[r.kind+':'+r.id,r]))
    return this.transaction(()=>{
      if(unclassify){
        for(const ref of movingList){
          requireThat(ref?.kind==='agent'&&typeof ref.id==='string','Élément à déclasser invalide.')
          this.must('agents',ref.id)
          writable(this,ref.id)
          this.run('DELETE FROM agent_labels WHERE agent=?',ref.id)
          this.run('UPDATE agents SET root_order=NULL, manual_label_override=1 WHERE id=?',ref.id)
        }
        return {updated:movingList.length}
      }
      // 1. Appliquer le déplacement/changement de conteneur UNIQUEMENT aux éléments dans `moving`.
      for(const ref of movingList){
        requireThat(ref&&(ref.kind==='label'||ref.kind==='agent')&&typeof ref.id==='string','Élément d’arborescence inconnu.')
        if(ref.kind==='label'){
          const prev=this.must('labels',ref.id)
          const visited=new Set([ref.id])
          let depth=0
          for(let cur=parent;cur;){
            requireThat(!visited.has(cur),'Ce classement créerait une boucle.')
            requireThat(++depth<=24,'Hiérarchie de dossiers trop profonde.')
            visited.add(cur)
            cur=this.must('labels',cur).parent
          }
          this.run('UPDATE labels SET parent=? WHERE id=?',parent,ref.id)
          if((prev.parent||null)!==parent){
            for(const item of this.all("SELECT agent FROM agent_labels WHERE label=? AND source='t3'",ref.id)){
              if(custody(this,item.agent).state!=='active')continue
              this.run("UPDATE agent_labels SET source='manual' WHERE agent=? AND label=?",item.agent,ref.id)
              this.run('UPDATE agents SET manual_label_override=1 WHERE id=?',item.agent)
            }
          }
        }else{
          this.must('agents',ref.id)
          writable(this,ref.id)
          const srcLabel=ref.fromLabel!==undefined?ref.fromLabel:removeFromLabel
          const leavingFolder=!copy&&srcLabel&&srcLabel!==parent
          if(leavingFolder){
            const prev=this.one('SELECT source FROM agent_labels WHERE agent=? AND label=?',ref.id,srcLabel)
            this.run('DELETE FROM agent_labels WHERE agent=? AND label=?',ref.id,srcLabel)
            if(prev?.source==='t3')this.run('UPDATE agents SET manual_label_override=1 WHERE id=?',ref.id)
          }
          if(parent===null){
            this.run('UPDATE agents SET root_order=COALESCE(root_order,0), manual_label_override=CASE WHEN ? THEN 1 ELSE manual_label_override END WHERE id=?',
              bit(Boolean(leavingFolder)),ref.id)
          }else{
            const existing=this.one('SELECT source FROM agent_labels WHERE agent=? AND label=?',ref.id,parent)
            if(!existing){
              this.run('INSERT INTO agent_labels(agent,label,source,sort_order) VALUES(?,?,?,?)',ref.id,parent,'manual',0)
            }
            this.run('UPDATE agents SET root_order=NULL WHERE id=?',ref.id)
          }
        }
      }
      // 2. Mettre à jour l'ordre dans `parent` sans jamais insérer, déplacer ou retirer un voisin absent/gelé.
      for(let i=0;i<list.length;i++){
        const ref=list[i]
        const ord=(i+1)*10
        requireThat(ref&&(ref.kind==='label'||ref.kind==='agent')&&typeof ref.id==='string','Élément d’arborescence inconnu.')
        const isMoving=movingByKey.has(ref.kind+':'+ref.id)
        if(ref.kind==='label'){
          this.run('UPDATE labels SET sort_order=? WHERE id=? AND parent IS ?',ord,ref.id,parent)
        }else{
          if(!isMoving&&custody(this,ref.id).state!=='active')continue
          if(parent===null){
            this.run('UPDATE agents SET root_order=? WHERE id=? AND root_order IS NOT NULL',ord,ref.id)
          }else{
            this.run('UPDATE agent_labels SET sort_order=? WHERE agent=? AND label=?',ord,ref.id,parent)
          }
        }
      }
      return {updated:movingList.length}
    })
  }
  setQuickAccess({agents:agentIds,value}){
    requireThat(Array.isArray(agentIds)&&agentIds.length>=1&&agentIds.length<=100,'Choisissez entre un et cent agents.')
    const enable=Boolean(value)
    return this.transaction(()=>{
      // Les anciens clients comme le menu du Bureau posent la même épingle.
      for(const aid of new Set(agentIds)){
        const a=this.must('agents',aid)
        writable(this,aid)
        if(a.favorite!==enable)this.agent(a.project,{id:a.id,name:a.name,favorite:enable})
      }
      return {updated:agentIds.length}
    })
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
      this.run('DELETE FROM silenio_scopes WHERE scope=?','group:'+id)
      this.run('DELETE FROM groups_local WHERE id=?',id)
    })
  }
  ensureTerminalSpace(root){
    requireThat(typeof root==='string'&&root.length>0,'Dossier de l’espace Terminaux invalide.')
    const existing=this.one("SELECT * FROM projects WHERE json_extract(settings,'$.terminalSpace')=1 LIMIT 1")
    if(existing){
      mkdirSync(existing.root,{recursive:true,mode:0o700})
      return existing
    }
    mkdirSync(root,{recursive:true,mode:0o700})
    const created=this.project(root,root,'Terminaux')
    this.editProject(created.id,{settings:{...created.settings,bridget:true,terminalSpace:true,readOnly:true}})
    return this.must('projects',created.id)
  }
  // Le déplacement conserve le fil et ses liens. Un classement ne transfère
  // jamais du contenu ou une mission entre deux dossiers, sauf depuis l'espace
  // système « Terminaux » vers un projet choisi par l'utilisateur.
  attachTerminal(project,{address,name}){
    const cards=this.all("SELECT * FROM agents WHERE kind='contact' AND address=?",address)
    const here=cards.find(a=>a.project===project)
    if(here)return here
    if(!cards.length)return this.agent(project,{kind:'contact',name,address})
    const a=cards[0],threads=this.all('SELECT id FROM threads WHERE agent=? OR target=?',a.id,a.id)
    const origin=this.one('SELECT * FROM projects WHERE id=?',a.project)
    if(cards.length===1&&isTerminalSpace(origin)&&!a.parent&&!this.one('SELECT 1 FROM agents WHERE parent=?',a.id)){
      return this.transaction(()=>{
        this.run('UPDATE agents SET project=?,groupId=NULL WHERE id=?',project,a.id)
        for(const t of threads){
          this.run('UPDATE threads SET project=?,version=version+1 WHERE id=?',project,t.id)
          this.run('UPDATE jobs SET project=? WHERE thread=?',project,t.id)
          this.run('DELETE FROM incoming WHERE project=? AND id IN (SELECT id FROM incoming WHERE thread=?)',project,t.id)
          this.run('UPDATE incoming SET project=? WHERE thread=?',project,t.id)
          const refs=this.all("SELECT files FROM messages WHERE thread=? AND files IS NOT NULL AND files<>'[]'",t.id)
          for(const row of refs){
            for(const f of parse(row.files,[])){
              if(f?.id)this.run('UPDATE files SET project=? WHERE id=? AND project=?',project,f.id,origin.id)
            }
          }
        }
        return this.must('agents',a.id)
      })
    }
    const f=threads.length===1?this.getThread(threads[0].id):null
    requireThat(cards.length===1&&!a.parent&&!a.groupId&&!a.mandate&&!a.pilot&&
      !this.one('SELECT 1 FROM agents WHERE parent=?',a.id)&&
      !this.one('SELECT 1 FROM t3_agent_projects WHERE agent=?',a.id)&&
      (!threads.length||f&&f.agent===a.id&&f.target===a.id&&!f.archived&&!f.manual&&!f.handoff&&!f.forkedFrom&&
        !f.draft?.text&&!f.draft?.files?.length&&!f.draft?.refs?.length&&!f.kairn&&
        !this.one('SELECT 1 FROM messages WHERE thread=?',f.id)&&
        !this.one('SELECT 1 FROM jobs WHERE thread=?',f.id)&&
        !this.one('SELECT 1 FROM incoming WHERE thread=?',f.id)&&!this.waiting.has(f.id)),
      'Cette fiche contient déjà du travail ou un classement. Ouvrez-la dans son projet actuel.')
    this.run('UPDATE agents SET project=? WHERE id=?',project,a.id)
    if(f)this.run('UPDATE threads SET project=?,version=version+1 WHERE id=?',project,f.id)
    return this.must('agents',a.id)
  }
  agent(project,data){
    const targetProject=this.must('projects',project)
    const old=data.id?this.must('agents',data.id):{project,id:randomUUID(),kind:'auto',lifetime:'persistent'}
    const row={...old,...data}
    requireThat(old.project===project,'Agent d’un autre projet.')
    const address=row.address||null
    requireThat(['auto','local','contact'].includes(row.kind),'Type de profil inconnu.')
    requireThat(!isTerminalSpace(targetProject)||row.kind==='contact','L’espace Terminaux accueille uniquement des sessions de terminal déjà ouvertes.')
    requireThat(row.kind==='contact'?uuid(address):!address,'Identifiant complet de l’agent nécessaire.')
    if (data.id) requireThat(row.kind===old.kind && address===old.address,'L’identité est fixe. Choisissez un autre agent dans la saisie.')
    if (row.groupId) requireThat(this.must('groups_local',row.groupId).project===project,'Groupe d’un autre projet.')
    if (address && !data.id) {
      const match=this.one('SELECT * FROM agents WHERE project=? AND address=?',project,address)
      if(match) return match
    }
    checkInstructions(row.mandate??'')
    requireThat(['persistent','temporary'].includes(row.lifetime),'Durée de vie invalide.')
    this.run(`INSERT INTO agents(id,project,name,kind,address,groupId,pilot,favorite,mandate,options,lifetime) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,groupId=excluded.groupId,pilot=excluded.pilot,
      favorite=excluded.favorite,mandate=excluded.mandate,options=excluded.options,lifetime=excluded.lifetime`,
      old.id,project,line(row.name),row.kind,address,row.groupId||null,bit(row.pilot),bit(row.favorite),row.mandate??'',json(row.options??{}),row.lifetime)
    // M1 : un changement manuel d'épingle protège contre l'écrasement par T3 et remonte l'agent en tête de ses dossiers.
    if(data.id&&'name' in data&&line(row.name)!==old.name){
      this.run('UPDATE agents SET manual_name_override=1 WHERE id=?',old.id)
    }
    if(data.id&&'favorite' in data&&Boolean(old.favorite)!==Boolean(row.favorite)){
      this.run('UPDATE agents SET manual_label_override=1,quick_access_order=? WHERE id=?',
        row.favorite?this.one('SELECT COALESCE(MAX(quick_access_order),0)+10 AS n FROM agents WHERE favorite=1').n:0,old.id)
      if(row.favorite){
        for(const lnk of this.all('SELECT label FROM agent_labels WHERE agent=?',old.id)){
          const minOrd=this.one('SELECT COALESCE(MIN(sort_order),10) AS m FROM agent_labels WHERE label=?',lnk.label).m
          this.run('UPDATE agent_labels SET sort_order=? WHERE agent=? AND label=?',Math.max(-1000000,minOrd-10),old.id,lnk.label)
        }
      }
    }
    return this.must('agents',old.id)
  }
  agentVoice(id,patch={}){
    const prev=this.must('agents',id)
    const nextVoice=typeof patch.voice==='string'?patch.voice.trim().slice(0,120):(prev.voice||'')
    const nextAuto=typeof patch.autoSpeak==='boolean'?bit(patch.autoSpeak):bit(prev.auto_speak)
    this.run('UPDATE agents SET voice=?,auto_speak=? WHERE id=?',nextVoice,nextAuto,id)
    return this.must('agents',id)
  }
  tree() {
    const now=Date.now()
    // Si plusieurs avis attendent, retrouver le dernier message hors file
    // par l'index by_date. Ne pas remonter au-delà d'une réponse terminée.
    const queued=waitingStates.map(value=>"'"+value+"'").join(',')
    return {
      snoozed:this.all('SELECT id,agent,title,project,favorite,updated,snoozed_until FROM threads WHERE archived=0 AND snoozed_until>? ORDER BY snoozed_until,rowid',now),
      headingOrder:this.pref('headingOrder'),
      projects:this.all('SELECT * FROM projects ORDER BY rowid'),
      businessProjects:this.all('SELECT * FROM business_projects ORDER BY rowid'),
      groups:this.all('SELECT * FROM groups_local ORDER BY rowid'),
      labels:this.all('SELECT * FROM labels ORDER BY sort_order, rowid'),
      agentLabels:this.all('SELECT * FROM agent_labels ORDER BY sort_order, rowid'),
      agents:this.all(`SELECT a.*,COALESCE(t3.project,p.business_project) business_project,
        COALESCE(c.state,'active') custody,COALESCE(c.generation,0) generation,c.peer,c.move,f.id AS latest,f.updated AS latestUpdated,f.snoozed_until AS latestSnoozedUntil,
        json_extract(f.kairn,'$.item') lastItem,
        (a.kind='contact' AND f.target=a.id AND f.manual=0 AND f.favorite=0 AND f.title='Nouvel échange'
          AND NOT EXISTS(SELECT 1 FROM threads b WHERE b.agent=a.id AND b.id<>f.id)
          AND NOT EXISTS(SELECT 1 FROM waiting w WHERE w.thread=f.id)) emptyCandidate,
        (SELECT json_object('role',m.role,'status',json_extract(m.meta,'$.status'),
          'ended',json_extract(m.meta,'$.ended'),'partial',json_extract(m.meta,'$.partial'),
          'inherited',json_extract(m.meta,'$.inherited'),'jobPhase',CASE WHEN j.kind='mission' AND j.phase='working' AND json_extract(j.details,'$.receipt')='waiting_for_children' THEN NULL ELSE j.phase END,'result',j.result IS NOT NULL,
          'storedOnly',j.phase='delivered' AND json_extract(j.details,'$.receipt')='stored',
          'read',EXISTS(SELECT 1 FROM read_replies r WHERE r.message=m.id
            AND r.ended=coalesce(json_extract(m.meta,'$.ended'),0)),
          'beforeQueue',CASE WHEN json_extract(m.meta,'$.status') IN (${queued}) THEN
            (SELECT CASE WHEN NOT coalesce(json_extract(prev.meta,'$.ended'),0)
                          AND NOT coalesce(json_extract(prev.meta,'$.inherited'),0)
                         THEN json_extract(prev.meta,'$.status') END
             FROM messages prev WHERE prev.thread=m.thread
               AND coalesce(json_extract(prev.meta,'$.status'),'') NOT IN (${queued})
             ORDER BY prev.time DESC,prev.id DESC LIMIT 1) END)
          FROM messages m LEFT JOIN jobs j ON j.key=m.job AND j.thread=m.thread
          WHERE m.thread=f.id ORDER BY m.time DESC,m.id DESC LIMIT 1) lastActivity,
        CASE WHEN f.target=a.id THEN json_patch('{}',json_object('model',json_extract(f.options,'$.model'),
          'engine',json_extract(f.options,'$.engine'),'effort',json_extract(f.options,'$.effort'))) END lastChoice,
        EXISTS(SELECT 1 FROM threads t WHERE t.agent=a.id AND t.unread_mark IS NOT NULL) AS markedUnread,
        EXISTS(SELECT 1 FROM threads t WHERE t.agent=a.id AND archived=1) AS hasArchived,
        EXISTS(SELECT 1 FROM threads d WHERE d.agent=a.id AND archived=0 AND
          (length(json_extract(d.draft,'$.text'))>0 OR json_array_length(d.draft,'$.files')>0)) AS hasDraft FROM agents a JOIN projects p ON p.id=a.project LEFT JOIN custody c ON c.agent=a.id
        LEFT JOIN threads f ON f.id=(SELECT id FROM threads t WHERE t.agent=a.id AND archived=0 ORDER BY (snoozed_until>?) ASC,updated DESC,rowid DESC LIMIT 1)
        LEFT JOIN t3_agent_projects ap ON ap.agent=a.id LEFT JOIN t3_project_groups t3 ON t3.group_id=ap.group_id ORDER BY a.pilot DESC,a.favorite DESC,a.rowid`,now),
      // Reconstituer le bilan depuis les alertes conservées, y compris après
      // redémarrage. Ne publier ni question, ni commande, ni sortie du journal.
      alerts:this.all(`WITH latest AS MATERIALIZED (SELECT * FROM alerts ORDER BY time DESC LIMIT 80)
        SELECT a.*,CASE WHEN t.id IS NOT NULL AND coalesce(c.state,'active')='active'
          AND (a.id=j.key||':silence' OR (a.id=j.key||':failed' AND j.kind='message'
            AND json_extract(j.details,'$.receipt') IN ('orphelin','orphaned')))
          THEN json_object('key',j.key,'owner',t.agent,'project',t.project,'thread',j.thread,
            'phase',j.phase,'ended',j.ended,'kind',j.kind,'at',a.time) END AS incident
        FROM latest a LEFT JOIN jobs j ON j.key=substr(a.id,1,instr(a.id,':')-1) AND j.thread=a.thread
        LEFT JOIN threads t ON t.id=j.thread AND t.project=j.project AND t.archived=0
        LEFT JOIN custody c ON c.agent=t.agent ORDER BY a.time DESC`)
        .map(({incident,...a})=>incident?{...a,incident:JSON.parse(incident)}:a),
      jobs:this.pendingJobs(),recent:this.recentDelegations(),
      prefs:this.pref('prefs'),view:this.pref('view'),launch:Boolean(this.pref('launch',null))
    }
  }
  // Un sous-agent terminé reste lisible une journée sous son agent.
  recentDelegations(){
    return this.all(`SELECT key,thread,project,kind,phase,child,task,started,ended,
       (SELECT agent FROM threads t WHERE t.id=jobs.thread) AS owner,substr(json_extract(payload,'$.question'),1,160) AS question
       FROM jobs WHERE kind='delegate' AND phase IN ('finished','cancelled','failed','refused') AND ended>?
       ORDER BY ended DESC LIMIT 60`,Date.now()-24*60*60*1000)
  }
  // Le suivi parcourt toutes les demandes ouvertes, indépendamment de la
  // sélection de la fenêtre. La borne reste fixe pendant un tour complet.
  receiptProjects(){
    return this.all(`SELECT project,max(rowid) AS lastRow,max(phase IN ('accepted','working','decision')) AS fast
      FROM jobs WHERE ${toInspect} GROUP BY project`)
  }
  receiptPage(project,after,through,limit){
    return this.all(`SELECT rowid AS position,key,project,kind,phase,task,started FROM jobs
      WHERE project=? AND rowid>? AND rowid<=? AND ${toInspect} ORDER BY rowid LIMIT ?`,
      project,after,through,limit)
  }
  pendingJobs(){
    return this.all(`SELECT key,thread,project,kind,phase,child,task,started,
       CASE WHEN kind='mission' AND phase IN ('working','accepted') AND json_extract(details,'$.watch.alert')=1
         AND NOT coalesce(json_extract(details,'$.waiting'),0)
         THEN CASE WHEN json_extract(details,'$.watch.kind')='quiet'
           AND json_extract(events,'$[#-1].kind') IN ('command','command_execution')
           AND json_extract(events,'$[#-1].time')=json_extract(details,'$.watch.at')
           THEN 'command' ELSE json_extract(details,'$.watch.kind') END END AS watchKind,
       CASE WHEN kind='message' AND phase IN ('accepted','delivered') AND json_extract(payload,'$.args.reply')=1
         THEN 1 END AS answerExpected,
       CASE WHEN phase='decision' THEN (SELECT min(json_extract(value,'$.deadline_at'))
         FROM json_each(jobs.details,'$.pending')) END AS deadline,
       json_extract(details,'$.round') AS round,
       kind='mission' AND phase='working' AND json_extract(details,'$.receipt')='waiting_for_children' AS waitingForChildren,
       kind='message' AND phase IN ('accepted','delivered') AND json_extract(details,'$.turnEnded') IS NOT 1
         AND (json_extract(details,'$.turnObserved')=1 OR json_extract(details,'$.steps')>0) AS directActivity,
       phase='delivered' AND json_extract(details,'$.receipt')='stored' AS storedOnly,
       (SELECT agent FROM threads t WHERE t.id=jobs.thread) AS owner,
       (SELECT snoozed_until FROM threads t WHERE t.id=jobs.thread) AS snoozed_until,
       substr(json_extract(payload,'$.question'),1,160) AS question,
       CASE WHEN phase='decision' THEN substr(json_extract(details,'$.pending[0].summary'),1,240) END AS summary FROM jobs
       WHERE phase NOT IN ('finished','cancelled','failed','refused')
       ORDER BY phase IN ('decision','paused','unknown') DESC,watchKind IS NOT NULL DESC,
         (answerExpected IS 1 AND storedOnly IS NOT 1 AND directActivity IS NOT 1 AND started<=?) DESC,
         started DESC LIMIT 200`,Date.now()-600000)
      .map(({watchKind,answerExpected,deadline,round,...row})=>({
        ...row,...(watchKind?{watchKind}:{}),...(answerExpected?{answerExpected:true}:{}),
        ...(deadline!=null?{deadline}:{}),...(round?{round}:{})
      }))
  }
  newThread(agent,title='Nouvel échange') {
    const id=randomUUID(),a=this.must('agents',agent)
    writable(this,agent)
    this.run('INSERT INTO threads(id,project,agent,target,title,updated,draft) VALUES(?,?,?,?,?,?,?)',id,a.project,agent,agent,line(title),Date.now(),json(empty()))
    return this.getThread(id)
  }
  getThread(id){return this.must('threads',id)}
  fork(q){return fork(this,q)}
  previewMigration(q){return previewMigration(this,q)}
  startConversation(q){return startConversation(this,q)}
  references(thread,refs){return references(this,thread,refs)}
  editThread(id,patch){
    const row=this.getThread(id)
    const nextArchived=patch.archived??row.archived
    let snoozedUntil=Number(row.snoozed_until||0)
    if(nextArchived){
      snoozedUntil=0
    }else if(patch.snoozedUntil!==undefined){
      if(patch.snoozedUntil===null||patch.snoozedUntil===false||patch.snoozedUntil===0){
        snoozedUntil=0
      }else{
        requireThat(Number.isSafeInteger(patch.snoozedUntil)&&patch.snoozedUntil>=0&&patch.snoozedUntil<=Date.now()+366*86400*1000,'Date de fin de veille invalide.')
        snoozedUntil=patch.snoozedUntil
      }
    }
    this.run('UPDATE threads SET title=?,manual=?,archived=?,favorite=?,kairn=?,snoozed_until=? WHERE id=?',
      line(patch.title??row.title),bit(patch.manual??(patch.title!==undefined||row.manual)),bit(nextArchived),
      bit(patch.favorite??row.favorite),json('kairn' in patch?patch.kairn:row.kairn),snoozedUntil,id)
    return this.getThread(id)
  }
  changeTarget(id,target,options={},context=''){
    const f=this.getThread(id),a=this.must('agents',target)
    writable(this,target)
    requireThat(a.project===f.project,'Choisissez un agent du même projet.')
    // Sans extrait choisi, l'agent poursuit la conversation telle quelle.
    if(context===null)requireThat(target===f.target,'Choisissez un extrait pour changer de destinataire.')
    else checkHandoff(context)
    // Changer de modèle garde l'agent : seul un changement d'agent peut être annulé.
    const same=target===f.target
    const history=same?f.history:f.history.concat({target:f.target,options:f.options,handoff:f.handoff}).slice(-10)
    if(same&&options.model)this.setPref('lastChoice',{engine:options.engine,model:options.model,effort:options.effort||''})
    this.run('UPDATE threads SET target=?,options=?,handoff=?,history=? WHERE id=?',target,json(options),json(context),json(history),id)
    return this.getThread(id)
  }
  // Même sélection lors de la copie et de la reprise. La date d'une réponse
  // tardive ne la fait pas passer après une limite posée sur les demandes.
  contextBoundary(thread,target){
    return this.one(`SELECT rowid AS boundary FROM jobs WHERE thread=? AND kind IN ('local','mission','message')
      AND json_extract(payload,'$.target')=? AND json_type(payload,'$.handoff')='text' ORDER BY rowid DESC LIMIT 1`,thread.id,target)?.boundary??0
  }
  contextScope(thread,target,copy=false){
    const boundary=this.contextBoundary(thread,target)
    const params={target,boundary,standalone:Number(copy&&thread.agent===target&&!boundary),enabled:Number(thread.handoff==null)}
    const filter=`$enabled AND m.role IN ('user','assistant')
      AND NOT coalesce(json_extract(m.meta,'$.personal'),0)
      AND NOT coalesce(json_extract(m.meta,'$.silenio.masked'),0)
      AND NOT coalesce(json_extract(m.meta,'$.silenioRestored'),0)
      AND NOT coalesce(json_extract(m.meta,'$.protectedReply'),0) AND (
      (m.job IS NULL AND $standalone AND (json_extract(m.meta,'$.copied') IS NULL OR json_extract(m.meta,'$.excludedFromContext')=0))
      OR (j.thread=m.thread AND j.rowid>=$boundary AND json_extract(j.payload,'$.target')=$target
        AND j.kind IN (${copy?"'local','mission','message'":"'local','mission'"})
        AND j.phase NOT IN ('refused','prepared','unknown','emitted')
        AND NOT coalesce(json_extract(j.payload,'$.protectedReply'),0)
        AND NOT EXISTS (SELECT 1 FROM messages priv WHERE priv.thread=j.thread AND priv.job=j.key
          AND json_extract(priv.meta,'$.silenio.masked')=1)
        AND json_extract(j.details,'$.replacementKey') IS NULL
        AND json_extract(j.details,'$.replaced') IS NULL
        AND NOT coalesce(json_extract(j.details,'$.resumeBlocked'),0)))`
    return {params,filter}
  }
  contextHistory(thread,target,limit,copy=false){
    if(thread.handoff!=null)return []
    const {params,filter}=this.contextScope(thread,target,copy)
    return this.all(`SELECT m.role,m.body,m.job,
        CASE WHEN j.rowid=$boundary AND m.role='user' AND json_extract(m.meta,'$.during') IS NULL
          THEN json_extract(j.payload,'$.handoff') END AS selectedContext
      FROM messages m LEFT JOIN jobs j ON m.job=j.key
      WHERE m.thread=$thread AND ${filter} ORDER BY m.id DESC LIMIT $limit`,{...params,thread:thread.id,limit}).reverse()
  }
  goBack(id){
    const f=this.getThread(id),prev=f.history.pop()
    requireThat(prev,'Aucune exécution précédente.')
    this.run('UPDATE threads SET target=?,options=?,handoff=?,history=? WHERE id=?',prev.target,json(prev.options),json(prev.handoff),json(f.history),id)
    return this.getThread(id)
  }
  draft(id,version,draft){
    guardText(draft?.text)
    draft={files:[],...draft}
    checkDraft(draft.text)
    checkFileCount(draft.files)
    const change=this.run('UPDATE threads SET draft=?, version=version+1 WHERE id=? AND version=?',json(draft),id,version)
    if(change.changes!==1)throw Object.assign(Error('Brouillon modifié ailleurs. Choisissez la version à conserver.'),{status:409})
    return {version:version+1}
  }
  list({project,agent,archived=false,query='',offset=0,favorites=false,drafts=false}={}) {
    let sql=`SELECT t.id,t.agent,t.project,t.target,t.title,t.updated,t.favorite,t.archived,t.unread_mark IS NOT NULL AS markedUnread,a.name FROM threads t JOIN agents a ON t.agent=a.id WHERE 1=1`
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
  thread(id,before,around,waitingOffset=0) {
    const f=this.getThread(id)
    const anchor=(before||around)?this.one('SELECT id,time FROM messages WHERE thread=? AND id=?',id,before||around):null
    if(before||around)requireThat(anchor,'Le point de lecture n’appartient pas à ce fil.')
    const messages=anchor?this.all('SELECT * FROM messages WHERE thread=? AND (time,id)<(?,?) ORDER BY time DESC,id DESC LIMIT ?',
      id,anchor.time,anchor.id,around?20:60).reverse():
      this.all('SELECT * FROM messages WHERE thread=? ORDER BY time DESC,id DESC LIMIT 60',id).reverse()
    if(around)messages.push(...this.all('SELECT * FROM messages WHERE thread=? AND (time,id)>=(?,?) ORDER BY time,id LIMIT 40',id,anchor.time,anchor.id))
    for(const m of messages){
      if(m.role==='assistant'&&m.meta?.origin==='t3'&&m.meta.steps&&m.meta.turn&&!m.meta.partial){
        const results=this.history.publications(id,m.meta.turn)
        if(results.length)m.results=results
      }
    }
    // Les étapes suivent l'ordre de la source, même quand les heures sont identiques.
    // Seule la dernière portion conserve le témoin de travail en cours.
    const live=messages.filter(m=>m.meta?.turn&&['running','queued','pending','waiting'].includes(m.meta.status))
    for(const [turn,parts] of Map.groupBy(live,m=>m.meta.turn)){
      const anchor=parts.find(m=>m.meta.steps)||parts.at(-1)
      if(parts.length>1&&parts.every(m=>Number.isSafeInteger(m.meta.position))){
        parts.sort((a,b)=>a.meta.position-b.meta.position)
        const cuts=parts.slice(1).map(m=>m.meta.position)
        const {sections}=this.history.story({id,turn,cuts})
        parts.forEach((m,i)=>{
          m.meta.story=sections[i]
          if(i<parts.length-1)m.meta.continues=true
        })
      }else if(anchor.meta.steps)anchor.meta.story=this.history.story({id,turn}).blocks
    }
    const keys=[...new Set(messages.map(m=>m.job).filter(Boolean))]
    const jobs=keys.length?this.all('SELECT * FROM jobs WHERE thread=? AND key IN ('+keys.map(()=>'?').join(',')+') ORDER BY started',id,...keys):[]
    // La fenêtre rapide ne conserve que les 120 derniers événements.
    // Réintégrer les phrases et les positions antérieures, sans charger
    // aucune sortie de commande ni modifier les données conservées.
    for(const j of jobs){
      const saved=j.events.filter(e=>Number.isSafeInteger(e.seq))
      if(saved.length&&j.details.steps>saved.length)
        j.events=this.history.beforeEvents(id,j.key,saved[0].seq).concat(j.events)
    }
    const first=messages[0],last=messages.at(-1)
    const lease=custody(this,f.agent)
    const turn=around&&messages.find(m=>m.id===around)?.meta?.turn
    const point=turn&&passageReader(this.db)(id,turn)
    const silenioThread=this.getSilenioThread(id)
    // Une réponse importée peut se terminer sans notification locale.
    // Ne jamais acquitter un message qui ne figure pas sur la page renvoyée.
    const unseenReply=!before&&last&&this.unseenReply(id,last.id)
    const queue=waitingOffset===null?{waiting:this.waiting.list(id)}:this.waiting.page(id,waitingOffset)
    identifyMail(this,f,messages,queue.waiting)
    return {...f,messages,jobs,...(unseenReply?{unseenReply}:{}),voiceManaged:this.voiceFollow.managed(id),...queue,silenioActiveHandle:Boolean(silenioThread?.handle),...(around?{passage:point?.message===around?point.focus:null}:{}),generation:lease.generation,custody:lease.state,origin:this.one('SELECT source,originRoot,fetched FROM origins WHERE thread=?',id),
      hasOlder:Boolean(first&&this.one('SELECT 1 FROM messages WHERE thread=? AND (time,id)<(?,?) LIMIT 1',id,first.time,first.id)),
      hasNewer:Boolean(around&&last&&this.one('SELECT 1 FROM messages WHERE thread=? AND (time,id)>(?,?) LIMIT 1',id,last.time,last.id))}
  }
  job(key){return this.one('SELECT * FROM jobs WHERE key=?',key)}
  begin({key,thread,kind,payload,text,version,consume=true,files=[],refs=[],held=null,meta={}}){
    return this.transaction(()=>{
      requireThat(uuid(key) && !this.job(key),'Cette demande est déjà enregistrée.')
      const f=this.getThread(thread)
      writable(this,f.agent)
      writable(this,f.target)
      requireThat(!f.archived,'Rouvrez cet échange avant d’écrire.')
      requireThat(!consume || (version===f.version && f.target===payload.target),'La saisie ou le destinataire a changé. Vérifiez le message.')
      requireThat(!(consume||held) || !this.one(`SELECT key FROM jobs WHERE thread=? AND kind<>'delegate' AND phase IN ('prepared','emitted','unknown') LIMIT 1`,thread),'Vérifiez d’abord le reçu de la demande en attente.')
      if(kind!=='delegate'&&!payload.personalWake&&!payload.personalSelfWake&&!payload.personalRequest)nameBranch(this,thread,text)
      // Deux fenêtres peuvent écrire au même instant. Sans changement explicite
      // de contexte, un seul travail à la fois pour le même agent.
      if((consume&&f.handoff==null||held)&&['local','mission'].includes(kind))requireThat(!this.one(`SELECT 1 FROM jobs WHERE thread=? AND kind IN ('local','mission')
        AND phase IN ('prepared','emitted','accepted','working','decision','paused') LIMIT 1`,thread),'Un autre envoi vient de commencer dans cette conversation. Votre texte est conservé.')
      const t=Date.now()
      this.run('INSERT INTO jobs(key,thread,project,kind,phase,payload,started) VALUES(?,?,?,?,?,?,?)',key,thread,f.project,kind,'prepared',json(payload),t)
      this.message(thread,'user',payload.personalWake?'Rappel programmé\n'+text:text,{job:key,files,time:t,meta:{target:payload.target,...(payload.personalRequest?{personal:true}:{}),...(refs.length?{refs}:{}),...meta}})
      if(held)requireThat(this.run("DELETE FROM waiting WHERE id=? AND state='sending'",held).changes===1,'Ce message n’est plus en attente.')
      if(consume) {
        this.draft(thread,version,empty())
        // Le modèle, l'effort et le compte choisis valent pour toute la conversation.
        this.run("UPDATE threads SET handoff='null' WHERE id=?",thread)
      }
      if(!payload.personalRequest&&!payload.personalWake&&!payload.personalSelfWake&&!f.manual && f.title==='Nouvel échange') {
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
      // Un reçu négatif tardif ne peut annuler une confirmation déjà observée.
      if(old.details.resumed===true&&details.resumed===false)details={...details,resumed:true}
      if(old.details.replaced==='account'&&terminal.has(phase)&&phase!=='cancelled'){
        this.waiting.withdrawReplacement(old)
        details={...details,replaced:null,replacementKey:null}
      }
      if(old.details.planStep&&(terminal.has(phase)||remoteId&&remoteId!==old.remoteId||
        child&&child!==old.child||details.round!=null&&details.round!==old.details.round))
        details={...details,planStep:undefined}
      let result=old.result
      if(phase==='finished'&&old.kind==='mission')for(const id of old.payload.personalNotices||[]){
        this.run("UPDATE incoming SET payload=json_set(json_remove(payload,'$.pendingNotice','$.liveJob'),'$.confirmed',json('true')) WHERE project=? AND thread=? AND id=? AND json_extract(payload,'$.pendingNotice')=1",old.project,old.thread,id)
      }
      if(body && phase==='finished' && !result) {
        result=this.message(old.thread,'assistant',body,{job:key,meta:{target:old.payload.target,...meta}})
      }
      this.run(`UPDATE jobs SET phase=?,task=?,remoteId=?,child=?,events=?,details=?,ended=?,result=? WHERE key=?`,
        phase,task??old.task,remoteId??old.remoteId,child??old.child,json(events??old.events),json({...old.details,...details}),
        terminal.has(phase)?Date.now():null,result,key)
      if(old.details.watch&&(!['working','accepted'].includes(phase)||details.waiting)){
        this.run("UPDATE jobs SET details=json_remove(details,'$.watch') WHERE key=?",key)
        this.run('UPDATE alerts SET seen=1 WHERE id=?',key+':silence')
      }
      if(['decision','failed','refused'].includes(phase)){
        this.run('UPDATE threads SET snoozed_until=0 WHERE id=? AND snoozed_until>0',old.thread)
      }
      if((phase==='decision' || terminal.has(phase)) && old.phase!==phase){
        this.notify(key+':'+phase,old.thread,phase==='decision'?'Décision attendue':phase==='finished'?'Réponse disponible':phase==='cancelled'?'Mission annulée':'Envoi à vérifier')
      }
      if(result!==old.result)this.conclude(key)
      // La limite d'affichage de la boîte ne doit jamais masquer une réponse
      // reçue avant la confirmation du destinataire ou de la référence distante.
      const refs=this.all(`SELECT rowid,payload FROM incoming WHERE project=? AND thread IS NULL
          AND json_extract(payload,'$.replyTo') IN (?,?)
        UNION SELECT rowid,payload FROM incoming WHERE project=? AND thread IS NULL
          AND json_extract(payload,'$.task')=? ORDER BY rowid`,
        old.project,key,remoteId??old.remoteId,old.project,task??old.task)
      for(const entry of refs)this.route(old.project,entry.payload)
      return this.job(key)
    })
  }
  // Ne garder dans la réponse que la conclusion. Les phrases du travail restent
  // dans le récit, et la conclusion n'y est pas répétée.
  conclude(key){
    const j=this.job(key)
    if(!j?.result)return false
    const m=this.must('messages',j.result)
    if(m.meta?.partial)return false
    const closing=this.history.closing(j.thread,key)
    const body=conclusion(m.body,closing)
    if(body==null)return false
    if(body!==m.body)this.run('UPDATE messages SET body=?,summary=NULL WHERE id=?',body,m.id)
    this.run("DELETE FROM steps WHERE thread=? AND turn=? AND kind='note' AND position>=?",j.thread,key,closing.from)
    const events=j.events.filter(e=>e.type!=='note'||e.seq==null||e.seq<closing.from)
    const steps=this.one('SELECT count(*) AS n FROM steps WHERE thread=? AND turn=?',j.thread,key).n
    this.run('UPDATE jobs SET events=?,details=? WHERE key=?',json(events),json({...j.details,steps}),key)
    return true
  }
  recordIntervention(key,note){
    const current=this.job(key)
    const events=[...current.events,{type:'note',time:Date.now(),text:note.text}].slice(-120)
    const details={...current.details,actionReceipt:note,interventionVersion:(current.details.interventionVersion??0)+1}
    if(!note.problem&&!note.uncertain&&['accept','decline'].includes(note.decision)){
      const field=note.decision==='accept'?'acceptedDecisions':'declinedDecisions'
      details[field]=(details[field]??0)+1
    }
    this.run('UPDATE jobs SET events=?,details=? WHERE key=?',json(events),json(details),key)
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
      if(page.turnObserved)details.turnObserved=true
      if(j.kind==='message'&&page.turnEnded)details.turnEnded=true
      if(page.activityAt>Math.max(j.started,details.lastActivity||0)&&page.activityAt<=Date.now())
        details.lastActivity=page.activityAt
      details.next=Math.max(details.next||0,page.next)
      // Un résultat abrégé concerne cette commande seule. L'ancien indicateur
      // mélangeait les deux cas, on le conserve pour les copies historiques.
      if(details.journalPartial&&details.journalGap==null)details.journalUnverified=true
      details.journalGap=Boolean(details.journalGap||page.partial&&!page.stalled)
      details.journalPending=Boolean(page.stalled)
      details.journalPartial=Boolean(details.journalUnverified||details.journalGap||details.journalPending)
      const body=j.result?this.must('messages',j.result).body.trim():null
      const seen=new Set(events.map(e=>e.seq))
      const additions=[]
      for(const e of page.events){
        if(!Number.isSafeInteger(e.seq)||e.type==='note'&&e.text.trim()===body)continue
        if(typeof e.step==='string'&&!j.ended&&j.details.round===source.details?.round&&e.seq>(details.planStep?.seq??-1))
          details.planStep={seq:e.seq,title:e.step}
        this.history.saveStep(j.thread,j.key,{ref:String(e.seq),position:e.seq,time:e.time||j.started,kind:e.type,
          status:e.failed?'failed':'completed',label:e.text,detail:{text:e.text,input:e.input,output:e.output,
            notice:e.partial?'Bridget a conservé une partie du résultat de cette opération.':undefined}})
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
    return this.conclude(j.key)||changed||details.planStep!==j.details.planStep||details.turnEnded!==j.details.turnEnded||details.turnObserved!==j.details.turnObserved||details.journalUnavailable!==j.details.journalUnavailable||details.journalPartial!==j.details.journalPartial
  }
  // Un état de suivi est réversible. Ne jamais en déduire une annulation,
  // une remise ou une fin de travail. Un seul avis par demande, même après reprise.
  reviewProgress(source,verified,now=Date.now()){
    if(!this.db.isOpen||source?.kind!=='mission')return false
    const j=this.job(source.key)
    if(!j||j.task!==source.task||j.child!==source.child||j.remoteId!==source.remoteId||
        j.details.round!==source.details.round||j.phase!==source.phase||!['working','accepted'].includes(j.phase))return false
    const d=j.details,at=lastProgress(j,now),age=now-at
    const started=d.lastActivity||j.events.some(e=>e.time>=j.started&&e.time<=now)
    const kind=!verified?'receipt':d.journalUnavailable||d.journalPending?'journal':started?'quiet':'start'
    const watch=age>=progressDelay&&!d.waiting&&!d.pending?.length&&!d.quotaWait&&!['result_available','completed','succeeded'].includes(d.receipt)
      ?{kind,at,alert:age>=600000}:null
    if(json(d.watch??null)===json(watch))return false
    return this.transaction(()=>{
      const id=j.key+':silence'
      if(watch?.alert&&!d.watch?.alert){
        const body=kind==='start'?'Démarrage non confirmé depuis dix minutes.':
          kind==='quiet'?'Aucune activité reçue depuis dix minutes.':'Suivi incomplet depuis la dernière activité.'
        this.notify(id,j.thread,body+' Le suivi reste actif. Aucun renvoi.')
      }else if(!watch?.alert&&d.watch?.alert)this.run('UPDATE alerts SET seen=1 WHERE id=?',id)
      if(watch)d.watch=watch
      else delete d.watch
      this.run('UPDATE jobs SET details=? WHERE key=?',json(d),j.key)
      return true
    })
  }
  notify(id,thread,body){
    const category=id.endsWith(':decision')?'permission':id.endsWith(':finished')?'resultat':'incident'
    const now=Date.now()
    const snoozed=Boolean(thread&&category==='resultat'&&Number(this.one('SELECT snoozed_until FROM threads WHERE id=?',thread)?.snoozed_until||0)>now)
    if(this.pref('prefs').channels?.[category]!=='coupe')
      this.run('INSERT OR IGNORE INTO alerts(id,thread,body,time,seen) VALUES(?,?,?,?,?)',id,thread,body,now,bit(snoozed))
  }
  unread(thread){
    return this.all('SELECT id FROM alerts WHERE thread=? AND seen=0 ORDER BY rowid DESC LIMIT 80',thread).map(x=>x.id)
  }
  unseenReply(thread,message){
    const row=this.one(`SELECT m.id,coalesce(json_extract(m.meta,'$.ended'),0) ended
      FROM messages m LEFT JOIN jobs j ON j.key=m.job AND j.thread=m.thread
      WHERE m.id=? AND m.thread=? AND m.role='assistant'
        AND NOT coalesce(json_extract(m.meta,'$.inherited'),0)
        AND ((j.phase='finished' AND j.result=m.id) OR (j.phase IS NULL
          AND json_extract(m.meta,'$.status')='completed' AND json_extract(m.meta,'$.ended')>0
          AND NOT coalesce(json_extract(m.meta,'$.partial'),0)))
        AND NOT EXISTS(SELECT 1 FROM read_replies r WHERE r.message=m.id
          AND r.ended=coalesce(json_extract(m.meta,'$.ended'),0))`,message,thread)
    return row||undefined
  }
  markBranch(scope,read){
    requireThat(typeof read==='boolean'&&typeof scope==='string','Choisissez un élément de la colonne.')
    return this.transaction(()=>{
      const members=readingScopes(this.tree()).get(scope)
      requireThat(members?.size,'Ce classement ne contient aucun agent.')
      const agents=json([...members])
      const rows=this.all(`SELECT t.id,(SELECT m.id FROM messages m WHERE m.thread=t.id
        ORDER BY m.time DESC,m.id DESC LIMIT 1) last FROM threads t
        WHERE t.agent IN (SELECT value FROM json_each(?))`,agents)
      // Le rappel manuel ne recrée ni notification ni résultat de mission.
      this.run('UPDATE threads SET unread_mark=? WHERE agent IN (SELECT value FROM json_each(?))',
        read?null:randomUUID(),agents)
      if(read){
        this.run(`UPDATE alerts SET seen=1 WHERE seen=0 AND thread IN
          (SELECT id FROM threads WHERE agent IN (SELECT value FROM json_each(?)))`,agents)
        for(const row of rows){
          const reply=row.last&&this.unseenReply(row.id,row.last)
          if(reply)this.run('INSERT OR REPLACE INTO read_replies(message,ended) VALUES(?,?)',reply.id,reply.ended)
        }
      }
      return {count:rows.length}
    })
  }
  markSeen(thread,alerts=[],reply,mark){
    requireThat(Array.isArray(alerts)&&alerts.length<=80&&alerts.every(id=>typeof id==='string'&&id.length<=512),'Liste de lecture incorrecte.')
    if(typeof mark==='string')this.run('UPDATE threads SET unread_mark=NULL WHERE id=? AND unread_mark=?',thread,mark)
    if(reply&&Number.isSafeInteger(reply.id)&&Number.isSafeInteger(reply.ended)
      &&this.unseenReply(thread,reply.id)?.ended===reply.ended)
      this.run('INSERT OR REPLACE INTO read_replies(message,ended) VALUES(?,?)',reply.id,reply.ended)
    if(alerts.length)this.run('UPDATE alerts SET seen=1 WHERE thread=? AND id IN (SELECT value FROM json_each(?))',thread,json(alerts))
  }
  inbox(project){
    return this.all('SELECT id,payload,time FROM incoming WHERE project=? AND thread IS NULL ORDER BY time DESC LIMIT 100',project)
  }
  resolveWaiting(project,after){
    if(after===undefined)after=0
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
    const matches=this.all(`SELECT key,thread,phase,kind,payload,task,child,remoteId FROM jobs WHERE project=? AND
      ((? IS NOT NULL AND (remoteId=? OR key=?)) OR (? IS NOT NULL AND task=?)) ORDER BY started DESC LIMIT 2`,
      project,ref,ref,ref,m.task||null,m.task||null)
    if(matches.length!==1) return null
    const job=matches[0]
    if(job.payload.transferred||custody(this,this.getThread(job.thread).agent).state!=='active')return null
    if(m.task && job.task!==m.task) return null
    if(ref&&ref!==job.key&&ref!==job.remoteId)return null
    const author=job.payload.address||job.child
    if((job.kind!=='local'||m.from!=null)&&(!uuid(author)||m.from!==author))return null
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
      if(this.one('SELECT 1 FROM deleted_receipts WHERE project=? AND id=?',project,m.id))return null
      const result=this.run('INSERT OR IGNORE INTO incoming(project,id,payload,time) VALUES(?,?,?,?)',project,m.id,json(m),Date.now())
      if(!result.changes){
        const prior=this.one('SELECT thread,payload FROM incoming WHERE project=? AND id=?',project,m.id)
        requireThat(['from','replyTo','task','text'].every(k=>(prior.payload[k]??null)===(m[k]??null))&&
          Boolean(prior.payload.notice)===Boolean(m.notice),'Un retour différent porte déjà cette référence. Vérifiez la remise.')
        return prior.thread
      }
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
