// Cet adaptateur n'ouvre la source qu'à la demande. Les fils récupérés
// restent lisibles avec la seule base du bureau, même si la source disparaît.
import { DatabaseSync } from 'node:sqlite'
import { lstatSync } from 'node:fs'
import { readdir, lstat } from 'node:fs/promises'
import { join, dirname, basename } from 'node:path'
import { homedir } from 'node:os'
import { setImmediate as giveTime } from 'node:timers/promises'
import { requireThat, uuid } from './store.mjs'
import { bounded } from './workspace.mjs'
import { run } from './system.mjs'

const prefix='orchestration_v2_projection_'
const list=v=>Array.isArray(v)?v:[]
const date=v=>Date.parse(v)||0
const name=(v,fallback='Conversation')=>String(v||'').replace(/\p{Cc}/gu,' ').trim().slice(0,175)||fallback
const statusOf=v=>['failed','interrupted','cancelled','queued','pending','running','rolled_back'].includes(v)?v:'completed'
const origin='t3'
const detailFields={
  command_execution:['input','output','exitCode'],dynamic_tool:['toolName','input','output'],
  file_change:['fileName','diffStr','changes'],file_search:['pattern','patterns','results'],
  approval_request:['requestKind','prompt','decision'],user_input_request:['questions','questionAnswer'],
  web_search:['query','queries','patterns','results'],handoff:['strategy','summary'],error:['failure'],
  thread_created:[],secret_request:[],todo_list:['todos','items','plan'],checkpoint:['files'],notification:['summary','detail'],
  assistant_message:['text'],subagent:['prompt','summary','result'],system_notice:['message','text'],
  run_interrupt_request:['reason'],run_interrupt_result:['message'],compaction:['summary']
}
const forbidden=/^(?:thoughts?|thinking|reasoning|private[_-]?reasoning|encrypted[_-]?content|access[_-]?token|authorization|cookie|password|secret|api[_-]?key)$/i
function printable(v){
  if(typeof v==='string')return v
  return JSON.stringify(v,(key,value)=>forbidden.test(key)?undefined:value,2)
}
function step(p,r){
  const detail={}
  for(const field of detailFields[p.type]||[]){
    if(p[field]!==null&&p[field]!==undefined)detail[field]=printable(p[field])
  }
  if(!Object.keys(detail).length&&p.title)detail.text=p.title
  return {ref:p.id,position:p.ordinal,time:date(p.startedAt)||date(r.requested_at),kind:p.type,status:p.status,
    label:name(p.toolName||p.fileName||p.title||p.text||detail.input,''),detail}
}
function author(p){
  if(p.type==='assistant_message')return 'assistant'
  if(p.createdBy==='agent'||p.notification)return 'agent'
  // Un message acheminé par une intégration peut être attribué au compte humain.
  // Seule une saisie attestée est présentée comme celle de l'utilisateur.
  return p.createdBy==='user'&&['web','mobile','desktop'].includes(p.creationSource)?'user':'integration'
}
const fold=v=>String(v).toLowerCase().normalize('NFC')
const safely=(txt,fallback)=>txt?JSON.parse(txt)??fallback:fallback

class Reader {
  constructor(source){
    requireThat(lstatSync(source,{throwIfNoEntry:false})?.isFile(),'Aucune archive locale sur ce poste.')
    this.db=new DatabaseSync(source,{readOnly:true,allowExtension:false})
    try{
      this.db.exec('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;PRAGMA busy_timeout=1000')
      const tables=new Set(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name))
      requireThat(tables.has('projection_projects')&&['threads','runs','turn_items'].every(key=>tables.has(prefix+key)),
        'La structure de cette archive ne permet pas une reprise sûre.')
      this.hasMessages=tables.has(prefix+'messages')
      this.statements=new Map()
    }catch(error){this.close();throw error}
  }
  read(sql,...args){
    if(!this.statements.has(sql))this.statements.set(sql,this.db.prepare(sql.replaceAll('@p',prefix)))
    return this.statements.get(sql).all(...args)
  }
  close(){this.db.close()}
  // Une liste de tours matérialisée par la source fait foi. Sur une ancienne
  // bifurcation, remonter jusqu'au tour de coupure, jamais au-delà.
  ancestry(row,visited=new Set()){
    const id=row.thread_id
    requireThat(!visited.has(id)&&visited.size<64,'La filiation de cette conversation est incohérente.')
    visited.add(id)
    const fork=row.forkedFrom||safely(row.payload_json,{}).forkedFrom
    const saved=safely(row.fork_run_ids_json,null)
    if(Array.isArray(saved)){
      if(!saved.length)return []
      const items=this.read(`SELECT r.* FROM json_each(?) j JOIN @pruns r ON r.run_id=j.value ORDER BY j.key`,JSON.stringify(saved))
      requireThat(items.length===saved.length&&new Set(saved).size===saved.length&&
        (!fork?.runId||saved.at(-1)===fork.runId),'Une partie de l’historique d’origine est absente. La suite du fil peut être reprise séparément.')
      return items
    }
    if(!fork||fork.type!=='run')return []
    const [parent]=this.read('SELECT * FROM @pthreads WHERE thread_id=? AND deleted_at IS NULL',fork.threadId)
    const [cut]=this.read('SELECT ordinal FROM @pruns WHERE thread_id=? AND run_id=?',fork.threadId,fork.runId)
    requireThat(cut&&parent,'Le point de séparation du fil d’origine manque.')
    return [...this.ancestry(parent,visited),...this.read('SELECT * FROM @pruns WHERE thread_id=? AND ordinal<=? ORDER BY ordinal',fork.threadId,cut.ordinal)]
  }
  turns(row){
    const inherited=this.ancestry(row)
    const own=this.read('SELECT * FROM @pruns WHERE thread_id=? ORDER BY ordinal',row.thread_id)
    return [...new Map([...inherited,...own].map(r=>[r.run_id,r])).values()]
  }
  stamp(run){
    // Détecter aussi les événements tardifs sur un tour déjà clos, sans
    // charger ses entrées ou les sorties longues pour la seconde lecture.
    const cells=this.read('SELECT count(*) n FROM @pturn_items WHERE run_id=?',run.run_id)[0].n
    const messages=this.hasMessages?this.read('SELECT count(*) n FROM @pmessages WHERE run_id=?',run.run_id)[0].n:0
    return [run.status,run.completed_at,cells,messages].join('|')
  }
  // Deux projections complémentaires. Les notifications peuvent ne figurer
  // que dans messages. Les éléments d'activité fournissent la phase et l'ordre.
  items(r){
    const args=[r.run_id,r.thread_id]
    const rows=this.read(`SELECT turn_item_id,ordinal,type,status,
      CASE WHEN type='secret_request' THEN '{}' ELSE payload_json END AS payload_json FROM @pturn_items
      WHERE run_id=? AND thread_id=? AND type NOT IN ('reasoning','thought','thinking')
      ORDER BY ordinal`,...args)
    const messages=new Map()
    // Le filtre unaire empêche SQLite de reparcourir tout le fil par date
    // pour chacun de ses tours. L'index de run_id borne la lecture.
    if(this.hasMessages)for(const m of this.read(`SELECT message_id,role,payload_json FROM @pmessages
      WHERE run_id=? AND +thread_id=? AND role IN ('user','assistant') ORDER BY created_at`,...args)){
      messages.set(m.message_id,JSON.parse(m.payload_json))
    }
    const items=[]
    for(const row of rows){
      const p=JSON.parse(row.payload_json)
      if(!Object.hasOwn(detailFields,row.type)&&row.type!=='user_message')continue
      const msg=messages.get(p.messageId)
      if(msg)messages.delete(p.messageId)
      items.push({...msg,...p,id:row.turn_item_id,type:row.type,ordinal:row.ordinal,status:row.status,
        attachments:list(p.attachments).length?p.attachments:msg?.attachments})
    }
    for(const [key,p] of messages){
      items.push({...p,id:'message:'+key,messageId:key,type:p.role+'_message',ordinal:items.length,
        startedAt:p.createdAt,status:p.streaming?'running':'completed'})
    }
    return items.sort((a,b)=>a.ordinal-b.ordinal)
  }
}

export class Archive {
  constructor({store,workspace,binary,source=join(homedir(),'.t3/userdata/statev2.sqlite'),identify}){
    this.s=store
    this.workspace=workspace
    this.source=source
    this.identify=identify||((keys)=>run(binary,['--history-identities'],{structured:true,input:JSON.stringify(keys)}))
  }
  async catalog(reader,project,{archived=false,children=false,query='',addresses}={}){
    const p=this.s.must('projects',project)
    const rows=reader.read(`SELECT t.thread_id,t.title,t.created_at,t.updated_at,t.archived_at,t.fork_run_ids_json,
      p.workspace_root,json_extract(t.payload_json,'$.group.name') AS groupName,
      json_extract(t.payload_json,'$.pinnedAt') AS pin,json_extract(t.payload_json,'$.forkedFrom') AS fork
      FROM @pthreads t JOIN projection_projects p ON p.project_id=t.project_id AND p.deleted_at IS NULL
      WHERE t.deleted_at IS NULL AND (t.archived_at IS NOT NULL)=?
      AND ifnull(json_extract(t.payload_json,'$.lineage.relationshipToParent')='subagent',0)=?
      ORDER BY t.updated_at DESC,t.thread_id`,Number(archived===true),Number(children===true))
    const existing=new Map(this.s.all("SELECT address,id FROM agents WHERE project=? AND kind='contact'",p.id).map(a=>[a.address,a.id]))
    const taken=new Map(this.s.all('SELECT o.remote,o.thread,o.fetched FROM origins o JOIN threads t ON t.id=o.thread WHERE t.project=? AND o.source=?',p.id,origin).map(r=>[r.remote,r]))
    const wanted=addresses&&new Set(addresses)
    const search=fold(query.trim().slice(0,160))
    const visible=[]
    for(let i=0;i<rows.length;i+=512){
      const slice=rows.slice(i,i+512)
      const ids=await this.identify(slice.map(r=>r.thread_id))
      requireThat(ids.length===slice.length&&ids.every(uuid),'Les identités de la source ne peuvent pas être vérifiées.')
      for(const [j,row] of slice.entries()){
        const address=ids[j]
        if(wanted&&!wanted.has(address))continue
        const title=name(row.title)
        const group=row.groupName||''
        const root=row.workspace_root
        if(search&&!fold([title,group,root,address].join(' ')).includes(search))continue
        const link=taken.get(row.thread_id)
        visible.push({...row,address,title,group,root,archived:!!row.archived_at,existing:existing.get(address),
          imported:link?.thread,updated:date(row.updated_at),fetched:link?.fetched,forkedFrom:safely(row.fork,null)})
      }
    }
    return visible
  }
  async list(q){
    const reader=new Reader(this.source)
    try{
      const rows=await this.catalog(reader,q.project,q)
      const offset=Number.isSafeInteger(q.offset)&&q.offset>0?q.offset:0
      return {total:rows.length,next:rows.length>offset+60?offset+60:null,rows:rows.slice(offset,offset+60).map(
        ({address,title,group,root,archived,existing,imported,updated,fetched,forkedFrom})=>({
          address,title,group,root,archived,existing,imported,updated,fetched,forked:!!forkedFrom
        }))}
    }finally{reader.close()}
  }
  classify(project,row){
    let groupId=null
    for(const g of row.group.split('/').map(x=>x.trim()).filter(Boolean).slice(0,12)){
      const label=name(g)
      const known=this.s.one('SELECT id FROM groups_local WHERE project=? AND parent IS ? AND name=?',project,groupId,label)
      groupId=(known||this.s.group(project,{parent:groupId,name:label})).id
    }
    return groupId
  }
  bind(project,row){
    const s=this.s
    return s.transaction(()=>{
      if(row.imported){
        const f=s.getThread(row.imported)
        const a=s.must('agents',f.agent)
        requireThat(f.project===project&&a.address===row.address,'Le rattachement ne correspond plus à la source.')
        return f
      }
      const groupId=row.existing?null:this.classify(project,row)
      const a=s.agent(project,{kind:'contact',address:row.address,name:row.title,groupId,pilot:row.title.startsWith('★'),favorite:!!row.pin})
      // Une unique conversation existante peut accueillir son passé. Ne jamais
      // arbitrer entre deux conversations distinctes du même interlocuteur.
      const candidates=s.all(`SELECT t.* FROM threads t WHERE t.agent=? AND t.target=? AND NOT EXISTS
        (SELECT 1 FROM origins o WHERE o.thread=t.id) LIMIT 2`,a.id,a.id)
      let f
      if(candidates.length===1){
        f=candidates[0]
        // Une fiche déjà classée, renommée ou utilisée garde tous ses réglages.
        if(!f.manual&&!f.version&&!f.archived&&f.title==='Nouvel échange'&&!s.one('SELECT id FROM messages WHERE thread=? LIMIT 1',f.id)){
          if(!a.groupId&&a.name===row.title&&!a.mandate)
            s.agent(project,{id:a.id,groupId:this.classify(project,row),pilot:a.pilot||row.title.startsWith('★')})
          s.run('UPDATE threads SET title=? WHERE id=?',row.title,f.id)
        }
      }else {
        f=s.newThread(a.id,row.title)
        s.run('UPDATE threads SET updated=?,archived=?,favorite=? WHERE id=?',date(row.updated_at),Number(row.archived),Number(!!row.pin),f.id)
      }
      s.run('INSERT INTO origins(thread,source,remote,address,originRoot) VALUES (?,?,?,?,?)',f.id,origin,row.thread_id,row.address,row.root||'')
      return f
    })
  }
  async piece(project,a){
    const label=name(basename(String(a?.name||'')),'Pièce jointe')
    const missing={name:label,missing:true,size:Number(a?.sizeBytes)||0}
    if(!a||typeof a.id!=='string'||!/^[\w.-]{1,250}$/.test(a.id))return missing
    const key=origin+':'+a.id
    const found=this.s.one('SELECT f.id,f.name,f.mime,f.size FROM files f JOIN file_sources x ON x.file=f.id AND f.project=x.project WHERE x.project=? AND x.source=?',project.id,key)
    if(found)return found
    const dir=join(dirname(this.source),'attachments')
    if(!this.paths){
      this.paths=new Map()
      if(!(await lstat(dir).catch(()=>null))?.isDirectory())return missing
      for(const file of await readdir(dir)){
        const id=file.replace(/\.[^.]+$/,'')
        this.paths.set(id,this.paths.has(id)?null:file)
      }
    }
    const file=this.paths.get(a.id)
    if(!file)return missing
    const data=await bounded(join(dir,file)).catch(()=>null)
    if(!data||(Number.isInteger(a.sizeBytes)&&a.sizeBytes!==data.length))return missing
    return this.workspace.saveBytes(project,label,data,key)
  }
  async copyTurn(reader,project,f,r,source){
    const s=this.s,turn=origin+':'+r.run_id
    const saved=s.one('SELECT stamp FROM turns WHERE thread=? AND turn=?',f.id,turn)
    const signature=reader.stamp(r)
    // Un tour en cours ou une pièce absente reste à compléter à la prochaine lecture.
    if(saved?.stamp===signature&&r.completed_at&&!['running','pending','queued'].includes(r.status))return null
    const items=reader.items(r)
    const response=items.filter(p=>p.type==='assistant_message')
    const explicit=response.some(p=>p.phase==='final_answer')
    const last=response.at(-1)
    const steps=[],messages=[],notes=[],answers=[]
    let missing=0,files=0
    const run=safely(r.payload_json,{})
    const meta={origin,turn,started:date(run.startedAt)||date(r.requested_at),ended:date(r.completed_at),
      provider:r.provider,status:statusOf(r.status),inherited:r.thread_id!==source.thread_id}
    for(const p of items){
      const assistant=p.type==='assistant_message'
      const final=assistant&&(p.phase==='final_answer'||!p.phase&&!explicit&&last===p&&r.status!=='running')
      if(p.type!=='user_message'&&!final&&!list(p.attachments).length){
        steps.push(step(p,r))
        if(assistant)notes.push(origin+':'+(p.messageId||p.id))
        continue
      }
      const pieces=[]
      for(const a of list(p.attachments)){
        const piece=await this.piece(project,a)
        if(piece.missing)missing++
        else files++
        pieces.push(piece)
      }
      if(assistant)answers.push(p.id)
      const role=author(p)
      const sourceId=origin+':'+(p.messageId||p.id)
      messages.push({role,body:String(p.text??''),time:date(p.startedAt)||date(p.createdAt)||meta.started,
        files:pieces,meta:{...meta,sourceId,target:f.agent,source:p.creationSource,phase:p.phase,
          partial:!!p.streaming||['interrupted','failed','cancelled','rolled_back'].includes(p.status)}})
    }
    let anchor=messages.findLast(m=>m.role==='assistant')||messages.at(-1)
    if(!anchor&&steps.length){
      anchor={role:'event',body:'',time:meta.started,files:[],meta:{...meta,sourceId:turn+':work',target:f.agent}}
      messages.push(anchor)
    }
    if(anchor)anchor.meta.steps=steps.length
    const added=s.transaction(()=>{
      let count=0
      // L'étape provisoire disparaît seulement quand le même tour possède
      // une vraie réponse. Ne jamais retirer un texte ou une pièce d'origine.
      if(saved){
        if(anchor&&anchor.role!=='event')
          s.run("DELETE FROM messages WHERE thread=? AND role='event' AND json_extract(meta,'$.sourceId')=?",f.id,turn+':work')
        // Certains fournisseurs précisent la phase après coup. Changer la
        // présentation sans garder le même texte deux fois dans la recherche.
        for(const ref of notes)
          s.run("DELETE FROM messages WHERE thread=? AND json_extract(meta,'$.sourceId')=? AND role='assistant' AND job IS NULL AND files='[]'",f.id,ref)
        for(const ref of answers)s.run('DELETE FROM steps WHERE thread=? AND turn=? AND ref=?',f.id,turn,ref)
      }
      for(const msg of messages)count+=s.history.saveMessage(f.id,msg)
      for(const entry of steps)s.history.saveStep(f.id,turn,entry)
      s.run('INSERT OR REPLACE INTO turns(thread,turn,stamp,meta) VALUES(?,?,?,?)',f.id,turn,missing?'':signature,JSON.stringify({...meta,missing,files}))
      return count
    })
    return {added,missing,files,steps:steps.length}
  }
  async import(q,progress=()=>{}){
    requireThat(!this.busy,'Une récupération est déjà en cours sur ce poste.')
    const {addresses,project}=q
    requireThat(Array.isArray(addresses)&&addresses.length>0&&addresses.length<=100&&addresses.every(uuid)&&new Set(addresses).size===addresses.length,
      'Choisissez de une à cent conversations distinctes.')
    const reader=new Reader(this.source)
    this.busy=true
    const result={messages:0,files:0,missing:0,steps:0,threads:[]}
    try{
      const p=this.s.must('projects',project)
      const rows=await this.catalog(reader,project,{addresses,archived:q.archived,children:q.children})
      requireThat(rows.length===addresses.length&&new Set(rows.map(r=>r.address)).size===addresses.length,'La sélection a changé. Vérifiez la source avant de poursuivre.')
      for(const row of rows){
        const runs=reader.turns(row)
        const f=this.bind(project,row)
        let i=0
        for(const r of runs){
          const changed=await this.copyTurn(reader,p,f,r,row)
          if(changed){
            result.messages+=changed.added
            result.missing+=changed.missing
            result.files+=changed.files
            result.steps+=changed.steps
          }
          i++
          if(i===1||i%20===0||i===runs.length){
            progress({id:f.id,title:row.title,current:i,total:runs.length,done:result.threads.length,count:rows.length})
            await giveTime()
          }
        }
        this.s.run('UPDATE origins SET fetched=? WHERE thread=?',Date.now(),f.id)
        result.threads.push({id:f.id,address:row.address})
      }
      return result
    }finally{reader.close();this.busy=false;this.paths=null}
  }
}
