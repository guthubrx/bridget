import {directLimit} from './direct-piece.mjs'
import { resolveStoredThread } from './silenio.mjs'
// Une passation ne lance pas de travail. Toute reprise utilise le même identifiant.
// Le destinataire ne peut jamais décider seul que la source s'est retirée.
import { createHash } from 'node:crypto'
import { closeSync,createReadStream,existsSync,fsyncSync,mkdirSync,openSync,readFileSync,readdirSync,renameSync,writeFileSync } from 'node:fs'
import { open,rm,stat } from 'node:fs/promises'
import { join } from 'node:path'
import { custody,writable } from './custody.mjs'
import { requireThat,uuid } from './store.mjs'
import { enabled,taskProgress } from './bridge.mjs'
import { buildParcel,stageParcel,importParcel,verifyParcel,inspectFiles,parcelLimit,saveRetired } from './parcel.mjs'

import {storedLimit,imageLimit} from '../renderer/piece-limits.mjs'

const page=2*1024*1024
const bad='La preuve de transfert ne correspond pas au poste et à la version attendus.'
const refused='Ce profil est déjà présent ou a déjà été transféré. Actualisez le poste.'
const waiting='Une commande, une question ou un travail est encore en cours ou sans reçu définitif. Vérifiez le fil avant de transférer.'
const isHash=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value)
const json=JSON.stringify
const info=move=>({id:move.id,agent:move.agent,peer:move.peer,status:move.status,generation:move.meta.generation,
  destination:move.meta.destination,destinationRoot:move.meta.destinationRoot,mode:move.meta.mode,threads:move.meta.threads,files:move.meta.files,bytes:move.meta.size,
  updated:move.updated,verified:!!move.meta.hash,pendingCleanup:!!move.meta.pendingCleanup})
const proof=m=>({id:m.id,agent:m.agent,source:m.source,target:m.target,destination:m.destination,destinationRoot:m.destinationRoot,
  generation:m.generation,mode:m.mode,hash:m.hash,size:m.size})
const same=(a,b)=>json(proof(a))===json(proof(b))
async function seal(dir){
  const hash=createHash('sha256')
  const files=readdirSync(dir).filter(name=>name==='verified.db'||name==='avant-retour'||uuid(name)).sort()
  requireThat(files.includes('verified.db'),bad)
  for(const name of files){
    const part=createHash('sha256')
    for await(const bytes of createReadStream(join(dir,name)))part.update(bytes)
    hash.update(name).update(part.digest())
  }
  return hash.digest('hex')
}
export const transferCommands=['transferInfo','prepareTransfer','commitTransfer','resumeTransfer','abortTransfer']
export class Transfer {
  constructor({service,dir,config,mesh,changed}){
    this.s=service.store
    this.service=service
    this.dir=join(dir,'transferts')
    this.fences=config.retirements||join(dir,'retraits')
    this.here=config.id
    this.mesh=mesh
    this.changed=changed
    this.pending=new Set()
    mkdirSync(this.dir,{mode:0o700,recursive:true})
    if(!config.retirements)mkdirSync(this.fences,{mode:0o700,recursive:true})
    this.recover()
  }
  path(id,suffix=''){
    requireThat(uuid(id),bad)
    return join(this.dir,id+suffix)
  }
  find(id){
    requireThat(uuid(id),bad)
    return this.s.one('SELECT * FROM movements WHERE id=?',id)
  }
  save(meta,direction,status){
    const peer=direction==='out'?meta.target:meta.source
    this.s.run(`INSERT INTO movements(id,agent,peer,direction,status,meta,updated) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status,meta=excluded.meta,updated=excluded.updated`,
      meta.id,meta.agent,peer,direction,status,json(meta),Date.now())
    this.changed()
    return info(this.find(meta.id))
  }
  hold(m,state){
    this.s.run(`INSERT INTO custody(agent,generation,state,peer,move) VALUES(?,?,?,?,?) ON CONFLICT(agent) DO UPDATE SET
      generation=excluded.generation,state=excluded.state,peer=excluded.peer,move=excluded.move`,
      m.agent,m.generation,state,m.target,m.id)
    if(state==='active')this.refreshAddressRequest(m.agent,m.generation)
  }
  refreshAddressRequest(agent,generation){
    // La création du profil précède sa prise en charge. Actualiser uniquement
    // la demande locale en attente, jamais un reçu d'adresse ni une autorisation.
    this.s.run(`UPDATE profile_address_changes SET generation=?,stamp=hex(randomblob(16)),retry=0,attempt=NULL
      WHERE profile=? AND generation<?`,generation,agent,generation)
  }
  recover(){
    // Cette preuve, séparée des sauvegardes SQLite, interdit qu'une
    // restauration sur ce poste réactive un agent déjà transmis.
    for(const id of readdirSync(this.fences)){
      if(!uuid(id))continue
      const p=JSON.parse(readFileSync(join(this.fences,id),'utf8'))
      requireThat(p.id===id&&p.source===this.here&&uuid(p.agent),bad)
      if(!this.s.one('SELECT 1 FROM agents WHERE id=?',p.agent))continue
      const owner=custody(this.s,p.agent)
      if(owner.generation>p.generation||owner.state==='retired'&&owner.move===id)continue
      const move=this.find(id)
      requireThat(move?.direction==='out'&&same(p,move.meta),
        'La sauvegarde précède une passation. Rétablissez le dernier journal avant d’ouvrir ce bureau.')
      this.retire(move.meta)
    }
  }
  retire(m){
    this.s.transaction(()=>{
      const owner=custody(this.s,m.agent)
      requireThat(owner.move===m.id&&owner.state==='frozen'&&owner.generation===m.generation,bad)
      this.hold(m,'retired')
      this.save(m,'out','retired')
    })
  }
  async clean(id){
    await Promise.all(['.out','.out.tmp','.in','.stage'].map(suffix=>rm(this.path(id,suffix),{force:true,recursive:suffix==='.stage'})))
  }
  async lock(id,operation){
    requireThat(uuid(id)&&!this.pending.has(id),'Une vérification de cette passation est déjà en cours.')
    this.pending.add(id)
    try{return await operation()}
    finally{this.pending.delete(id)}
  }
  movable(a){
    const s=this.s
    // Le format de passation ne transporte pas la politique de confidentialité.
    for(const {id} of s.all('SELECT id FROM threads WHERE agent=?',a.id)){
      requireThat(!resolveStoredThread(s,id).effective.enabled,
        'Silenio bloque la passation. Le poste d’arrivée ne peut pas garantir la même protection. Gardez cet agent sur ce poste.')
    }
    requireThat(!s.one(`SELECT 1 FROM threads WHERE (agent=? OR target=?) AND target<>agent LIMIT 1`,a.id,a.id),
      'Un fil utilise un autre destinataire. Revenez au destinataire d’origine avant la passation.')
    requireThat(!s.one(`SELECT 1 FROM jobs j JOIN threads t ON t.id=j.thread WHERE t.agent=?
      AND phase NOT IN ('finished','cancelled','failed','refused') LIMIT 1`,a.id),waiting)
    requireThat(!s.one(`SELECT 1 FROM turns r JOIN threads t ON t.id=r.thread WHERE t.agent=?
      AND json_extract(r.meta,'$.status') IN ('running','pending','queued') LIMIT 1`,a.id),
      'Un échange importé était encore en cours. Actualisez son historique avant le départ.')
    requireThat(!s.one('SELECT 1 FROM waiting w JOIN threads t ON t.id=w.thread WHERE t.agent=? LIMIT 1',a.id),
      'Des messages attendent encore cet agent. Envoyez-les ou retirez-les avant la passation.')
    const {actions}=this.service
    for(const key of [...actions.running.keys(),...actions.journals.keys(),...actions.checks.keys(),...actions.decisions])
      requireThat(!s.one('SELECT 1 FROM jobs j JOIN threads t ON t.id=j.thread WHERE j.key=? AND t.agent=?',key,a.id),waiting)
    requireThat(!this.s.writes?.get(a.id),waiting)
    requireThat(!this.service.importing(),'La récupération en cours doit finir avant le départ.')
  }
  async external(a){
    const p=this.s.must('projects',a.project)
    const b=this.service.bridge
    if(a.kind==='auto'){
      // Un résultat ne clôt pas forcément la session. Vérifier la dernière
      // mission du profil sur chaque fil, y compris les fils classés. Les
      // reçus importés ne désignent pas une exécution de ce poste.
      const missions=this.s.all(`SELECT j.task,j.child,j.phase,json_extract(j.details,'$.round') AS round
        FROM threads t JOIN jobs j ON j.rowid=(
          SELECT max(rowid) FROM jobs WHERE thread=t.id AND kind='mission' AND task IS NOT NULL
            AND json_extract(payload,'$.target')=t.agent AND json_extract(payload,'$.transferred') IS NOT 1)
        WHERE t.agent=?`,a.id)
      for(const m of missions){
        const stopped='L’arrêt de la dernière mission de ce fil reste à confirmer. Vérifiez son reçu avant de transférer cet agent.'
        requireThat(uuid(m.task)&&uuid(m.child)&&Number.isSafeInteger(m.round)&&m.round>0,stopped)
        const live=await b.call(p,'bridget_task_status',{task_id:m.task},undefined,true)
        requireThat(live?.task_id===m.task&&live.child_agent_id===m.child&&live.round===m.round&&
          live.factual_summary?.stop_confirmed===true&&!live.continuable&&!live.idle_deadline_at&&
          !live.quota_wait&&!live.pending_requests?.length&&taskProgress(live).phase===m.phase,stopped)
      }
      return
    }
    if(a.kind!=='contact')return
    const row=(await b.directory(p,true,0,a.address)).find(v=>v.address===a.address)
    requireThat(row?.state==='connected','L’agent extérieur est occupé ou sa disponibilité reste à vérifier.')
    const questions=await b.questions(p,a.address,{unresolved:true})
    requireThat(!questions.length,waiting)
    const tasks=await b.read(p,['task','list','--state','active','--limit','100','--json'])
    const list=tasks?.items
    requireThat(Array.isArray(list)&&tasks.total_active===list.length&&!tasks.next_cursor&&!tasks.has_more&&
      list.every(t=>uuid(t?.owner)&&uuid(t.child)),'La liste de missions est incomplète. Vérifiez les travaux en cours.')
    requireThat(!list.some(t=>t.owner===a.address||t.child===a.address),waiting)
  }
  async eligibility(a){
    this.movable(a)
    await this.external(a)
    const files=await inspectFiles(this.service,a)
    const threads=this.s.one('SELECT count(*) n FROM threads WHERE agent=?',a.id).n
    requireThat(threads>0,'Ouvrez au moins un fil avant de déplacer cet agent.')
    return {...files,threads}
  }
  async preview(q){
    const a=this.s.must('agents',q.agent),current=custody(this.s,a.id)
    const latest=this.s.one('SELECT * FROM movements WHERE agent=? ORDER BY updated DESC,rowid DESC LIMIT 1',a.id)
    const data={agent:a.id,generation:current.generation,custody:current.state,move:latest?info(latest):null}
    if(current.state!=='active'||!q.station)return data
    requireThat(this.mesh,'Associez un autre poste avant de déplacer un agent.')
    const local=await this.eligibility(a)
    const {projects}=await this.mesh.manage(q.station,{action:'destinations',agent:a.id,address:a.address})
    return {...data,...local,projects}
  }
  allowed(meta){
    const a=this.s.one('SELECT * FROM agents WHERE id=?',meta.agent)
    if(a){
      const lease=custody(this.s,meta.agent)
      requireThat(lease.state==='retired'&&lease.generation<meta.generation&&a.project===meta.destination,refused)
    }
    if(meta.address)requireThat(!this.s.one('SELECT 1 FROM agents WHERE project=? AND address=? AND id<>?',
      meta.destination,meta.address,meta.agent),refused)
    const other=this.s.one("SELECT 1 FROM movements WHERE agent=? AND id<>? AND status IN ('frozen','ready','retired','receiving','staged')",meta.agent,meta.id)
    requireThat(!other,refused)
  }
  localModels(agent){
    if(agent.kind!=='local')return []
    const choices=this.s.all("SELECT DISTINCT json_extract(options,'$.localModel') model FROM threads WHERE agent=? AND archived=0",agent.id)
    return [...new Set([agent.options?.localModel,...choices.map(r=>r.model)].filter(Boolean))].sort()
  }
  async destination(meta){
    this.allowed(meta)
    const p=this.s.must('projects',meta.destination)
    requireThat(meta.destinationRoot===undefined||meta.destinationRoot===p.root,'Le dossier d’arrivée a changé. Vérifiez le chemin avant de confirmer.')
    await this.service.workspace.inside(p)
    const actual=await this.service.workspace.project(p.root)
    requireThat(actual.id===p.id&&actual.common===p.common,'Le dossier d’arrivée a changé.')
    if(meta.mode==='auto'||meta.mode==='same'&&meta.kind==='auto'){
      requireThat(enabled(this.s,p,'bridget'),'Activez Bridget sur le poste d’arrivée.')
      await this.service.bridge.authorize(p,{access:'read'})
    }else if(meta.kind==='contact'&&meta.mode==='same'){
      requireThat(enabled(this.s,p,'bridget'),'Activez Bridget sur le poste d’arrivée.')
      requireThat((await this.service.bridge.directory(p,true)).some(x=>x.address===meta.address),
        'Le destinataire extérieur n’est pas joignable depuis ce projet.')
    }else if(meta.mode==='local'||meta.kind==='local'){
      const models=new Set(await this.service.commands.models())
      requireThat(models.size&&Array.isArray(meta.models)&&meta.models.every(name=>models.has(name)),
        'Le modèle local nécessaire manque sur le poste d’arrivée. Vérifiez Ollama et les modèles choisis dans les conversations.')
    }
    return p
  }
  async prepare(q){
    const a=this.s.must('agents',q.agent)
    const existing=this.find(q.id)
    if(existing){
      requireThat(existing.direction==='out'&&existing.agent===q.agent&&existing.peer===q.station&&existing.meta.destination===q.destination&&
        (q.destinationRoot===undefined||existing.meta.destinationRoot===q.destinationRoot)&&
        existing.meta.generation===q.generation&&existing.meta.mode===(q.mode||'same')&&existing.status!=='aborted',bad)
      if(existing.status!=='frozen')return info(existing)
      return this.stage(existing.meta)
    }
    writable(this.s,a.id,q.generation)
    const mode=q.mode||'same'
    requireThat(mode==='same'||a.kind==='contact'&&['auto','local'].includes(mode),'Choisissez explicitement le destinataire de la suite.')
    requireThat(uuid(q.destination)&&this.mesh?.list().some(p=>p.id===q.station)&&Number.isSafeInteger(q.generation),bad)
    const counts=await this.eligibility(a)
    const meta={id:q.id,agent:a.id,kind:a.kind,address:a.address,models:this.localModels(a),
      source:this.here,target:q.station,destination:q.destination,generation:q.generation,mode,threads:counts.threads,files:counts.files}
    const checked=await this.mesh.manage(meta.target,{action:'check',meta})
    requireThat(checked?.status==='allowed'&&typeof checked.root==='string'&&checked.root&&
      (q.destinationRoot===undefined||checked.root===q.destinationRoot),'Le dossier d’arrivée ne correspond pas au choix affiché. Actualisez la liste.')
    requireThat(!counts.stepImages||checked.stepImagesV1===true,
      'Mettez à jour le poste de destination pour conserver les images des étapes.')
    if(counts.largest>storedLimit)requireThat(Number.isSafeInteger(checked.directParcelV1)&&checked.directParcelV1>=counts.largest,
      'Mettez à jour le poste de destination avant de transférer ce profil avec une pièce de plus de 50 Mio.')
    else requireThat(counts.largest<=imageLimit||Number.isSafeInteger(checked.fileBytes)&&checked.fileBytes>=counts.largest,
      'Mettez à jour le poste de destination avant de transférer ce profil. Un fichier dépasse 32 Mio.')
    meta.destinationRoot=checked.root
    this.s.transaction(()=>{
      writable(this.s,a.id,meta.generation)
      this.movable(a)
      requireThat(json(this.localModels(this.s.must('agents',a.id)))===json(meta.models),bad)
      requireThat(this.s.one('SELECT count(*) n FROM threads WHERE agent=?',a.id).n===counts.threads,bad)
      requireThat(checked.stepImagesV1===true||!this.s.one('SELECT 1 FROM step_images i JOIN threads t ON t.id=i.thread WHERE t.agent=? LIMIT 1',a.id),bad)
      meta.inboxCursor=this.s.one('SELECT coalesce(max(rowid),0) n FROM incoming').n
      this.save(meta,'out','frozen')
      this.hold(meta,'frozen')
    })
    return this.stage(meta)
  }
  async stage(meta){
    const target=meta.target
    const path=this.path(meta.id,'.out')
    if(!meta.hash){
      meta={...meta,...await buildParcel(this.service,meta,path)}
      this.save(meta,'out','frozen')
    }
    const {inboxCursor:_cursor,...transfer}=meta
    const progress=await this.mesh.manage(target,{action:'begin',meta:transfer})
    const token=proof(meta)
    if(progress.status!=='staged'){
      let offset=progress.offset
      requireThat(Number.isSafeInteger(offset)&&offset>=0&&offset<=meta.size,bad)
      if(offset<meta.size){
        const stream=createReadStream(path,{start:offset,highWaterMark:page})
        for await(const data of stream){
          const received=await this.mesh.manage(target,{action:'chunk',meta:token,offset,data:data.toString('base64')})
          offset+=data.length
          requireThat(received.offset===offset,bad)
        }
      }
      requireThat(offset===meta.size,bad)
    }
    const ready=await this.mesh.manage(target,{action:'verify',meta:token})
    requireThat(ready.status==='staged'&&same(ready.meta,meta),bad)
    return this.save(meta,'out','ready')
  }
  async commit(move){
    const m=move.meta
    if(move.status==='done')return info(move)
    requireThat(['ready','retired'].includes(move.status),bad)
    if(move.status==='ready'){
      const ready=await this.mesh.manage(m.target,{action:'verify',meta:proof(m)})
      requireThat(ready.status==='staged'&&same(ready.meta,m),bad)
      const agent=this.s.must('agents',m.agent)
      await this.external(agent)
      this.movable(agent)
      const marker=join(this.fences,m.id)
      if(!existsSync(marker)){
        writeFileSync(marker+'.tmp',json(proof(m)),{mode:0o600,flush:true})
        renameSync(marker+'.tmp',marker)
        const fd=openSync(this.fences,'r')
        try{fsyncSync(fd)}finally{closeSync(fd)}
      }else requireThat(same(JSON.parse(readFileSync(marker,'utf8')),m),bad)
      this.retire(m)
    }
    const result=await this.mesh.manage(m.target,{action:'activate',meta:proof(m)})
    requireThat(result.status==='active'&&same(result.meta,m),bad)
    const done=this.save(m,'out','done')
    await this.clean(m.id)
    return done
  }
  async abort(move){
    if(move.status==='aborted')return info(move)
    const m=move.meta
    requireThat(['frozen','ready'].includes(move.status)&&!existsSync(join(this.fences,m.id)),
      'Le poste a déjà cédé cet agent. Reprenez la même activation sur le poste d’arrivée.')
    // Une destination en attente n'a pas d'autorité. L'abandon est durable
    // ici avant tout nettoyage distant, même si ce pair est éteint.
    this.s.transaction(()=>{
      this.save(m,'out','aborted')
      const agent=this.s.must('agents',m.agent)
      const released=this.s.run("UPDATE custody SET state='active',generation=generation+1 WHERE agent=? AND move=? AND state='frozen' AND generation=?",
        m.agent,m.id,m.generation)
      requireThat(released.changes===1,bad)
      this.refreshAddressRequest(m.agent,m.generation+1)
      this.s.resolveWaiting(agent.project,m.inboxCursor??0)
    })
    await this.clean(m.id)
    return this.cleanupAbort(m)
  }
  async cleanupAbort(m){
    if(!m.hash)return info(this.find(m.id))
    try{
      await this.mesh.manage(m.target,{action:'discard',meta:proof(m)})
      const {pendingCleanup:_pending,...clean}=m
      return this.save(clean,'out','aborted')
    }catch{
      return {...this.save({...m,pendingCleanup:true},'out','aborted'),pendingCleanup:true}
    }
  }
  async command(name,q){
    if(name==='transferInfo')return this.preview(q)
    return this.lock(q.id,async()=>{
      if(name==='prepareTransfer')return this.prepare(q)
      const move=this.find(q.id)
      requireThat(move?.direction==='out'&&move.agent===q.agent,bad)
      if(name==='abortTransfer')return this.abort(move)
      if(name==='commitTransfer')return this.commit(move)
      requireThat(name==='resumeTransfer',bad)
      if(move.status==='aborted'&&move.meta.pendingCleanup)return this.cleanupAbort(move.meta)
      if(move.status==='frozen')return this.stage(move.meta)
      if(move.status==='retired')return this.commit(move)
      return info(move)
    })
  }
  async receive(from,q){
    if(q.action==='destinations'){
      return {projects:this.s.all('SELECT id,name,root,settings FROM projects ORDER BY rowid')
        .map(p=>({id:p.id,name:p.name,root:p.root,readOnly:!!p.settings.readOnly}))}
    }
    const token=q.meta
    if(q.action==='retirement'){
      const move=this.find(token?.id)
      requireThat(move?.direction==='out'&&move.peer===from&&same(move.meta,token)&&['retired','done'].includes(move.status),
        'Aucune preuve de retrait du propriétaire.')
      const owner=custody(this.s,move.agent)
      requireThat(owner.move===token.id&&owner.state==='retired'&&owner.generation===token.generation&&
        same(JSON.parse(readFileSync(join(this.fences,token.id),'utf8')),token),bad)
      return proof(move.meta)
    }
    requireThat(token&&uuid(token.agent)&&uuid(token.destination)&&token.source===from&&token.target===this.here&&
      Number.isSafeInteger(token.generation)&&token.generation>=0&&token.generation<Number.MAX_SAFE_INTEGER,bad)
    return this.lock(token.id,async()=>{
      const check=q.action==='check'
      if(check||q.action==='begin'){
        requireThat(['local','contact','auto'].includes(token.kind)&&
          (token.kind==='contact'?uuid(token.address):!token.address)&&
          (token.mode==='same'||token.kind==='contact'&&['auto','local'].includes(token.mode)),bad)
        const project=await this.destination(token)
        if(check)return {status:'allowed',root:project.root,fileBytes:storedLimit,directParcelV1:directLimit,stepImagesV1:true}
      }
      requireThat(isHash(token.hash)&&Number.isSafeInteger(token.size)&&token.size>0&&token.size<=parcelLimit,bad)
      const file=this.path(token.id,'.in'),stage=this.path(token.id,'.stage')
      let move=this.find(token.id)
      if(!move&&q.action==='discard'){
        this.save(token,'in','discarded')
        return {status:'discarded'}
      }
      if(!move&&q.action==='begin'){
        this.save(token,'in','receiving')
        move=this.find(token.id)
      }
      requireThat(move?.direction==='in'&&move.peer===from&&same(move.meta,token),bad)
      const {meta:m,status}=move
      if(q.action==='discard'){
        requireThat(status!=='active',bad)
        this.save(m,'in','discarded')
        await this.clean(m.id)
        return {status:'discarded'}
      }
      if(q.action==='activate'&&status==='active')return {status,meta:proof(m)}
      requireThat(status==='receiving'||status==='staged',bad)
      if(q.action==='begin'){
        const data=await stat(file).catch(e=>{if(e.code!=='ENOENT')throw e})
        return {status,offset:data?.size||0}
      }
      if(q.action==='chunk'){
        const buf=Buffer.from(q.data,'base64')
        requireThat(status==='receiving'&&buf.length>0&&buf.length<=page&&q.offset+buf.length<=m.size,bad)
        const fd=await open(file,'a',0o600)
        try{
          requireThat((await fd.stat()).size===q.offset,bad)
          await fd.writeFile(buf)
          await fd.sync()
        }finally{await fd.close()}
        return {offset:q.offset+buf.length}
      }
      requireThat(['verify','activate'].includes(q.action),bad)
      await this.destination(m)
      if(status==='receiving'){
        requireThat(q.action==='verify',bad)
        await stageParcel(m,file,stage)
        await verifyParcel(this.service,m,stage)
        await saveRetired(this.service,m,stage)
        this.save({...m,seal:await seal(stage)},'in','staged')
        return {status:'staged',meta:proof(m)}
      }
      requireThat(m.seal===await seal(stage),'La copie préparée a changé. Aucune activation.')
      if(q.action==='activate'){
        const retired=await this.mesh.manage(from,{action:'retirement',meta:proof(m)})
        requireThat(same(retired,m),bad)
      }
      await verifyParcel(this.service,m,stage,q.action==='activate')
      if(q.action==='verify')return {status,meta:proof(m)}
      this.allowed(m)
      importParcel(this.s,m,stage,()=>{
        this.hold({...m,target:from,generation:m.generation+1},'active')
        this.save(m,'in','active')
      })
      await this.clean(m.id)
      return {status:'active',meta:proof(m)}
    })
  }
}
