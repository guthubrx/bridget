import {terminalSource} from './work-source.mjs'
import {legacyTerminal,terminalProgress} from './terminal-presence.mjs'
import {publicActivity} from './public-activity.mjs'
import {missionPage,reference,lookup,readReference,publishedFields,changeInfo} from './public-step.mjs'
import {terminalTitle} from './terminal-title.mjs'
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

function terminalText(entries,prior,start,register){
  if(!entries.length)return {events:[],human:prior}
  const events=[]
  let human=prior&&{...prior,operations:new Map(prior.operations)}
  for(const {event,payload:p,session_id:session,ts,seq} of entries){
    const time=journalTime(ts)
    if(seq!==start||human?.session!==session)human=null
    start=seq+1
    if(event==='prompt_dispatched'&&p?.from&&!humanSource(p))human=null
    if(event==='turn_start'||event==='user_message'){
      human=humanSource(p)?{session,turn:p.provider_turn_id,start:time,operations:new Map()}:null
      if(human&&typeof p.body==='string')events.push({type:'question',text:humanText(p.body),time,seq})
    }else if(event==='turn_end')human=null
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
      // Les arguments et la queue de sortie du journal restent privés.
      const fields=publishedFields(p.public_step)
      if(fields&&Number.isSafeInteger(seq)){
        row.detailRef=register(seq,session,fields)
        if(p.kind==='file')row.file=changeInfo(p.public_step)
      }
      events.push(row)
    }else if(human&&(event==='assistant'||event==='update'&&['text','assistant_message','commentary'].includes(p?.kind))){
      human.activity=undefined
      const text=p?.content??p?.text
      if(typeof text!=='string'||!text)continue
      const last=events.at(-1),fragment=p.kind==='text'
      if(fragment&&last?.fragment)last.text+=text
      else events.push({type:'note',text,time,seq,fragment})
    }
  }
  return {events,human}
}

// Repérer les questions depuis la fin, sans exposer de ligne du fichier.
// Le texte vient exclusivement du service, après validation du projet.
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
            if(!['turn_start','user_message'].includes(e.event)||!humanSource(e.payload)||
              !Number.isSafeInteger(e.seq)||e.seq<1||e.seq>=before)continue
            return e.seq
          }
        }
      }finally{await file.close()}
    }
  }catch{ /* Sans repère local, le journal du service commence au début. */ }
  return 1
}

export async function contactHistory(bridge,p,{contact,cursor,from=1,detail,offset,compact},archivePage){
  const check=()=>{
    bridge.assert(p)
    const project=bridge.store.must('projects',p.id)
    const a=bridge.store.must('agents',contact)
    requireThat(project.root===p.root&&project.identity===p.identity&&a.project===p.id&&a.kind==='contact'&&uuid(a.address),changed)
    return a.address
  }
  const address=check()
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
  requireThat(cursor===undefined?from===1:context?.key===key&&context.next===from,changed)
  let verified
  if(!context||context.direct){
    try{
      verified=await bridge.read(p,['task','history',address,String(from),'--json'],8000)
      requireThat(check()===address&&verified?.agent===address,changed)
      if(verified.unassigned===true){
        requireThat(!context,changed)
        context={key}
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
    let busy=false,localTitles=false,conversation,wait
    const live=async()=>{
      const rows=await bridge.rosterRows(p,0)
      const hits=rows.filter(r=>r.agent_id===address)
      if(hits.length!==1||(hits[0].mode!=='cli'&&!legacyTerminal(hits[0],hostname().split('.')[0]))||!['busy','connected'].includes(hits[0].state))return null
      const row=hits[0],member=bridge.projectMember(p,hits)
      if(typeof row.connection_id!=='string'||!row.connection_id)return null
      busy=row.state==='busy'
      wait=row.execution?.wait_state
      localTitles=row.agent_type==='codex'&&row.host===hostname().split('.')[0]
      if(isTerminalSpace(p)){
        if(['operator','desktop'].includes(row.agent_type)||row.transport==='t3code')return null
        if(legacyTerminal(row,hostname().split('.')[0])&&!row.communication_project){
          const local=await bridge.localTerminal(row,true)
          conversation=local?.conversation
        }
        return JSON.stringify(['terminalSpace',row.host||'',row.connection_id,row.agent_type||'',row.transport||'',row.communication_project?.root||'',conversation||''])
      }
      if(member&&row.mode==='cli')return JSON.stringify([member.host,member.root,member.projectHost,row.connection_id,row.agent_type,row.transport])
      if(row.communication_project||context.task)return null
      const local=await bridge.localTerminal(row,true)
      conversation=local?.conversation
      return local?.root===p.root?JSON.stringify([local.instance,p.root,row.connection_id,conversation,row.agent_type,row.transport]):null
    }
    const identity=await live()
    if(!identity)return unavailable
    requireThat(check()===address&&(!context.identity||identity===context.identity),changed)
    if(found){
      const {seq,session}=found.route
      requireThat(found.route.identity===identity&&!context.task,changed)
      const page=await bridge.read(p,['journal',address,'--from-seq',String(seq)],8000)
      requireThat(page.agent===address&&await live()===identity&&check()===address,changed)
      const entry=page.entries?.find(e=>e.seq===seq&&e.session_id===session&&e.event==='update')
      return readReference(found,entry&&!entry.payload?.private&&!entry.payload?.expired&&publishedFields(entry.payload?.public_step),offset)
    }
    const stop=context.stop
    const start=from===1&&!context.identity||context.earlier
      ?await recentStart(bridge.cacheRoot,address,stop??Infinity):from
    // La première page part tout de suite. Pour rattraper un retard connu,
    // borner chaque lot à quatre extraits du service (60 Kio chacun).
    // L'annuaire encadre la lecture entière. Rien n'est publié entre les deux
    // contrôles et aucune réponse refusée ne fait avancer le curseur.
    const entries=[]
    let next=start,more=false,partial=false
    const limit=compact&&context.more?4:1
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
    requireThat(await live()===identity&&check()===address,changed)
    const {events,human}=terminalText(entries,context.human,start,
      (seq,session,fields)=>reference(bridge,key,{seq,session,identity},fields))
    data={events,next,more,partial}
    if((!context.identity||context.earlier)&&start>1){
      data.earlier=remember(bridge,{key,identity,next:1,stop:start,earlier:true})
    }
    const last=entries.at(-1)
    const source=last?terminalSource(last,address,Date.now(),journalTime(last.ts)):context.source
    context={...context,identity,human,more,earlier:false,source}
    if(!stop){
      data.live=true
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
        if(!data.activity)data.activity=human.activity||human.plan||undefined
      }
      if(!more&&!data.partial&&!data.activity&&source?.until>Date.now()&&!human)data.activity=source.text
    }
  }
  // Un contrôle sans nouveauté ne doit pas épuiser le cache des autres
  // onglets. Conserver le repère actif tant que la position ne change pas.
  if(data.live&&cursor&&data.next===from){
    const pages=cursors.get(bridge)
    pages.delete(cursor)
    pages.set(cursor,context)
    data.cursor=cursor
  }else if(data.more||data.live)data.cursor=remember(bridge,{...context,next:data.next})
  return data
}
