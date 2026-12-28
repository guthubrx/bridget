import { resolveStoredThread } from './silenio.mjs'
import { requireThat } from './store.mjs'
import { writable } from './custody.mjs'

const json=JSON.stringify
const refLimit=8
const quoteLimit=4000
const wholeLimit=12000
const oneLine=text=>String(text||'').replace(/\s+/gu,' ').trim()

// Une référence désigne une réponse entière ou un passage choisi. Le texte est
// relu dans le fil : l'interface ne fournit que le message et le passage.
export function references(store,thread,refs) {
  if(refs==null)return []
  requireThat(Array.isArray(refs)&&refs.length<=refLimit,'Choisissez jusqu’à huit références.')
  const seen=new Set()
  return refs.flatMap(ref=>{
    const id=Number(ref?.message)
    const m=Number.isSafeInteger(id)?store.one('SELECT id,role,body,time,meta FROM messages WHERE id=? AND thread=?',id,thread):null
    requireThat(m,'Le message désigné n’appartient plus à cette conversation.')
    const quote=typeof ref.quote==='string'?ref.quote.trim():''
    requireThat(quote.length<=quoteLimit,'Ce passage est trop long pour être cité. Raccourcissez la sélection.')
    const key=id+'\n'+quote
    if(seen.has(key))return []
    seen.add(key)
    const author=m.role==='user'?'Vous':store.one('SELECT name FROM agents WHERE id=?',m.meta?.target||store.getThread(thread).agent)?.name||'Agent'
    return [{message:id,quote,role:m.role,name:author,time:m.time,excerpt:oneLine(quote||m.body).slice(0,160)}]
  })
}

export function referenceText(store,refs) {
  return (refs||[]).map(ref=>{
    const m=store.one('SELECT body FROM messages WHERE id=?',ref.message)
    const source=ref.quote||m?.body||ref.excerpt
    const cut=source.length>wholeLimit
    const quoted=(cut?source.slice(0,wholeLimit):source).split('\n').map(l=>'> '+l).join('\n')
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
    // La branche garde le modèle et les droits de sa conversation d'origine.
    // Un fil de T3 n'en a pas ici : elle reprend alors ceux du projet.
    const options=contact?{}:{...owner.options,...from.options}
    if(side)options.access='read'
    const agent=store.agent(owner.project,{name:freeName(store,owner.project,owner.name.slice(0,150)+(side?' · question annexe':' · bifurcation')),
      kind:contact?'auto':owner.kind,groupId:owner.groupId,mandate:owner.mandate,options,lifetime:'persistent'})
    store.run('UPDATE agents SET parent=?,relation=? WHERE id=?',owner.id,side?'side':'fork',agent.id)
    if(!side)store.run(`INSERT INTO agent_labels(agent,label,source,sort_order)
      SELECT ?,label,'manual',sort_order FROM agent_labels WHERE agent=?`,agent.id,owner.id)
    const next=store.newThread(agent.id,from.title)
    // La question annexe ne reprend pas les étiquettes, mais copie le texte.
    const {effective}=resolveStoredThread(store,thread)
    if(effective.enabled){
      const {enabled,profile,mode,maskLocal,listMode,dictionaries,exceptions}=effective
      store.setSilenioScope('thread:'+next.id,{enabled,profile,mode,maskLocal,listMode,dictionaries,exceptions})
    }
    store.run(`INSERT INTO messages(thread,role,body,time,files,summary,meta)
      SELECT ?,role,body,time,files,summary,json_set(json_remove(meta,'$.turn','$.steps','$.status','$.sourceId','$.origin'),'$.copied',1) FROM messages
      WHERE thread=? AND (time,id)<=(?,?) AND role IN ('user','assistant') ORDER BY time,id`,next.id,thread,anchor.time,anchor.id)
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

// Le plus récent d'abord, borné en octets : le service refuse au-delà de 64 Kio.
export function branchContext(store,thread,budget=40000) {
  const parts=[]
  let left=budget,cut=false
  // Garder le reçu à l’écran, sans redonner une demande refusée à l’agent.
  const rows=store.all(`SELECT m.role,m.body FROM messages m
    WHERE m.thread=? AND m.role IN ('user','assistant') AND NOT EXISTS (
      SELECT 1 FROM jobs j WHERE j.key=m.job AND j.thread=m.thread AND j.phase='refused')
    ORDER BY m.time DESC,m.id DESC LIMIT 201`,thread)
  for(const m of rows.slice(0,200)){
    const text=(m.role==='user'?'Demande':'Réponse')+'\n'+m.body
    const size=Buffer.byteLength(text)+2
    if(size>left){
      // La réponse d'où part la branche doit rester présente, même longue.
      if(!parts.length)parts.unshift(Buffer.from(text).subarray(0,Math.max(0,left)).toString('utf8').replace(/\uFFFD+$/u,'')+'\n[suite non recopiée]')
      cut=true
      break
    }
    parts.unshift(text)
    left-=size
  }
  if(!cut)cut=rows.length>parts.length
  return (cut?'Les échanges plus anciens ne sont pas recopiés ici.\n\n':'')+parts.join('\n\n')
}
