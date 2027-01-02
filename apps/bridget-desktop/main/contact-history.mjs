import {windowOf,journalLocation,journalStep,sourceKey,projectTurns,inspectJournal,indexJournal} from './terminal-turns.mjs'
import {terminalSource,workSource} from './work-source.mjs'
import {legacyTerminal,localProjectAcp,terminalProgress} from './terminal-presence.mjs'
import {publicActivity} from './public-activity.mjs'
import {missionPage,reference,lookup,readReference,publishedFields,changeInfo} from './public-step.mjs'
import {recoveredHistory,position,nativePosition,withRecovered} from './terminal-continuity.mjs'
import {terminalTitle,sameTerminalProject} from './terminal-title.mjs'
import {scanSecrets} from '../renderer/secret-text.mjs'
import {hostname} from 'node:os'
import {terminalActivity} from './terminal-activity.mjs'
import {open,readdir,realpath} from 'node:fs/promises'
import {constants} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {isTerminalSpace,requireThat,uuid} from './store.mjs'

// Aucune consigne, sortie ou réponse dans les curseurs. Le navigateur ne
// choisit ni dossier, ni adresse, ni propriétaire, ni position arbitraire.
const changed='La source de cet historique a changé. Rouvrez la fiche.'
const unavailable={unavailable:true,events:[]}
const malformed='La suite du journal est incohérente. Actualisez cet historique.'
const interrupted=page=>page.notices?.some(n=>/^(journal_ended_before_snapshot|fragment_missing|journal_read_error)(:|$)/.test(n))
const closed=new Set(['result_available','failed','cancelled'])
const cursors=new WeakMap()
// Une preuve de non-délégation ne sert que pour la connexion qui l'a
// obtenue. La présence et le projet restent contrôlés à chaque lecture.
const active=new WeakMap()
function remember(bridge,context){
  let pages=cursors.get(bridge)
  if(!pages)cursors.set(bridge,pages=new Map())
  if(pages.size>=128){
    const first=[...pages].find(([,v])=>!v.earlier)
    pages.delete(first?.[0]??pages.keys().next().value)
  }
  const key=randomUUID()
  pages.set(key,context)
  return key
}

export function journalTime(ts){
  const date=typeof ts==='number'?(ts>1e12?ts:ts*1000):Date.parse(ts)
  return Number.isFinite(date)&&date>0?date:undefined
}

// Le terminal enveloppe parfois la réponse dans une liste de questions.
// Conserver les mots de l'échange, jamais les identifiants de transport.
export function humanText(body){
  const match=body.trim().match(/^<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>$/)
  if(!match)return body
  try{
    const rows=JSON.parse(match[1])
    if(Array.isArray(rows)&&rows.length&&rows.every(r=>typeof r?.answer==='string'))
      return rows.map(r=>[typeof r.question==='string'&&r.question,r.answer].filter(Boolean).join('\n\n')).join('\n\n')
  }catch{ /* Une réponse mal formée reste consultable dans le terminal. */ }
  return 'Réponse à consulter dans le terminal.'
}

function humanSource(p){
  return !p?.private&&!p?.expired&&(p?.from==='human'||p?.from==='humain')
}

// La provenance du tour vient du journal, jamais d'un préfixe du texte.
function relayOrigin(entry,address){
  const {payload:p,message_id:id}=entry
  if(p?.from!=='bridget'||p.private||p.expired||typeof id!=='string'||!/^[a-zA-Z0-9._:-]{1,200}$/.test(id))return
  const source=workSource(entry,address)
  if(entry.workSource!=null&&!source)return
  const [kind,key,target,round,...extra]=id.split(':')
  if(kind==='thread-notice'&&(!uuid(key)||target!==address||!/^[1-9]\d*$/.test(round)||extra.length))return
  const label=kind==='thread-notice'?'Fil partagé':kind==='wake'?'Réveil programmé':'Sollicitation Bridget'
  return source?label+' · '+source.name:label
}

// Les anciens terminaux ne publient que la commande et la fin de sa sortie.
// Charger le détail sur demande après un nouveau contrôle de la source.
function terminalFields(p,attached){
  if(p?.private||p?.expired)return
  if(p?.public_step!=null)return publishedFields(p.public_step)
  if(!attached||!['command','tool'].includes(p?.kind))return
  const fields=publishedFields({input:p.text,output:p.output_tail},{terminalJournal:true})
  if(fields?.output)fields.notice='Fin de la sortie conservée par le terminal.'
  return fields
}

function terminalText(entries,prior,start,register,boundary,address,attached){
  if(!entries.length)return {events:[],human:prior}
  const events=[]
  let human=prior&&{...prior,operations:new Map(prior.operations)}
  for(const entry of entries){
    const {event,payload:p,session_id:session,ts,seq,message_id:message}=entry
    const time=journalTime(ts)
    if(seq!==start||human?.session!==session)human=null
    start=seq+1
    if(human?.origin&&(p?.private||p?.expired||message!==human.message))human=null
    if(event==='prompt_dispatched'&&p?.from&&!(human?.origin?p.from==='bridget':humanSource(p)))human=null
    if(event==='turn_start'||event==='user_message'){
      const origin=relayOrigin(entry,address)
      human=humanSource(p)||origin?{session,turn:p.provider_turn_id,start:time,operations:new Map(),origin,message}:null
      if(origin){
        const body=attached&&typeof p.body==='string'&&scanSecrets(p.body,{terminalJournal:true}).text
        events.push({type:'note',kind:'origin',text:body||origin,...(body?{label:origin}:{}),time,seq})
      }else if(human&&typeof p.body==='string')events.push({type:'question',text:humanText(p.body),time,seq})
    }else if(event==='turn_end'||event==='error'&&human?.origin){
      if(human?.origin){
        const text=event==='error'?'Erreur du terminal':p?.stop_reason==='completed'?'Tour terminé':'Fin du tour'
        const duration=attached&&time>human.start?time-human.start:undefined
        events.push({type:'note',kind:'ending',text,time,seq,duration})
      }
      human=null
    }
    else if(p?.private||p?.expired)continue
    else if(human&&event==='update'&&p?.kind==='plan'&&Object.hasOwn(p,'active_step')){
      human.plan=publicActivity(p).step
      events.push({type:'tool',kind:'plan',text:human.plan||'Mise à jour du plan',time,seq})
    }else if(human&&event==='update'&&['command','tool','file'].includes(p?.kind)){
      const id=p.item_id&&JSON.stringify([p.kind,p.item_id])
      const previous=id&&human.operations.get(id)
      if(previous?.done)continue
      const failed=p.status==='failed'||p.state==='failed'||p.status==='declined'||Number.isInteger(p.exit_code)&&p.exit_code!==0
      const done=failed||p.status==='completed'||p.state==='completed'||p.kind==='file'&&p.write_confirmed===true
      const {step,caption}=publicActivity(p)
      if(step!==undefined)human.plan=step
      const text=caption||step||previous?.text||terminalActivity(p)
      if(!done){
        if(p.detail==='item/started'||['started','running','in_progress'].includes(p.status)){
          if(id&&!previous)human.operations.set(id,{time,text})
          human.activity=text
        }
        continue
      }
      const row={type:p.kind==='file'?'file':'tool',kind:p.kind,text,time,seq,failed}
      if(previous?.time&&time>=previous.time)row.duration=time-previous.time
      if(Number.isSafeInteger(p.exit_code))row.exit=p.exit_code
      if(id){
        const retry=p.retry_of&&human.operations.get(JSON.stringify([p.kind,p.retry_of]))
        if(retry?.failed)row.retry=retry.seq
        human.operations.set(id,{done:true,failed,seq})
      }
      human.activity=[...human.operations.values()].findLast(op=>!op.done)?.text
      const fields=(!human.origin||attached)&&terminalFields(p,attached)
      if(fields&&Number.isSafeInteger(seq)){
        row.detailRef=register(seq,session,fields,journalLocation(entry))
        if(p.kind==='file')row.file=changeInfo(p.public_step)
      }
      events.push(row)
    }else if(human&&(!human.origin||attached)&&(event==='assistant'||event==='update'&&['text','assistant_message','commentary'].includes(p?.kind))){
      human.activity=undefined
      const text=p?.content??p?.text
      if(typeof text!=='string'||!text)continue
      const last=events.at(-1),fragment=p.kind==='text'
      if(fragment&&last?.fragment&&seq!==boundary)last.text+=text
      else events.push({type:'note',text,time,seq,fragment})
    }
  }
  return {events,human}
}

// Repérer les questions depuis la fin, sans exposer de ligne du fichier.
// Repli pour les anciennes versions du service ou les journaux distants.
async function recentStart(root,address,before){
  if(!root)return 1
  const dir=join(root,'sessions',address)
  try{
    if(await realpath(dir)!==dir)return 1
    const names=(await readdir(dir)).filter(n=>/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort().reverse()
    const block=Buffer.alloc(128*1024)
    for(const name of names){
      const file=await open(join(dir,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      try{
        const stat=await file.stat()
        if(!stat.isFile()||stat.uid!==process.getuid())return 1
        let end=stat.size,rest=''
        while(end){
          const n=Math.min(end,block.length)
          end-=n
          const {bytesRead}=await file.read(block,0,n,end)
          if(bytesRead!==n)return 1
          const lines=(block.toString('latin1',0,n)+rest).split('\n')
          rest=end?lines.shift().slice(0,1048576):''
          for(const line of lines.reverse()){
            if(!line.includes('turn_start')&&!line.includes('user_message'))continue
            let e
            try{e=JSON.parse(line)}catch{continue}
            if(!['turn_start','user_message'].includes(e.event)||!(humanSource(e.payload)||relayOrigin(e,address))||
              !Number.isSafeInteger(e.seq)||e.seq<1||e.seq>=before)continue
            return e.seq
          }
        }
      }finally{await file.close()}
    }
  }catch{ /* Sans repère local, le journal du service commence au début. */ }
  return 1
}

export async function contactHistory(bridge,p,{contact,cursor,from=1,detail,offset,compact,aroundSeq,threadId,watch},archivePage,search=false){
  const check=()=>{
    bridge.assert(p)
    requireThat(!bridge.terminalAllowed||bridge.terminalAllowed(contact,threadId),changed)
    const project=bridge.store.must('projects',p.id)
    const a=bridge.store.must('agents',contact)
    requireThat(project.root===p.root&&project.identity===p.identity&&a.project===p.id&&a.kind==='contact'&&uuid(a.address),changed)
    return a.address
  }
  const address=check()
  if(aroundSeq!==undefined)requireThat(!cursor&&!detail&&compact===true&&Number.isSafeInteger(aroundSeq)&&aroundSeq>0,changed)
  const key=JSON.stringify([p.id,p.identity,p.root,contact,address])
  const found=detail!==undefined?lookup(bridge,key,detail):null
  if(found?.route.archive){
    const {task,owner,revision,from:position}=found.route
    const archive=await bridge.read(p,found.route.direct?['task','history',address,String(position),'--json']:
      ['task','journal',task,owner,address,String(position),'--json'],8000)
    requireThat(check()===address&&archive.task_id===task&&archive.owner===owner&&
      JSON.stringify([archive.message_id,archive.round,archive.references,archive.machine])===revision,changed)
    const page=archivePage(archive,{task_id:task,owner},address,position)
    return missionPage(bridge,key,{detail,offset},async()=>page)
  }
  let context=cursors.get(bridge)?.get(cursor)
  const localRead=compact===true&&bridge.store.db&&bridge.cacheRoot
  // L’attente ne transmet aucune donnée. Repartir ensuite des droits courants,
  // y compris si le projet ou la connexion a changé pendant la suspension.
  let saturated=false
  if(localRead&&watch&&context?.key===key&&context.next===from&&context.mark&&!context.stop&&!context.more&&!search&&!found){
    saturated=(await bridge.terminalWatches?.get(contact)?.wait(watch))===false
    requireThat(!bridge.stopping&&check()===address,changed)
  }
  const head=localRead&&bridge.store.one('SELECT * FROM terminal_heads WHERE contact=?',contact)
  const resume=cursor!==undefined&&!context&&head?.cursor===sourceKey(key,cursor)&&head.position===from
  requireThat(cursor===undefined?from===1:resume||context?.key===key&&context.next===from,changed)
  const views=active.get(bridge)??new Map()
  active.set(bridge,views)
  const known=localRead&&views.get(key)
  if(!context&&known?.directPresence&&head?.scope===known.scope&&known.until>Date.now())context={key,directPresence:true}
  let localHead,projection
  const forget=()=>{
    views.delete(key)
    if(bridge.store.db&&head&&bridge.store.one('SELECT cursor FROM terminal_heads WHERE contact=?',contact)?.cursor===head.cursor){
      bridge.store.run('DELETE FROM terminal_heads WHERE contact=?',contact)
      bridge.store.run('DELETE FROM terminal_turns WHERE contact=?',contact)
    }
  }
  let verified,presence
  if(!context||context.direct){
    try{
      verified=await bridge.read(p,['task','history',address,String(resume?1:from),'--json'],8000)
      requireThat(check()===address&&verified?.agent===address,changed)
      if(verified.unassigned===true){
        requireThat(!context,changed)
        if(Object.hasOwn(verified,'terminal_presence'))presence=verified.terminal_presence
        context={key,unassigned:true,directPresence:presence!==undefined}
        verified=null
      }else{
        requireThat(uuid(verified.task_id)&&uuid(verified.owner)&&typeof verified.closed==='boolean',changed)
        context??={key,direct:true,task:verified.task_id,owner:verified.owner,closed:verified.closed}
        requireThat(context.closed===verified.closed,changed)
      }
    }catch(error){
      // Seul le refus de syntaxe d'un ancien programme autorise la lecture
      // historique par la liste. Un refus du service reste définitif.
      if(context||error.code!=='invalid_arguments'||!error.cause?.message?.startsWith('usage: bridget task'))throw error
    }
  }
  if(!context){
    const overview=await bridge.read(p,['task','list','--state','all','--limit','100','--json'],8000)
    requireThat(check()===address&&Array.isArray(overview?.items),changed)
    const rows=overview.items.filter(r=>r.child===address)
    requireThat(rows.length<=1,'Plusieurs missions utilisent cette adresse. Ouvrez la mission depuis son pilote.')
    const row=rows[0]
    if(row){
      requireThat(uuid(row.task_id)&&uuid(row.owner)&&row.owner!==address,changed)
      context={key,task:row.task_id,owner:row.owner,closed:closed.has(row.state)}
    }else context={key}
  }
  let data
  if(resume)requireThat(!context.task,changed)
  if(verified||context.closed){
    requireThat(!found,changed)
    // Le service revalide le dossier d’origine, les deux agents et la fin
    // de la mission à chaque page, même après disparition de la présence.
    const archive=verified||await bridge.read(p,['task','journal',context.task,context.owner,address,String(from),'--json'],8000)
    requireThat(check()===address,changed)
    data=archivePage(archive,{task_id:context.task,owner:context.owner},address,from)
    data.closed=context.closed
    data.archived=context.closed
    data.machine=typeof archive.machine==='string'?archive.machine.slice(0,80):undefined
    const revision=JSON.stringify([archive.message_id,archive.round,archive.references,archive.machine])
    requireThat(!context.revision||context.revision===revision,changed)
    context={...context,revision}
    if(compact){
      const route={archive:true,direct:!!verified,task:context.task,owner:context.owner,revision}
      data=await missionPage(bridge,key,{},()=>data,route)
    }
  }else{
    let busy=false,projectAcp=false,localJournal=false,localTitles=false,projectBound=false,terminalRoot=p.root,conversation,wait
    const live=async()=>{
      let rows
      if(context.directPresence||known?.directPresence){
        if(presence===undefined){
          const proof=await bridge.read(p,['task','history',address,'1','--json'],8000)
          requireThat(proof?.agent===address&&proof.unassigned===true&&check()===address,changed)
          presence=proof.terminal_presence
        }
        rows=presence?[presence]:[]
        presence=undefined
      }else rows=await bridge.rosterRows(p,0)
      const hits=rows.filter(r=>r.agent_id===address)
      if(hits.length!==1||!['busy','connected'].includes(hits[0].state))return null
      const row=hits[0],member=bridge.projectMember(p,hits)
      const host=hostname().split('.')[0]
      const acp=member&&!isTerminalSpace(p)&&!context.task&&context.directPresence&&localProjectAcp(row,host)
      projectAcp=!!acp
      if(!acp&&row.mode!=='cli'&&!legacyTerminal(row,host))return null
      if(typeof row.connection_id!=='string'||!row.connection_id)return null
      busy=row.state==='busy'
      wait=row.execution?.wait_state
      localJournal=row.host===host&&(row.mode==='cli'||acp)
      localTitles=row.agent_type==='codex'&&row.host===hostname().split('.')[0]
      projectBound=member&&!isTerminalSpace(p)&&row.mode==='cli'&&sourceKey(key,member.root,row.agent_type)
      if(isTerminalSpace(p)){
        if(['operator','desktop'].includes(row.agent_type)||row.transport==='t3code')return null
        // L'espace Terminaux n'est pas le dossier de travail. Utiliser la
        // racine annoncée sur le poste ou celle du processus authentifié.
        const local=!row.communication_project&&(localJournal||legacyTerminal(row,host))
          ?await bridge.localTerminal(row,true):null
        conversation=local?.conversation
        terminalRoot=row.communication_project?.host===host?row.communication_project.root:local?.root
        projectBound=localJournal&&typeof terminalRoot==='string'&&terminalRoot.startsWith('/')&&
          sourceKey(key,terminalRoot,row.agent_type)
        return JSON.stringify(['terminalSpace',row.host||'',row.connection_id,row.agent_type||'',row.transport||'',row.communication_project?.root||'',conversation||'',projectBound||''])
      }
      if(member&&(row.mode==='cli'||acp))return JSON.stringify([member.host,member.root,member.projectHost,row.connection_id,row.agent_type,row.transport])
      if(row.communication_project||context.task)return null
      const local=await bridge.localTerminal(row,true)
      conversation=local?.conversation
      projectBound=local?.root===p.root&&row.mode==='cli'&&sourceKey(key,p.root,row.agent_type)
      return local?.root===p.root?JSON.stringify([local.instance,p.root,row.connection_id,conversation,row.agent_type,row.transport]):null
    }
    const identity=await live()
    if(!identity){forget();return unavailable}
    if(known&&known.identity!==identity){
      // La nouvelle connexion doit refaire ses preuves. Garder les seuls
      // repères du journal pour comparer le préfixe lors de cette lecture.
      views.delete(key)
      if(!cursor&&!detail)return contactHistory(bridge,p,{contact,compact,aroundSeq,threadId},archivePage,search)
      throw Error(changed)
    }
    requireThat(check()===address&&(!context.identity||identity===context.identity),changed)
    const stop=context.stop
    const previous=head?JSON.parse(head.manifest):undefined
    // Seule une suite vérifiée du même journal, pour la même fiche et le
    // même projet, peut garder le curseur à travers un changement de fil.
    const continuity=projectBound?{key:projectBound,connection:sourceKey(identity),join:(a,b)=>uuid(a)&&uuid(b)}:null
    const manifest=localJournal&&localRead&&!context.task?await inspectJournal(bridge.cacheRoot,address,previous,continuity):null
    // Seule la session du poste authentifiée par son journal et son projet
    // donne accès au texte relayé. Ne jamais élargir une fiche distante.
    const attached=!!(manifest&&(projectBound||projectAcp))
    const accepted=new Map()
    const allowed=id=>{
      if(!manifest||id===manifest.session||manifest.lineage.includes(id))return true
      if(!localTitles||!projectBound||!uuid(id))return false
      if(!accepted.has(id))accepted.set(id,sameTerminalProject(id,terminalRoot))
      return accepted.get(id)
    }
    const extra=manifest&&projectBound&&!isTerminalSpace(p)?await recoveredHistory(bridge.cacheRoot,address,p,manifest,allowed):null
    const nativeFrom=nativePosition(extra,from)
    if(previous&&previous.generation!==manifest?.generation){
      forget()
      requireThat(!cursor,changed)
    }
    const sourceId=sourceKey(key,identity,manifest?.generation,extra?.key,attached)
    if(manifest&&head&&head.scope!==sourceId&&!cursor)forget()
    if(resume||context.sourceId)requireThat(sourceId===(context.sourceId||head.scope),changed)
    if(found){
      const {seq,session}=found.route
      requireThat(found.route.identity===identity&&!context.task&&found.route.sourceId===sourceId&&await allowed(session),changed)
      const page=found.route.mark&&manifest?
        {agent:address,entries:[await journalStep(bridge.cacheRoot,address,found.route.mark,seq)]}:
        await bridge.read(p,['journal',address,'--from-seq',String(seq)],8000)
      requireThat(page.agent===address&&await live()===identity&&check()===address,changed)
      if(manifest)requireThat((await inspectJournal(bridge.cacheRoot,address,manifest))?.generation===manifest.generation&&check()===address,changed)
      const entry=page.entries?.find(e=>e?.seq===seq&&e.session_id===session&&e.event==='update')
      return readReference(found,entry&&terminalFields(entry.payload,attached),offset)
    }
    if(aroundSeq!==undefined){
      const matches=manifest&&bridge.store.all('SELECT seq,role,time,body FROM terminal_turns WHERE contact=? AND scope=? AND seq BETWEEN ? AND ? ORDER BY seq',contact,sourceId,aroundSeq-3,aroundSeq+3)
      requireThat(matches?.some(e=>e.seq===aroundSeq)&&await live()===identity&&check()===address&&
        (await inspectJournal(bridge.cacheRoot,address,manifest))?.generation===manifest.generation,changed)
      return {live:true,sourceId,next:matches.at(-1).seq+1,events:matches.map(e=>({
        seq:e.seq,time:e.time,text:e.body,type:e.role==='user'?'question':'note'
      }))}
    }
    if(resume)context={...context,resumeAt:nativeFrom}
    const visibleStart=(payload,entry)=>humanSource(payload)||relayOrigin(entry,address)
    const slice=manifest&&
      (!context.identity||context.earlier||context.mark||aroundSeq!==undefined)
      ?await windowOf(bridge,contact,address,context,nativeFrom,visibleStart,nativePosition(extra,aroundSeq)):null
    const start=slice?.start??((from===1||resume)&&!context.identity||context.earlier
      ?await recentStart(bridge.cacheRoot,address,aroundSeq===undefined?stop??Infinity:nativePosition(extra,aroundSeq)+1):nativeFrom)
    // La première page part tout de suite. Pour rattraper un retard connu,
    // borner chaque lot à quatre extraits du service (60 Kio chacun).
    // L'annuaire encadre la lecture entière. Rien n'est publié entre les deux
    // contrôles et aucune réponse refusée ne fait avancer le curseur.
    const entries=slice?.entries||[]
    let next=slice?.next??start,more=!!slice?.more,partial=false
    const limit=slice?0:compact&&context.more?4:1
    const deadline=performance.now()+100
    for(let i=0;i<limit;i++){
      const readPage=async()=>{
        const page=await bridge.read(p,['journal',address,'--from-seq',String(next)],8000)
        requireThat(check()===address&&page.agent===address&&Array.isArray(page.entries),changed)
        return page
      }
      let page=await readPage()
      if(interrupted(page)){
        requireThat(await live()===identity&&check()===address,changed)
        page=await readPage()
        requireThat(!interrupted(page),'Lecture du journal interrompue. Réessayez au même endroit.')
      }
      const limited=page.notices?.some(n=>String(n).startsWith('excerpt_limit:'))===true
      let position=next
      for(const row of page.entries){
        requireThat(Number.isSafeInteger(row?.seq)&&row.seq>=position,malformed)
        if(row.seq>position)partial=true
        position=row.seq+1
        if(!stop||row.seq<stop)entries.push(row)
      }
      requireThat(Number.isSafeInteger(position)&&(!limited||position>next)&&
        (page.next_seq==null||page.next_seq===position)&&
        (page.through_seq==null||Number.isSafeInteger(page.through_seq)&&page.through_seq===position-1),malformed)
      next=position
      partial||=(!limited&&page.complete!==true)||page.notices?.some(n=>!String(n).startsWith('excerpt_limit:'))===true
      more=limited&&(!stop||next<stop)
      if(!more||partial||performance.now()>=deadline)break
    }
    const version=manifest&&sourceKey(3,manifest.files)
    const indexed=search&&manifest&&(head?.scope!==sourceId||head.indexed!==version)
      ?await indexJournal(bridge.cacheRoot,address,manifest,(items,prior,seq,register)=>terminalText(items,prior,seq,register,undefined,address,attached),allowed):null
    // Plusieurs changements peuvent arriver pendant que l'onglet est masqué.
    // Ne rattacher que les ajouts suivant le dernier repère confirmé, sur
    // la même connexion et dans le même journal vérifié.
    if(manifest&&continuity&&previous?.generation===manifest.generation&&
       previous.connection===continuity.connection&&previous.projectKey===continuity.key){
      const ids=new Set(manifest.lineage)
      for(const row of entries)if(row.seq>=nativePosition(extra,head.position)&&uuid(row.session_id))ids.add(row.session_id)
      manifest.lineage=[...ids]
    }
    const sessions=new Set()
    for(const id of new Set(entries.map(e=>e.session_id)))if(await allowed(id))sessions.add(id)
    // Sans ajout, aucun contenu n'a été extrait après le contrôle initial.
    const emptyFollow=slice&&context.identity&&nativeFrom===next&&!search&&!resume&&!entries.length
    if((!emptyFollow&&await live()!==identity)||check()!==address){forget();throw Error(changed)}
    if(manifest)requireThat((await inspectJournal(bridge.cacheRoot,address,manifest))?.generation===manifest.generation,changed)
    const visible=manifest?entries.filter(e=>sessions.has(e.session_id)):entries
    const {events:notes,human}=terminalText(visible,context.human,start,
      (seq,session,fields,mark)=>reference(bridge,key,{seq,session,identity,sourceId,mark},fields),resume?nativeFrom:undefined,address,attached)
    const events=withRecovered(extra,notes,start,next)
    if(resume)requireThat(start<=nativeFrom&&nativeFrom<=next&&!partial,changed)
    data={events:resume?events.filter(e=>e.seq>=from):events,next:position(extra,next),more,partial,sourceId}
    context={...context,sourceId,mark:slice?.mark}
    if(manifest&&!partial){
      const store=bridge.store
      projection=()=>{
        if(indexed)projectTurns(store,contact,sourceId,withRecovered(extra,indexed.output,1,Number.MAX_SAFE_INTEGER),1,Number.MAX_SAFE_INTEGER)
        else if(next>start)projectTurns(store,contact,sourceId,events,position(extra,start),position(extra,next))
        if(search&&indexed&&!indexed.partial&&head?.scope===sourceId){
          store.run('UPDATE terminal_heads SET indexed=? WHERE contact=? AND scope=?',version,contact,sourceId)
        }
      }
      if(context.directPresence){
        if(views.size>=128)views.delete(views.keys().next().value)
        views.set(key,{identity,scope:sourceId,directPresence:context.directPresence||known?.directPresence,
          until:context.unassigned?Date.now()+60000:known.until})
      }
      if(!stop&&!aroundSeq&&(!search||head?.scope!==sourceId)){
        const complete=indexed&&!indexed.partial||!partial&&!more&&head?.scope===sourceId&&head.position===position(extra,start)&&
          head.indexed===sourceKey(3,previous.files)&&slice?.mark&&context.identity
        localHead={store,manifest:JSON.stringify(manifest),indexed:complete?version:head?.scope===sourceId?head.indexed:null}
      }
    }
    if((!context.identity||context.earlier)&&start>1){
      data.earlier=remember(bridge,{key,identity,sourceId,next:1,stop:start,beforeMark:slice?.startMark,earlier:true})
    }
    const last=visible.at(-1)
    const source=last?terminalSource(last,address,Date.now(),journalTime(last.ts)):context.source
    context={...context,identity,human,more,earlier:false,source,directPresence:context.directPresence||known?.directPresence}
    if(!stop){
      data.live=true
      if(!saturated&&!more&&slice?.watchVersion)data.watch=slice.watchVersion
      data.state=more?'catchingUp':busy&&human?'working':busy?'starting':'idle'
      if(!more&&busy&&['waiting_approval','waiting_user_input'].includes(wait)){
        data.state='waiting'
        data.activity=wait==='waiting_approval'?'En attente d’une autorisation':'En attente de votre réponse'
      }
      if(data.state==='working')data.started=human.start
      if(!more&&!human&&conversation&&!data.partial&&!data.activity){
        const progress=await terminalProgress(conversation,p.root)
        requireThat(check()===address,changed)
        if(progress)Object.assign(data,progress)
      }
      if(human&&data.state==='working'&&!data.partial){
        if(localTitles&&human.turn){
          context.caption=await terminalTitle(human,p.root,context.caption)
          requireThat(check()===address,changed)
          if(context.caption?.title)data.activity=context.caption.title
        }
        if(!data.activity)data.activity=human.activity||human.plan||human.origin||undefined
      }
      if(!more&&!data.partial&&!data.activity&&source?.until>Date.now()&&!human)data.activity=source.text
    }
  }
  // Un contrôle sans nouveauté ne doit pas épuiser le cache des autres
  // onglets. Conserver le repère actif tant que la position ne change pas.
  if(data.live&&cursor&&!resume&&data.next===from){
    const pages=cursors.get(bridge)
    pages.delete(cursor)
    pages.set(cursor,context)
    data.cursor=cursor
  }else if(data.more||data.live)data.cursor=remember(bridge,{...context,next:data.next})
  if(projection){
    requireThat(check()===address,changed)
    const store=bridge.store
    store.transaction(()=>{
      const latest=store.one('SELECT cursor,scope,position,manifest FROM terminal_heads WHERE contact=?',contact)
      if(latest&&latest.cursor!==head?.cursor){
        requireThat(latest.scope===data.sourceId,changed)
        if(!search&&latest.position>=data.next)return
      }
      if(head&&!latest&&data.sourceId===head.scope)throw Error(changed)
      if(latest?.scope===data.sourceId&&latest.position>data.next)localHead=null
      projection()
      if(localHead&&data.live&&(!latest||latest.manifest!==localHead.manifest||head?.indexed!==localHead.indexed||
        latest.cursor!==sourceKey(key,data.cursor))){
        store.run('INSERT OR REPLACE INTO terminal_heads(contact,scope,manifest,cursor,position,indexed) VALUES(?,?,?,?,?,?)',
          contact,data.sourceId,localHead.manifest,sourceKey(key,data.cursor),data.next,localHead.indexed)
      }
    })
  }
  return data
}
