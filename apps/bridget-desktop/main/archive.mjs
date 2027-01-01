// La source est ouverte en lecture seule, sur demande ou suivi activé. Les fils
// restent lisibles avec la seule base du bureau, même si la source disparaît.
import { digest,unpack } from './history.mjs'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { readdir, lstat, realpath } from 'node:fs/promises'
import { join, dirname, basename, isAbsolute, normalize } from 'node:path'
import { homedir } from 'node:os'
import { setImmediate as giveTime } from 'node:timers/promises'
import { requireThat, uuid } from './store.mjs'
import { recordedTurn as statusOf } from '../renderer/turn-states.mjs'
import {isImage} from './piece-uploads.mjs'
import {pieceLimit} from '../renderer/piece-limits.mjs'
import { bounded } from './workspace.mjs'
import { run } from './system.mjs'
import { custody,writable } from './custody.mjs'

const prefix='orchestration_v2_projection_'
const list=v=>Array.isArray(v)?v:[]
const date=v=>Date.parse(v)||0
const name=(v,fallback='Conversation')=>String(v||'').replace(/\p{Cc}/gu,' ').trim().slice(0,175)||fallback
const origin='t3'
const closed=r=>r.completed_at&&['completed','interrupted','cancelled','failed','rolled_back'].includes(r.status)
const reuseKey=(project,r)=>JSON.stringify([project.id,r.thread_id,r.run_id])
const versionOf=row=>JSON.stringify([row.type,row.ordinal,row.status,row.updated_at])
const detailFields={
  command_execution:['input','output','exitCode'],dynamic_tool:['toolName','input','output'],
  file_change:['fileName','diffStr','changes'],file_search:['pattern','patterns','results'],
  approval_request:['requestKind','prompt','decision'],user_input_request:['questions','questionAnswer'],
  web_search:['query','queries','patterns','results'],handoff:['strategy','summary'],error:['failure'],
  thread_created:[],secret_request:[],todo_list:['todos','items','plan'],checkpoint:['files'],notification:['summary','detail'],
  assistant_message:['text'],subagent:['prompt','summary','result'],system_notice:['message','text'],
  run_interrupt_request:['reason'],run_interrupt_result:['message'],compaction:['summary']
}
const viewable=/\.(?:png|jpe?g|webp|gif)$/i
const viewLimit=8*1024*1024
// Le texte libre, les liens externes et les images sans original confirmé
// restent intacts. Seuls les octets déjà conservés dans cette étape sont retirés.
function referenceOutput(output,file){
  if(typeof output!=='string'||!file.digest||output.length<4*Math.ceil(file.size/3))return output
  const marker='Image jointe à cette étape ('+file.size+' octets, SHA-256 '+file.digest+')'
  let replaced=false
  function replace(key,value){
    if(typeof value!=='string')return value
    const prefix=/^data:image\/(?:png|jpeg|webp|gif);base64,/i.exec(value)
    if(!prefix&&!(key==='data'&&this?.type==='image'))return value
    const encoded=prefix?value.slice(prefix[0].length):value
    if(encoded.length!==4*Math.ceil(file.size/3))return value
    const bytes=Buffer.from(encoded,'base64')
    if(bytes.length!==file.size||digest(bytes)!==file.digest||bytes.toString('base64')!==encoded)return value
    replaced=true
    return marker
  }
  if(!/^\s*[[{]/.test(output))return replace('',output)
  try{
    const compact=JSON.stringify(JSON.parse(output),replace,2)
    return replaced?compact:output
  }catch{return output}
}
export {isImage} from './piece-uploads.mjs'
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
  if(p.viewedImagePath&&typeof p.viewedImagePath==='string'&&isAbsolute(p.viewedImagePath))
    detail.imageSource={version:1,key:createHash('sha256').update(normalize(p.viewedImagePath)).digest('hex')}
  if(p.completedAt&&date(p.completedAt)>=date(p.startedAt)&&date(p.startedAt))
    detail.duration=String((date(p.completedAt)-date(p.startedAt))/1000)+' s'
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

// T3 stocke les chemins de groupes sous forme de noms. Un sous-groupe ne
// fournit un projet que si son groupe racine a un seul identifiant observé.
export function groupProjectRoots(rows){
  const roots=new Map()
  for(const row of rows){
    const name=groupRootName(row.groupName)
    if(!name||name!==row.groupName.trim()||!uuid(row.groupIdentity))continue
    if(!roots.has(name))roots.set(name,row.groupIdentity)
    else if(roots.get(name)!==row.groupIdentity)roots.set(name,null)
  }
  return roots
}
function groupRootName(value){
  if(typeof value!=='string'||value.length>240||/\p{Cc}/u.test(value))return ''
  const parts=value.split('/').map(part=>part.trim())
  return parts.every(Boolean)?parts[0]:''
}
export function importedProject(row,roots){
  const name=groupRootName(row.groupName),id=roots.get(name)
  const identity=row.groupIdentity
  if(!id||typeof identity!=='string'||!identity||identity.length>240||
    identity.trim()!==identity||/[\p{Cc}\p{Cf}]/u.test(identity))return null
  return row.groupName.trim()!==name||identity===id?{id,name}:null
}

export class Reader {
  constructor(source){
    requireThat(lstatSync(source,{throwIfNoEntry:false})?.isFile(),'Aucune archive locale sur ce poste.')
    this.db=new DatabaseSync(source,{readOnly:true,allowExtension:false})
    try{
      this.db.exec('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;PRAGMA busy_timeout=1000;PRAGMA cache_size=-32768')
      const tables=new Set(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name))
      requireThat(tables.has('projection_projects')&&['threads','runs','turn_items'].every(key=>tables.has(prefix+key)),
        'La structure de cette archive ne permet pas une reprise sûre.')
      this.hasMessages=tables.has(prefix+'messages')
      this.hasProjectTitle=this.db.prepare('PRAGMA table_info(projection_projects)').all().some(c=>c.name==='title')
      this.hasCounts=tables.has(prefix+'thread_item_counts')
      this.hasMessageDates=this.hasMessages&&this.db.prepare('PRAGMA table_info('+prefix+'messages)').all().some(c=>c.name==='updated_at')
      this.statements=new Map()
      this.verified=new Map()
      this.live=new Map()
    }catch(error){this.close();throw error}
  }
  read(sql,...args){
    if(!this.statements.has(sql))this.statements.set(sql,this.db.prepare(sql.replaceAll('@p',prefix)))
    return this.statements.get(sql).all(...args)
  }
  rows({archived,children,ids}={}){
    return this.read(`SELECT t.thread_id,t.title,t.created_at,t.updated_at,t.archived_at,t.fork_run_ids_json,
      p.workspace_root,`+(this.hasProjectTitle?'p.title':'NULL')+` AS projectTitle,
      json_extract(t.payload_json,'$.historyOrigin') AS historyOrigin,
      json_extract(t.payload_json,'$.group.name') AS groupName,
      json_extract(t.payload_json,'$.group.id') AS groupIdentity,
      json_extract(t.payload_json,'$.pinnedAt') AS pin,json_extract(t.payload_json,'$.forkedFrom') AS fork
      FROM @pthreads t JOIN projection_projects p ON p.project_id=t.project_id AND p.deleted_at IS NULL
      WHERE t.deleted_at IS NULL AND (t.archived_at IS NOT NULL)=?
      AND ((CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json,'$.lineage.relationshipToParent') END) IS 'subagent')=?`+
      (ids?' AND t.thread_id IN (SELECT value FROM json_each(?))':'')+
      ' ORDER BY t.updated_at DESC,t.thread_id',Number(archived===true),Number(children===true),...(ids?[JSON.stringify(ids)]:[]))
  }
  close(){this.db.close()}
  version(){return this.read('PRAGMA data_version')[0].data_version}
  index(){
    return this.read(`SELECT t.thread_id,t.updated_at,t.project_id,t.title,
      json_extract(t.payload_json,'$.group.name') AS groupName,
      json_extract(t.payload_json,'$.group.id') AS groupIdentity,
      json_extract(t.payload_json,'$.pinnedAt') AS pin
      FROM @pthreads t
      JOIN projection_projects p ON p.project_id=t.project_id
      WHERE t.archived_at IS NULL AND t.deleted_at IS NULL AND p.deleted_at IS NULL
      AND (CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json,'$.lineage.relationshipToParent') END) IS NOT 'subagent'`)
  }
  heads(ids){
    // Conserver le prédicat exact de l’index partiel des tours actifs. Une valeur
    // supplémentaire force la relecture de toute la table à chaque passage.
    return this.read(`WITH live AS (SELECT thread_id,min(ordinal) AS floor FROM @pruns
      WHERE status IN ('queued','preparing','starting','running','waiting') GROUP BY thread_id)
      SELECT j.value AS id,r.run_id,r.ordinal,r.status,r.completed_at,live.floor`+
      (this.hasCounts?',c.item_count':'')+` FROM json_each(?) j
      LEFT JOIN @pruns r ON r.run_id=(SELECT run_id FROM @pruns
        WHERE thread_id=j.value ORDER BY ordinal DESC LIMIT 1)
      LEFT JOIN live ON live.thread_id=j.value`+
      (this.hasCounts?' LEFT JOIN @pthread_item_counts c ON c.thread_id=j.value':''),JSON.stringify(ids))
  }
  current(id,thread){return this.read('SELECT * FROM @pruns WHERE run_id=? AND thread_id=?',id,thread)[0]}
  since(row,floor){
    if(floor==null)return this.legacy(row).slice(-1)
    return this.read('SELECT * FROM @pruns WHERE thread_id=? AND ordinal>=? ORDER BY ordinal DESC',row.thread_id,floor)
  }
  // Les anciennes conversations précèdent les identifiants de tour. Conserver
  // chaque message, même deux réponses consécutives, et borner les pages lues.
  legacy(row){
    if(!this.hasMessages||row.historyOrigin!=='v1_import')return []
    const records=this.read('SELECT message_id,created_at,'+(this.hasMessageDates?'updated_at':'created_at AS updated_at')+
      " FROM @pmessages WHERE thread_id=? AND run_id IS NULL AND role IN ('user','assistant') ORDER BY created_at,message_id",row.thread_id)
    const pages=[]
    for(let i=0;i<records.length;i+=48){
      const batch=records.slice(i,i+48)
      pages.push({thread_id:row.thread_id,run_id:'legacy:'+row.thread_id+':'+batch[0].message_id,legacy:batch,
        status:'completed',requested_at:batch[0].created_at,completed_at:batch.at(-1).created_at})
    }
    return pages
  }
  // Chaque branche fixe son propre point de séparation. La source conserve
  // la portion héritée même si le fil parent ne figure plus dans la liste.
  ancestry(row,visited=new Set()){
    const id=row.thread_id
    requireThat(!visited.has(id)&&visited.size<64,'La filiation de cette conversation est incohérente.')
    visited.add(id)
    const fork=row.forkedFrom||safely(row.payload_json,{}).forkedFrom
    const saved=safely(row.fork_run_ids_json,null)
    if(!fork||fork.type!=='run')return []
    const [parent]=this.read("SELECT *,json_extract(payload_json,'$.historyOrigin') historyOrigin FROM @pthreads WHERE thread_id=?",fork.threadId)
    const [cut]=this.read('SELECT ordinal FROM @pruns WHERE thread_id=? AND run_id=?',fork.threadId,fork.runId)
    requireThat(cut&&parent,'Le point de séparation du fil d’origine manque.')
    const items=Array.isArray(saved)?
      this.read(`SELECT r.* FROM json_each(?) j CROSS JOIN @pruns r ON r.run_id=j.value
        WHERE r.thread_id=? AND r.ordinal<=? ORDER BY j.key`,JSON.stringify(saved),fork.threadId,cut.ordinal):
      this.read(`SELECT * FROM @pruns WHERE thread_id=? AND ordinal<=?
        AND NOT coalesce(status='rolled_back' AND julianday(completed_at)<julianday(?),0) ORDER BY ordinal`,
        fork.threadId,cut.ordinal,row.created_at)
    if(Array.isArray(saved))requireThat(items.length===saved.length&&new Set(saved).size===saved.length&&
      (!saved.length||saved.at(-1)===fork.runId),'Une partie de l’historique d’origine est absente. La suite du fil peut être reprise séparément.')
    return [...this.ancestry(parent,visited),...this.legacy(parent),...items]
  }
  turns(row){
    const inherited=this.ancestry(row)
    const own=this.read('SELECT * FROM @pruns WHERE thread_id=? ORDER BY ordinal',row.thread_id)
    return [...new Map([...inherited,...this.legacy(row),...own].map(r=>[r.run_id,r])).values()]
  }
  stamp(run,deep=false){
    // Détecter aussi les événements tardifs sur un tour déjà clos, sans
    // charger ses entrées ou les sorties longues pour la seconde lecture.
    if(run.legacy)return JSON.stringify(run.legacy.map(m=>[m.message_id,m.updated_at]))
    const cells=this.read('SELECT count(*) n'+(deep?',max(updated_at) last':'')+' FROM @pturn_items WHERE run_id=?',run.run_id)[0]
    const messages=this.hasMessages?this.read('SELECT count(*) n'+(deep&&this.hasMessageDates?',max(updated_at) last':'')+
      ' FROM @pmessages WHERE run_id=?',run.run_id)[0]:{n:0}
    return [run.status,run.completed_at,cells.n,messages.n,...(deep?[cells.last,messages.last]:[])].join('|')
  }
  stamps(runs){return runs.map(r=>this.stamp(r))}
  // Deux projections complémentaires. Les notifications peuvent ne figurer
  // que dans messages. Les éléments d'activité fournissent la phase et l'ordre.
  items(r,progress){
    if(r.legacy){
      const rows=this.read(`SELECT m.message_id,m.role,m.payload_json,m.created_at FROM json_each(?) j
        CROSS JOIN @pmessages m ON m.message_id=j.value WHERE m.thread_id=? AND m.run_id IS NULL ORDER BY j.key`,
        JSON.stringify(r.legacy.map(m=>m.message_id)),r.thread_id)
      requireThat(rows.length===r.legacy.length,'La conversation a changé pendant sa lecture.')
      return {kept:0,items:rows.map(m=>({...JSON.parse(m.payload_json),id:m.message_id,messageId:m.message_id,
        type:m.role+'_message',startedAt:m.created_at,status:'completed',phase:m.role==='assistant'?'final_answer':undefined}))}
    }
    const args=[r.run_id,r.thread_id]
    // Pendant une réponse, ne relire que les sorties modifiées. La version
    // doit être celle réellement enregistrée dans ce fil. Si l’écriture a
    // échoué, après une reprise ou à la fin du tour, tout est relu.
    const previous=this.live.get(r.run_id)
    this.live.delete(r.run_id)
    const known=new Map()
    const fields='turn_item_id,ordinal,i.type,status'+(progress?',updated_at':'')
    const where="run_id=? AND thread_id=? AND i.type NOT IN ('reasoning','thought','thinking')"
    const selected=[]
    if(progress?.saved&&previous?.thread===progress.thread&&previous.stamp===progress.saved){
      for(const row of this.read('SELECT '+fields+' FROM @pturn_items i WHERE '+where,...args)){
        const key=row.turn_item_id,version=previous.known.get(key)
        if(version&&version===versionOf(row))known.set(key,version)
        else selected.push(key)
      }
    }
    const kept=known.size
    const rows=this.read('SELECT '+fields+`,
      CASE WHEN i.type='secret_request' THEN '{}' ELSE payload_json END AS payload_json FROM `+
      (kept?'json_each(?) j CROSS JOIN @pturn_items i ON turn_item_id=j.value':'@pturn_items i')+
      ' WHERE '+where+' ORDER BY ordinal',...(kept?[JSON.stringify(selected)]:[]),...args)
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
      if(progress&&row.type!=='user_message'&&row.type!=='assistant_message'&&!p.messageId&&
        !list(p.attachments).length&&row.updated_at&&['completed','failed','cancelled'].includes(row.status))
        known.set(row.turn_item_id,versionOf(row))
      items.push({...msg,...p,id:row.turn_item_id,type:row.type,ordinal:row.ordinal,status:row.status,
        attachments:list(p.attachments).length?p.attachments:msg?.attachments})
    }
    for(const [key,p] of messages){
      items.push({...p,id:'message:'+key,messageId:key,type:p.role+'_message',ordinal:items.length+kept,
        startedAt:p.createdAt,status:p.streaming?'running':'completed'})
    }
    if(progress&&known.size&&known.size<=10000){
      if(this.live.size>=12)this.live.delete(this.live.keys().next().value)
      this.live.set(r.run_id,{thread:progress.thread,stamp:progress.stamp,known})
    }
    return {kept,items:items.sort((a,b)=>a.ordinal-b.ordinal)}
  }
}

export class Archive {
  constructor({store,workspace,binary,source=join(homedir(),'.t3/userdata/statev2.sqlite'),identify}){
    this.s=store
    this.workspace=workspace
    this.source=source
    this.identify=identify||((keys)=>run(binary,['--history-identities'],{structured:true,input:JSON.stringify(keys)}))
  }
  confirmsProject({thread_id,group_id}){
    let reader
    try{
      reader=new Reader(this.source)
      const rows=reader.index(),thread=rows.find(row=>row.thread_id===thread_id)
      return Boolean(thread&&importedProject(thread,groupProjectRoots(rows))?.id===group_id)
    }catch{
      return false
    }finally{
      reader?.close()
    }
  }
  async catalog(reader,project,{archived=false,children=false,query='',addresses,ids:only,known,groupRoots}={}){
    const p=project&&this.s.must('projects',project)
    const rows=await reader.rows({archived,children,ids:only})
    const roots=groupRoots??groupProjectRoots(await reader.index())
    const existing=new Map(p?this.s.all("SELECT address,id FROM agents WHERE project=? AND kind='contact'",p.id).map(a=>[a.address,a.id]):[])
    const taken=new Map(p?this.s.all('SELECT o.remote,o.thread,o.fetched FROM origins o JOIN threads t ON t.id=o.thread WHERE t.project=? AND o.source=?',p.id,origin).map(r=>[r.remote,r]):[])
    const wanted=addresses&&new Set(addresses)
    const search=fold(query.trim().slice(0,160))
    const visible=[]
    for(let i=0;i<rows.length;i+=512){
      const slice=rows.slice(i,i+512)
      const needed=slice.filter(r=>!known?.has(r.thread_id)).map(r=>r.thread_id)
      const fresh=needed.length?await this.identify(needed):[]
      requireThat(fresh.length===needed.length,'Les identités de la source ne peuvent pas être vérifiées.')
      let n=0
      const ids=slice.map(r=>known?.get(r.thread_id)?.row.address??fresh[n++])
      requireThat(ids.length===slice.length&&ids.every(uuid),'Les identités de la source ne peuvent pas être vérifiées.')
      for(const [j,row] of slice.entries()){
        const address=ids[j]
        if(wanted&&!wanted.has(address))continue
        const hasTitle=Boolean(String(row.title||'').replace(/\p{Cc}/gu,' ').trim())
        const title=name(row.title)
        const group=typeof row.groupName==='string'?row.groupName:''
        const root=row.workspace_root
        if(search&&!fold([title,group,root,address].join(' ')).includes(search))continue
        const link=taken.get(row.thread_id)
        visible.push({...row,address,title,hasTitle,group,root,groupProject:importedProject(row,roots),projectTitle:name(row.projectTitle,basename(root)||'Projet'),archived:!!row.archived_at,existing:existing.get(address),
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
  syncImportedProjects(rows){
    if(!rows.length)return false
    const s=this.s
    return s.transaction(()=>{
      let changed=false
      for(const row of rows){
        // Ne reprendre que les fiches liées à ce fil exact, dont ce poste est responsable.
        const agents=s.all(`SELECT DISTINCT a.id FROM origins o
          JOIN threads t ON t.id=o.thread
          JOIN agents a ON a.id=t.agent AND a.address=o.address
          WHERE o.source=? AND o.remote=? AND o.address=? AND a.kind='contact'
          AND t.agent=t.target AND t.archived=0 AND NOT EXISTS (
            SELECT 1 FROM threads other JOIN origins x ON x.thread=other.id
            WHERE other.agent=a.id AND x.source=o.source AND x.address=o.address AND x.remote<>o.remote
          )`,origin,row.thread_id,row.address)
        for(const agent of agents){
          if(custody(s,agent.id).state==='active'&&s.syncAgentProjectFromT3(agent.id,row.groupProject))changed=true
        }
      }
      return changed
    })
  }
  async syncTarget(row){
    const s=this.s
    // Un rattachement explicite prime, y compris quand l’utilisateur a regroupé
    // dans son projet des agents qui travaillaient dans un autre dossier.
    const links=s.all(`SELECT o.thread,o.address,t.project FROM origins o JOIN threads t ON t.id=o.thread
      WHERE o.source=? AND o.remote=?`,origin,row.thread_id)
    requireThat(links.length<=1,'Plusieurs copies existent. Vérifiez le rattachement dans le bureau.')
    if(links.length){
      const link=links[0]
      requireThat(link.address===row.address,'La source a changé d’identité. Vérifiez le rattachement.')
      return {p:s.must('projects',link.project),f:this.bind(link.project,{...row,imported:link.thread})}
    }
    requireThat(isAbsolute(row.root)&&normalize(row.root)===row.root,'Le dossier de la source est invalide.')
    const p=await this.workspace.project(row.root,{importName:row.projectTitle})
    const existing=s.one('SELECT id FROM agents WHERE project=? AND address=?',p.id,row.address)?.id
    return {p,f:this.bind(p.id,{...row,existing,automatic:true})}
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
        s.syncAgentLabelFromT3(a.id,row.group,!!row.pin,{threadId:f.id,title:row.hasTitle?row.title:null,groupProject:row.groupProject})
        return f
      }
      if(!row.automatic)s.run('DELETE FROM removed_sources WHERE source=? AND remote=?',origin,row.thread_id)
      const groupId=row.existing?null:this.classify(project,row)
      const a=s.agent(project,{kind:'contact',address:row.address,name:row.title,groupId,pilot:row.title.startsWith('★'),favorite:!!row.pin})
      s.syncAgentLabelFromT3(a.id,row.group,!!row.pin,{groupProject:row.groupProject})
      // Une unique conversation existante peut accueillir son passé. Ne jamais
      // arbitrer entre deux conversations distinctes du même interlocuteur.
      const candidates=s.all(`SELECT t.* FROM threads t WHERE t.agent=? AND t.target=? AND NOT EXISTS
        (SELECT 1 FROM origins o WHERE o.thread=t.id) LIMIT 2`,a.id,a.id)
      let f
      if(candidates.length===1&&(!row.automatic||!s.one('SELECT id FROM messages WHERE thread=? LIMIT 1',candidates[0].id))){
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
  catalogue({id,before=Number.MAX_SAFE_INTEGER}){
    this.s.getThread(id)
    requireThat(Number.isSafeInteger(before),'Repère incorrect.')
    return this.s.all(`SELECT m.id AS message,m.time,substr(m.body,1,100) AS excerpt
      FROM messages m WHERE m.thread=? AND m.role='assistant' AND m.id<?
      AND (instr(m.body,'|---') OR instr(m.body,'| ---') OR m.files<>'[]' OR EXISTS(
        SELECT 1 FROM steps x WHERE x.thread=m.thread AND x.turn=json_extract(m.meta,'$.turn')
        AND x.kind='dynamic_tool' AND x.status='completed' AND x.label='t3-code.html_render'))
      ORDER BY m.id DESC LIMIT 50`,id,before)
  }
  async publication({id,message,event}){
    const row=this.s.one(`SELECT x.ref,x.turn,x.detail,o.bytes,r.remote FROM messages m
      JOIN steps x ON x.thread=m.thread AND x.turn=json_extract(m.meta,'$.turn')
      JOIN outputs o ON o.hash=x.detail LEFT JOIN origins r ON r.thread=m.thread AND r.source='t3'
      WHERE m.thread=? AND m.id=? AND m.role='assistant' AND json_extract(m.meta,'$.origin')='t3'
      AND json_extract(m.meta,'$.steps')>0 AND NOT coalesce(json_extract(m.meta,'$.partial'),0)
      AND x.id=? AND x.status='completed' AND x.kind='dynamic_tool' AND x.label='t3-code.html_render'
      AND length(o.bytes)<=2097152`,id,message,event)
    requireThat(row,'Cette publication ne fait pas partie de cette réponse.')
    const detail=unpack(row.bytes,4*1024*1024,row.detail)
    const result=JSON.parse(detail.output).htmlRender
    requireThat(detail.toolName==='t3-code.html_render'&&result?.attachmentId,'Publication incomplète.')
    const {attachmentId:key}=result
    let html=''
    // Vérifier la pièce dans la source locale. Aucun chemin de l'appel n'est ouvert.
    if(row.remote&&typeof key==='string'&&key.startsWith(row.remote+'-')&&/^[\w:-]{1,240}-html$/.test(key)){
      let reader
      try{
        reader=new Reader(this.source)
        const source=reader.read(`SELECT payload_json FROM @pturn_items WHERE thread_id=? AND run_id=?
          AND turn_item_id=? AND type='dynamic_tool' AND status='completed' AND length(payload_json)<=4194304`,
          row.remote,row.turn.slice(3),row.ref)[0]
        const item=JSON.parse(source.payload_json)
        const out=typeof item.output==='string'?JSON.parse(item.output):item.output
        const dir=join(dirname(this.source),'attachments')
        if(item.toolName===detail.toolName&&out?.htmlRender?.attachmentId===key&&(await lstat(dir)).isDirectory())
          html=(await bounded(join(dir,key+'.html'),2*1024*1024)).toString()
      }catch{ /* Une archive transférée peut ne contenir que la version intégrée. */ }
      finally{reader?.close()}
    }
    if(!html)html=JSON.parse(detail.input||'{}').html
    requireThat(typeof html==='string'&&html.trim()&&Buffer.byteLength(html)<=2*1024*1024,'Visuel indisponible sur ce poste.')
    return {html,title:name(result.title,'Résultat'),height:result.height,heights:list(result.heights).slice(0,30)}
  }
  async piece(project,a){
    const label=name(basename(String(a?.name||'')),'Pièce jointe')
    const missing={name:label,missing:true,size:Number(a?.sizeBytes)||0}
    if(!a||typeof a.id!=='string'||!/^[\w.-]{1,250}$/.test(a.id))return missing
    const key=origin+':'+a.id
    const found=this.s.one('SELECT f.id,f.name,f.mime,f.size,f.digest FROM files f JOIN file_sources x ON x.file=f.id AND f.project=x.project WHERE x.project=? AND x.source=?',project.id,key)
    if(found){
      const {digest:hash,...file}=found
      if(Number.isInteger(a.sizeBytes)&&a.sizeBytes!==file.size||a.sha256!=null&&a.sha256!==hash)return missing
      if(file.mime.startsWith('image/')&&!await this.workspace.verifiedBytes(file.id).catch(()=>null))return missing
      return file
    }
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
    const data=await bounded(join(dir,file),pieceLimit(label,a.mimeType)).catch(()=>null)
    if(!data||(Number.isInteger(a.sizeBytes)&&a.sizeBytes!==data.length)||a.sha256!=null&&a.sha256!==digest(data))return missing
    return this.workspace.saveBytes(project,label,data,key)
  }
  // Garder l'image telle que l'agent l'a vue : un fichier d'essai est souvent
  // réécrit ou supprimé ensuite. Deux images identiques partagent leur copie.
  async viewed(project,path){
    if(typeof path!=='string'||!isAbsolute(path)||!viewable.test(path))return null
    const real=await realpath(path).catch(()=>null)
    if(!real||!viewable.test(real))return null
    const info=await lstat(real).catch(()=>null)
    if(!info?.isFile()||info.size>viewLimit)return null
    const data=await bounded(real,viewLimit).catch(()=>null)
    // Un nom en .png ne suffit pas : seul un vrai contenu d'image est copié.
    if(!data||!isImage(data))return null
    const hash=digest(data)
    const saved=await this.workspace.saveBytes(project,name(basename(path),'Image'),data,'image:'+hash).catch(()=>null)
    return saved&&{...saved,digest:hash}
  }
  // Plusieurs branches peuvent reprendre des milliers de tours communs.
  // Vérifier leur version avant de prendre le verrou, puis regrouper les
  // copies locales. Le premier écart rend la main au parcours ordinaire.
  async copyKnown(reader,project,f,runs,source){
    const batch=[]
    for(let i=runs.length-1;i>=0&&batch.length<12;i--){
      const r=runs[i]
      if(!closed(r)||r.legacy)break
      const ref=reader.verified.get(reuseKey(project,r))
      if(!ref||ref.thread===f.id)break
      batch.push({r,ref})
    }
    if(batch.length<2)return 0
    // Au redémarrage, la première partie a souvent déjà été copiée.
    // Éviter de demander les mêmes versions en groupe puis à l’unité.
    if(this.s.one('SELECT 1 FROM turns WHERE thread=? AND turn=?',f.id,origin+':'+batch[0].r.run_id))return 0
    const stamps=await reader.stamps(batch.map(b=>b.r))
    return this.s.transaction(()=>{
      writable(this.s,f.agent)
      const end=performance.now()+8
      let n=0
      for(const {r,ref} of batch){
        if(stamps[n]!==ref.stamp)break
        const turn=origin+':'+r.run_id
        if(this.s.one('SELECT 1 FROM turns WHERE thread=? AND turn=?',f.id,turn))break
        if(!this.s.history.copyImported(ref.thread,f,turn,ref.stamp,r.thread_id!==source.thread_id))break
        n++
        if(performance.now()>=end)break
      }
      return n
    })
  }
  async copyTurn(reader,project,f,r,source,{deep=false}={}){
    const s=this.s,turn=origin+':'+r.run_id
    const saved=s.one('SELECT stamp FROM turns WHERE thread=? AND turn=?',f.id,turn)
    const signature=await reader.stamp(r,deep)
    // Un tour en cours ou une pièce absente reste à compléter à la prochaine lecture.
    const same=saved?.stamp===signature||!deep&&saved?.stamp.startsWith(signature+'|')
    const finished=closed(r)
    const inherited=r.thread_id!==source.thread_id
    // Dans un même projet, de nombreux fils partagent la même partie de leur
    // passé. Le cache ne contient que des références de tours clos déjà lus.
    const key=finished&&!deep?reuseKey(project,r):null
    function remember(){
      if(!key)return
      if(reader.verified.size>=32000)reader.verified.delete(reader.verified.keys().next().value)
      reader.verified.set(key,{thread:f.id,stamp:signature})
    }
    if(same&&(deep||finished)){
      if(saved.stamp===signature)remember()
      return null
    }
    const ref=key&&!saved&&reader.verified.get(key)
    if(ref&&ref.thread!==f.id&&ref.stamp===signature){
      writable(s,f.agent)
      const reused=s.history.copyImported(ref.thread,f,turn,signature,inherited)
      if(reused)return reused
    }
    const progress=deep&&!inherited&&['running','waiting'].includes(r.status)?
      {thread:f.id,saved:saved?.stamp,stamp:signature}:null
    const {items,kept}=await reader.items(r,progress)
    const response=items.filter(p=>p.type==='assistant_message')
    const explicit=response.some(p=>p.phase==='final_answer')
    const last=response.at(-1)
    const steps=[],messages=[],notes=[],answers=[],views=[]
    // Un ancien tour décrit des fichiers qui ont pu changer depuis.
    const recent=!inherited&&Date.now()-(date(r.completed_at)||Date.now())<10*60*1000
    let missing=0,files=0
    const run=safely(r.payload_json,{})
    const meta={origin,turn,started:date(run.startedAt)||date(r.requested_at),ended:date(r.completed_at),
      provider:r.provider,status:statusOf(r.status),inherited}
    for(const p of items){
      const assistant=p.type==='assistant_message'
      const final=assistant&&(p.phase==='final_answer'||!p.phase&&!explicit&&last===p&&r.status!=='running')
      if(p.type!=='user_message'&&!final&&!list(p.attachments).length){
        const entry=step(p,r)
        steps.push(entry)
        if(p.viewedImagePath&&p.status==='completed'&&views.length<60){
          const known=s.one(`SELECT f.id,f.size,f.digest FROM step_images i JOIN files f ON f.id=i.file
            WHERE i.thread=? AND i.turn=? AND i.ref=? AND f.project=?`,f.id,turn,p.id,project.id)
          const image=known||recent&&await this.viewed(project,p.viewedImagePath)
          if(image&&!known)views.push([p.id,image.id])
          if(image&&p.type==='dynamic_tool'&&entry.detail.output&&p.toolName!=='t3-code.html_render'){
            const compact=referenceOutput(entry.detail.output,image)
            if(compact!==entry.detail.output&&(!known||await this.workspace.verifiedBytes(known.id).catch(()=>null)))
              entry.detail.output=compact
          }
        }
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
      const role=r.legacy&&p.type==='user_message'&&p.createdBy==='user'&&!p.notification?'user':author(p)
      const sourceId=origin+':'+(p.messageId||p.id)
      messages.push({role,body:String(p.text??''),time:date(p.startedAt)||date(p.createdAt)||meta.started,
        files:pieces,meta:{...meta,sourceId,position:p.ordinal,target:f.agent,source:p.creationSource,phase:p.phase,
          partial:!!p.streaming||['interrupted','failed','cancelled','rolled_back'].includes(p.status)}})
    }
    let anchor=messages.findLast(m=>m.role==='assistant')||messages.at(-1)
    const stepCount=steps.length+kept
    if(!anchor&&stepCount){
      anchor={role:'event',body:'',time:meta.started,files:[],meta:{...meta,sourceId:turn+':work',target:f.agent}}
      messages.push(anchor)
    }
    if(anchor)anchor.meta.steps=stepCount
    const added=s.transaction(()=>{
      // Une cession a pu commencer pendant la lecture des pièces.
      writable(s,f.agent)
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
      if(messages.length)s.run('UPDATE threads SET updated=max(updated,?) WHERE id=?',messages.reduce((ts,m)=>Math.max(ts,m.time),0),f.id)
      for(const entry of steps)s.history.saveStep(f.id,turn,entry,!!saved)
      for(const [ref,file] of views)s.history.saveImage(f.id,turn,ref,file)
      s.run('INSERT OR REPLACE INTO turns(thread,turn,stamp,meta) VALUES(?,?,?,?)',f.id,turn,missing?'':signature,JSON.stringify({...meta,missing,files}))
      return count
    })
    if(!missing)remember()
    return {added,missing,files,steps:stepCount}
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
