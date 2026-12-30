import {createHash} from 'node:crypto'
import {characters,firstCharacters,localExcerpt,quoteLimit,referenceLimit,referencePreview,referencedTextLimit} from '../renderer/text-size.mjs'
import {personalThread} from './profile-addresses.mjs'
import {threadDependencies} from './thread-dependencies.mjs'
import { resolveStoredThread } from './silenio.mjs'
import { requireThat,uuid } from './validation.mjs'
import { custody,writable } from './custody.mjs'

const json=JSON.stringify
const oneLine=text=>String(text||'').replace(/\s+/gu,' ').trim()

// Une référence désigne une réponse entière ou un passage choisi. Le texte est
// relu dans le fil : l'interface ne fournit que le message et le passage.
export function references(store,thread,refs) {
  if(refs==null)return []
  requireThat(Array.isArray(refs)&&refs.length<=referenceLimit,`Choisissez jusqu’à ${referenceLimit} références.`)
  const seen=new Set()
  return refs.flatMap(ref=>{
    const id=Number(ref?.message)
    const m=Number.isSafeInteger(id)?store.one('SELECT id,role,body,time,meta FROM messages WHERE id=? AND thread=?',id,thread):null
    requireThat(m,'Le message désigné n’appartient plus à cette conversation.')
    const quote=typeof ref.quote==='string'?ref.quote.trim():''
    requireThat(characters(quote)<=quoteLimit,'Ce passage est trop long pour être cité. Raccourcissez la sélection.')
    const key=id+'\n'+quote
    if(seen.has(key))return []
    seen.add(key)
    const author=m.role==='user'?'Vous':store.one('SELECT name FROM agents WHERE id=?',m.meta?.target||store.getThread(thread).agent)?.name||'Agent'
    return [{message:id,quote,role:m.role,name:author,time:m.time,...referencePreview(quote||m.body)}]
  })
}

export function referenceText(store,refs) {
  return (refs||[]).map(ref=>{
    const m=store.one('SELECT body FROM messages WHERE id=?',ref.message)
    const source=ref.quote||m?.body||ref.excerpt
    const excerpt=firstCharacters(source,referencedTextLimit)
    const cut=excerpt.length<source.length
    const quoted=excerpt.split('\n').map(l=>'> '+l).join('\n')
    return (ref.quote?'Passage cité':'Message visé')+' ('+(ref.role==='user'?'demande':'réponse de '+ref.name)+', '+new Date(ref.time).toLocaleString('fr-FR')+')\n'+
      quoted+(cut?'\n> [fin du message non recopiée]':'')
  }).join('\n\n')
}

function freeName(store,project,base) {
  const taken=new Set(store.all('SELECT name FROM agents WHERE project=?',project).map(a=>a.name))
  for(let n=1;;n++){
    const suffix=n===1?'':' '+n
    const name=base.slice(0,180-suffix.length)+suffix
    if(!taken.has(name))return name
  }
}

// Ce bilan ne fournit aucune autorité de transfert. Il ne contient ni adresse,
// ni extrait, ni chemin. Une preuve locale ne remplace jamais celle du maître.
function profileInventory(s,f,a){
  const {active,queued,following,localGrants}=threadDependencies(s,f.id)
  const pending=s.one('SELECT 1 FROM profile_address_changes WHERE profile=?',a.id)
  const archived=s.pref('personalAddress:'+a.id,null)?.receipt?.archived
  const addressState=pending?'pending':archived?'archived':archived===false?'cached':'unverified'
  return {
    active:Boolean(active),queued:Boolean(queued),following:Boolean(following),localGrants,
    followed:Boolean(s.one('SELECT 1 FROM origins WHERE thread=?',f.id)),
    mandate:Boolean(a.mandate?.trim()),pilot:Boolean(a.pilot),
    directContact:Boolean(a.address),persistent:a.lifetime==='persistent',
    addressState,uniqueRecipient:personalThread(s,f.project,a.id)===f.id,
    draft:Boolean(f.draft?.text||f.draft?.files?.length||f.draft?.refs?.length),
    references:Boolean(f.kairn),handoff:Boolean(f.handoff),archived:Boolean(f.archived),
    children:s.one('SELECT count(*) n FROM agents WHERE parent=? AND project=?',a.id,a.project).n,
    otherThreads:s.one('SELECT count(*) n FROM threads WHERE agent=? AND id<>?',a.id,f.id).n
  }
}

// Ne comparer que les messages au point de bifurcation, dans l'ordre de la
// copie. Les échanges ultérieurs du parent et du clone sont indépendants.
function compareBranch(s,from,child,cut){
  const {params,filter}=s.contextScope(from,from.target,true)
  const {message,time,last}=cut
  const rows=s.statement(`WITH original AS (
      SELECT m.id, row_number() OVER (ORDER BY m.time,m.id) AS pos,
        CASE WHEN ${filter} THEN 0 ELSE 1 END AS excluded
      FROM messages m LEFT JOIN jobs j ON j.key=m.job
      WHERE m.thread=$thread AND (m.time,m.id)<=($time,$message) AND m.role IN ('user','assistant')
    ), copy AS (
      SELECT id,row_number() OVER (ORDER BY time,id) AS pos FROM messages
      WHERE thread=$branch AND id<=$last AND json_extract(meta,'$.copied')=1
    )
    SELECT o.id AS source,c.id AS dest,o.excluded,
      (a.role=b.role AND a.time=b.time AND a.body=b.body AND a.files IS b.files AND a.summary IS b.summary
        AND o.excluded=json_extract(b.meta,'$.excludedFromContext')) AS same,
      json_extract(a.meta,'$.refs') AS beforeRefs,json_extract(b.meta,'$.refs') AS afterRefs,
      json_array_length(b.files) AS attachments,
      (SELECT count(*) FROM json_each(b.files) f LEFT JOIN files saved
       ON saved.id=json_extract(f.value,'$.id') AND saved.project=$project WHERE saved.id IS NULL) AS missing
    FROM original o LEFT JOIN copy c ON c.pos=o.pos JOIN messages a ON a.id=o.id
      LEFT JOIN messages b ON b.id=c.id ORDER BY o.pos`).iterate({...params,project:child.project,thread:from.id,branch:child.id,time,message,last})
  const map=new Map(),refs=[]
  let match=true,excluded=0,attachments=0,citations=0,missing=0
  for(const row of rows){
    if(!row.same)match=false
    map.set(row.source,row.dest)
    excluded+=row.excluded
    attachments+=row.attachments||0
    missing+=row.missing
    if(row.beforeRefs||row.afterRefs)refs.push(row)
  }
  for(const row of refs){
    const original=JSON.parse(row.beforeRefs||'[]')
    const copied=JSON.parse(row.afterRefs||'[]')
    const expected=original.map(r=>({...r,message:map.get(r.message)}))
    if(expected.some(r=>!r.message)||json(expected)!==json(copied))match=false
    citations+=copied.length
  }
  const copies=s.one('SELECT count(*) n FROM messages WHERE thread=? AND id<=?',child.id,last).n
  const after=s.one("SELECT count(*) n FROM messages WHERE thread=? AND (time,id)>(?,?) AND role IN ('user','assistant')",from.id,time,message).n
  return {match:match&&map.size===copies&&map.get(message)===last,messages:map.size,excluded,attachments,missing,citations,after}
}

export function previewMigration(s,{thread,branch}){
  const read=()=>{
    const from=s.getThread(thread),child=s.getThread(branch),cut=child.forkedFrom
    const a=s.must('agents',from.agent),b=s.must('agents',child.agent)
    requireThat(thread!==branch&&a.id!==b.id&&cut?.thread===thread&&cut.side===false&&
      a.project===from.project&&b.project===a.project&&child.project===from.project&&
      b.parent===a.id&&b.relation==='fork'&&b.kind==='auto'&&b.lifetime==='persistent'&&
      from.target===a.id&&child.target===b.id&&
      s.one("SELECT 1 FROM messages WHERE thread=? AND id=? AND time=? AND role='assistant'",thread,cut.message,cut.time),
    'Vérifiez le fil d’origine et sa bifurcation directe dans le même projet.')
    writable(s,a.id)
    writable(s,b.id)
    return {simulation:true,authorized:false,
      source:profileInventory(s,from,a),destination:profileInventory(s,child,b),
      history:compareBranch(s,from,child,cut),
      external:{memory:'unverified',roles:'unverified',wakes:'unverified',relationships:'unverified'}}
  }
  if(s.db.isTransaction)return read()
  s.db.exec('BEGIN')
  try{return read()}finally{s.db.exec('ROLLBACK')}
}

function copyProtection(store,from,next){
  const {effective}=resolveStoredThread(store,from.id)
  if(effective.enabled){
    const {enabled,profile,mode,maskLocal,listMode,dictionaries,exceptions}=effective
    store.setSilenioScope('thread:'+next.id,{enabled,profile,mode,maskLocal,listMode,dictionaries,exceptions})
  }
}

// Le reçu du parent identifie la mission. Son ancienne session ne devient
// jamais une adresse permanente. Aucun texte n'est accepté du navigateur.
function missionSource(s,j){
  if(j?.kind!=='delegate'||j.phase!=='finished'||!j.result||!uuid(j.child)||!uuid(j.task)||
    j.payload.transferred||j.payload.protectedReply||j.details.replaced||j.details.replacementKey)return null
  const from=s.getThread(j.thread),owner=s.must('agents',from.agent)
  if(from.archived||from.project!==j.project||owner.project!==j.project||from.agent!==from.target||
    j.payload.target!==from.agent||from.handoff!=null||owner.kind!=='auto')return null
  const {state,generation}=custody(s,owner.id)
  if(state!=='active')return null
  const rows=s.all(`SELECT id,role,body,time,meta FROM messages
    WHERE thread=? AND job=? AND role IN ('user','assistant') ORDER BY id LIMIT 3`,j.thread,j.key)
  const [question,answer]=rows
  if(rows.length!==2||question.role!=='user'||question.body!==j.payload.question||
    answer.role!=='assistant'||answer.id!==j.result||!answer.body.trim()||
    rows.some(({meta:m})=>m.target!==owner.id||m.personal||m.silenio?.masked||m.silenioRestored||
      m.protectedReply||m.partial||m.excludedFromContext||m.copied))return null
  const digest=createHash('sha256').update(json(rows.map(r=>[r.id,r.body]))).digest('hex')
  const proof={digest,id:j.project,parent:owner.id,thread:j.thread,job:j.key,task:j.task,child:j.child,result:j.result,generation}
  return {proof,from,owner,rows}
}

export function missionProof(s,j){
  return missionSource(s,j)?.proof
}

export function missionDialogue(s,q){
  return s.transaction(()=>{
    const source=missionSource(s,s.job(q.job))
    requireThat(source&&Object.entries(source.proof).every(([k,v])=>v===q[k]),
      'La mission ou son reçu a changé. Rouvrez la mission depuis le fil du responsable.')
    const {from,owner,rows}=source
    const saved=s.one('SELECT * FROM mission_dialogues WHERE task=? OR job=?',q.task,q.job)
    if(saved){
      const f=s.getThread(saved.thread)
      requireThat(saved.job===q.job&&saved.task===q.task&&saved.child===q.child&&saved.result===q.result&&saved.digest===q.digest&&
        f.agent===saved.profile&&f.target===saved.profile&&f.project===q.id&&!f.archived&&
        personalThread(s,q.id,saved.profile)===f.id,
        'Le fil de cette mission a été archivé ou confié à un autre agent. Retrouvez-le dans les conversations.')
      writable(s,saved.profile)
      return f
    }
    const a=s.agent(q.id,{kind:'auto',name:freeName(s,q.id,'Suite de mission'),lifetime:'persistent',
      groupId:owner.groupId,options:{access:'read'}})
    s.run("UPDATE agents SET parent=?,relation='mission' WHERE id=?",owner.id,a.id)
    const f=s.newThread(a.id,firstCharacters(oneLine(rows[0].body),86))
    copyProtection(s,from,f)
    let last
    for(const row of rows)last=Number(s.message(f.id,row.role,row.body,{time:row.time,meta:{copied:1,excludedFromContext:0}}))
    s.run('UPDATE threads SET forkedFrom=?,manual=1 WHERE id=?',json({thread:from.id,message:q.result,
      name:owner.name,time:rows[1].time,last,mission:true}),f.id)
    s.run('INSERT INTO mission_dialogues(job,task,child,result,digest,profile,thread) VALUES(?,?,?,?,?,?,?)',
      q.job,q.task,q.child,q.result,q.digest,a.id,f.id)
    return s.getThread(f.id)
  })
}

// La branche possède sa copie du texte. Elle reste lisible et utilisable si
// le fil d'origine, ou l'application qui l'alimentait, disparaît.
export function fork(store,{thread,message,side=false,quote}) {
  const from=store.getThread(thread),owner=store.must('agents',from.agent)
  const anchor=store.one('SELECT id,role,time,meta FROM messages WHERE id=? AND thread=?',Number(message),thread)
  requireThat(anchor?.role==='assistant','Choisissez une réponse de cette conversation.')
  requireThat(!anchor.meta?.partial&&!['running','queued','pending'].includes(anchor.meta?.status),
    'Cette réponse n’est pas terminée. Attendez la fin du travail.')
  writable(store,owner.id)
  return store.transaction(()=>{
    const contact=owner.kind==='contact'
    // Une bifurcation (clone) crée un agent autonome qui hérite des réglages du
    // parent ou du projet, y compris le droit de modification. Seule la
    // question annexe (side) démarre en lecture seule.
    const options=side
      ?(contact?{access:'read'}:{...owner.options,...from.options,access:'read'})
      :(contact?{}:{...owner.options,...from.options})
    const agent=store.agent(owner.project,{name:freeName(store,owner.project,owner.name.slice(0,150)+(side?' · question annexe':' · bifurcation')),
      kind:contact?'auto':owner.kind,groupId:owner.groupId,options,lifetime:'persistent'})
    store.run('UPDATE agents SET parent=?,relation=? WHERE id=?',owner.id,side?'side':'fork',agent.id)
    if(!side)store.run(`INSERT INTO agent_labels(agent,label,source,sort_order)
      SELECT ?,label,'manual',sort_order FROM agent_labels WHERE agent=?`,agent.id,owner.id)
    const next=store.newThread(agent.id,from.title)
    // La question annexe ne reprend pas les étiquettes, mais copie le texte.
    copyProtection(store,from,next)
    const {params,filter}=store.contextScope(from,from.target,true)
    store.run(`INSERT INTO messages(thread,role,body,time,files,summary,meta)
      SELECT $next,m.role,m.body,m.time,m.files,m.summary,
        json_set(json_remove(m.meta,'$.turn','$.steps','$.status','$.sourceId','$.origin','$.during','$.receipt'),
          '$.copied',1,'$.excludedFromContext',CASE WHEN ${filter} THEN 0 ELSE 1 END)
      FROM messages m LEFT JOIN jobs j ON j.key=m.job
      WHERE m.thread=$thread AND (m.time,m.id)<=($time,$anchor) AND m.role IN ('user','assistant') ORDER BY m.time,m.id`,
      {...params,next:next.id,thread,time:anchor.time,anchor:anchor.id})
    const last=store.one('SELECT id FROM messages WHERE thread=? ORDER BY time DESC,id DESC LIMIT 1',next.id)
    // Les références copiées doivent viser les messages de la branche.
    const cited=store.all("SELECT id,meta FROM messages WHERE thread=? AND json_extract(meta,'$.refs') IS NOT NULL",next.id)
    if(cited.length){
      const before=store.all("SELECT id FROM messages WHERE thread=? AND (time,id)<=(?,?) AND role IN ('user','assistant') ORDER BY time,id",thread,anchor.time,anchor.id)
      const after=store.all('SELECT id FROM messages WHERE thread=? ORDER BY time,id',next.id)
      const map=new Map(before.map((m,i)=>[m.id,after[i]?.id]))
      for(const m of cited)store.run('UPDATE messages SET meta=? WHERE id=?',
        json({...m.meta,refs:m.meta.refs.map(r=>({...r,message:map.get(r.message)})).filter(r=>r.message)}),m.id)
    }
    store.run('UPDATE threads SET forkedFrom=?,manual=1 WHERE id=?',
      json({thread,message:anchor.id,title:from.title,name:owner.name,time:anchor.time,last:last.id,side:Boolean(side)}),next.id)
    if(side)store.draft(next.id,next.version,{text:'',files:[],refs:references(store,next.id,[{message:last.id,quote}])})
    return store.getThread(next.id)
  })
}

// Une conversation neuve démarre avec le dernier modèle choisi et les droits du projet.
export function startConversation(store,{project,label}) {
  const p=store.must('projects',project)
  return store.transaction(()=>{
    const a=store.agent(p.id,{name:freeName(store,p.id,'Nouvelle conversation'),kind:'auto',lifetime:'persistent',options:{}})
    store.run("UPDATE agents SET relation='new' WHERE id=?",a.id)
    // Rester visible : dans le dossier courant, sinon en tête de la colonne.
    if(label&&store.one('SELECT 1 FROM labels WHERE id=?',label))store.setAgentLabels({agents:[a.id],add:[label],manual:true})
    else store.run('UPDATE agents SET root_order=(SELECT COALESCE(MIN(root_order),10)-10 FROM agents) WHERE id=?',a.id)
    const f=store.newThread(a.id)
    const last=store.pref('lastChoice',null)
    if(last?.model)store.run('UPDATE threads SET options=? WHERE id=?',json(last),f.id)
    return store.getThread(f.id)
  })
}

// Une branche ou une conversation neuve prend le nom de sa première demande,
// sauf si elle a été renommée.
export function nameBranch(store,thread,text) {
  const f=store.getThread(thread),a=store.must('agents',f.agent)
  const title=oneLine(text).replace(/\p{Cc}/gu,'')
  if(!a.relation||a.manual_name_override||!title)return
  if(store.one("SELECT 1 FROM messages WHERE thread=? AND id>? AND role='user' LIMIT 1",thread,f.forkedFrom?.last||0))return
  const short=title.length>60?title.slice(0,60).replace(/\s+\S*$/u,'')+'…':title
  store.run('UPDATE agents SET name=? WHERE id=?',freeName(store,a.project,short),a.id)
}

export function branchContext(store,thread,budget=40000) {
  return recoveryContext(store,store.getThread(thread),budget,true).text
}

// Les appels et leur contenu restent dans le journal d'origine. Une reprise
// reçoit des faits agrégés sur les seuls tours dont elle reçoit du texte.
function evidence(store,thread,rows){
  const keys=[...new Set(rows.map(m=>m.job).filter(Boolean))]
  const counts={tools:0,failed:0,accepted:0,declined:0,incomplete:rows.some(m=>!m.job)}
  if(!keys.length)return counts
  const list=json(keys)
  const tools=store.one(`SELECT count(*) AS tools,count(*) FILTER (WHERE status='failed') AS failed
    FROM steps WHERE thread=? AND kind='tool' AND turn IN (SELECT value FROM json_each(?))`,thread,list)
  const decisions=store.one(`SELECT coalesce(sum(json_extract(details,'$.acceptedDecisions')),0) AS accepted,
      coalesce(sum(json_extract(details,'$.declinedDecisions')),0) AS declined,
      max(kind='mission' AND (coalesce(json_extract(details,'$.journalPartial'),0)
        OR coalesce(json_extract(details,'$.journalUnavailable'),0) OR json_extract(details,'$.next') IS NULL)) AS gaps
    FROM jobs WHERE thread=? AND key IN (SELECT value FROM json_each(?))`,thread,list)
  return {...tools,accepted:decisions.accepted,declined:decisions.declined,incomplete:counts.incomplete||Boolean(decisions.gaps)}
}

// Une ligne de plus permet de constater une omission sans compter le fil.
// Le masque traite le texte entier avant la sélection des derniers caractères.
export async function prepareLocalHistory(store,f,agent,mask){
  const limit=10
  const rows=store.contextHistory(f,agent.id,limit+1)
  const selected=rows.slice(-limit)
  const messages=[]
  let shortened=0
  for(const row of selected){
    const body=mask?(await mask(row.body)).text:row.body
    const content=localExcerpt(body)
    if(content!==body)shortened++
    messages.push({role:row.role,content})
  }
  const older=rows.length>limit
  const coverage=older||shortened?
    {messages:messages.length,older,shortened,...evidence(store,f.id,selected)}:undefined
  return {messages,coverage}
}

function excerpt(body,capacity){
  const bytes=Buffer.from(body)
  if(bytes.length<=capacity)return body
  const gap='\n…\n'
  const room=capacity-Buffer.byteLength(gap)
  let left=Math.floor(room*0.6),right=bytes.length-(room-left)
  while(left>0&&(bytes[left]&192)===128)left--
  while(right<bytes.length&&(bytes[right]&192)===128)right++
  return bytes.toString('utf8',0,left)+gap+bytes.toString('utf8',right)
}

export function recoveryContext(store,f,budget,copy=Boolean(f.forkedFrom)){
  budget=Math.min(40000,Math.floor(budget))
  if(!(budget>=400))return {text:'',noRoom:store.contextHistory(f,f.target,1,copy).length>0}
  const limit=copy?200:60
  const rows=store.contextHistory(f,f.target,limit+1,copy)
  if(!rows.length)return {text:''}
  const parts=[]
  let left=budget-320,shortened=0
  const cap=copy?left:Math.max(48,Math.floor(left/Math.min(4,rows.length))-18)
  for(const m of rows.slice(-limit).reverse()){
    const label=m.role==='user'?'Demande\n':'Réponse\n'
    const available=left-Buffer.byteLength(label)-2
    if(available<32||copy&&parts.length&&Buffer.byteLength(m.body)>available)break
    const body=m.selectedContext?'Extrait choisi pour cet agent\n'+m.selectedContext+'\n\n'+m.body:m.body
    const text=excerpt(body,Math.min(cap,available))
    if(text!==body)shortened++
    parts.unshift(label+text)
    left-=Buffer.byteLength(label+text)+2
  }
  const older=parts.length<rows.length
  const coverage={messages:parts.length,older,shortened,...evidence(store,f.id,rows.slice(-parts.length))}
  const {tools,failed,accepted,declined,incomplete}=coverage
  const notes=[]
  if(older)notes.push('Les échanges plus anciens ne sont pas recopiés ici.')
  if(shortened)notes.push('Extraits abrégés.')
  if(incomplete)notes.push('Journal incomplet.')
  if(tools)notes.push(`${tools} appels consignés, dont ${failed} en échec.`)
  if(accepted||declined)notes.push(`${accepted} accords et ${declined} refus confirmés.`)
  notes.push('Historique uniquement. Ne rien réexécuter et ne reprendre aucune autorisation.')
  const text=[notes.join(' '),...parts].join('\n\n')
  requireThat(Buffer.byteLength(text)<=budget,'Résumé trop long. Votre demande est conservée.')
  return {text,coverage}
}
