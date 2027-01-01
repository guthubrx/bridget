import { updateRows } from './feed.mjs'
import { $,all,state as s,api,agent,project,esc,icon,go,register,toast,dialog,closeDialog,note,stamp,messageTime,
  duration,errorHtml,empty,waiting,fail } from './ui.mjs'
import { stations } from './client.mjs'
import {activeTurn,working} from './turn-states.mjs'
import { loadStory,storyGroups,storyParts } from './story.mjs'
import { readEnvelope,publicationNotice } from './envelope.mjs'
import { prose } from './prose.mjs'

const overview={queued:'Envoi · En file',running:'En cours',pending:'Envoi · En file',waiting:'Envoi · En file',preparing:'Envoi',starting:'Envoi',
  cancelled:'Terminé · Annulé',failed:'Bloqué · Échec',interrupted:'Bloqué · Travail interrompu',rolled_back:'Terminé · Annulé dans la source'}
const abnormalStatus=new Set(['cancelled','failed','interrupted','rolled_back'])
const kinds={thread_created:'Conversation créée',secret_request:'Demande de secret (contenu exclu)',command_execution:'Commande',file_change:'Fichier modifié',file_search:'Recherche de fichiers',dynamic_tool:'Outil',
  assistant_message:'Réflexion',reasoning:'Réflexion',thinking:'Réflexion',notification:'Notification',approval_request:'Autorisation',user_input_request:'Question',
  web_search:'Recherche web',handoff:'Passation',checkpoint:'État des fichiers',subagent:'Sous-agent',system_notice:'Information',
  todo_list:'Plan',error:'Erreur',compaction:'Contexte condensé',run_interrupt_request:'Demande d’arrêt',run_interrupt_result:'Arrêt',
  note:'Réflexion',file:'Fichier',tool:'Outil'}
const iconByKind={
  reasoning:'Brain',thinking:'Brain',assistant_message:'Brain',note:'Brain',
  command_execution:'SquareTerminal',file_change:'FilePenLine',file:'FileCode2',
  file_search:'Search',web_search:'Globe',subagent:'Bot',todo_list:'ListTodo',
  approval_request:'MessageCircleQuestion',user_input_request:'MessageCircleQuestion',
  error:'CircleAlert',dynamic_tool:'Wrench',tool:'Wrench'
}
export function stepIcon(kind,size=14){return icon(iconByKind[kind]||'Activity',size)}
export function ensureVisibleInFeed(el){
  if(!el?.isConnected)return
  const feed=el.closest('.feed')
  if(!feed)return
  requestAnimationFrame(()=>{
    if(!el.isConnected||!feed.isConnected)return
    const list=el.parentElement.closest('.stepList,.storyDetail')
    if(list&&el.open){
      const bounds=list.getBoundingClientRect(),row=el.getBoundingClientRect()
      if(row.bottom>bounds.bottom)list.scrollTop+=Math.max(0,Math.min(row.bottom-bounds.bottom,row.top-bounds.top))
    }
    const fr=feed.getBoundingClientRect(),er=el.getBoundingClientRect()
    const margin=18
    if(er.bottom>fr.bottom-margin){
      const delta=Math.min(er.bottom-(fr.bottom-margin),Math.max(0,er.top-(fr.top+12)))
      if(delta>0)feed.scrollTop+=delta
    }
  })
}
const captions={duration:'Durée',input:'Demande',output:'Sortie',exitCode:'Code de retour',fileName:'Fichier',diffStr:'Changements',
  changes:'Modifications',questions:'Questions',questionAnswer:'Réponse',failure:'Erreur',summary:'Synthèse',detail:'Détail',files:'Fichiers',
  prompt:'Demande',strategy:'Méthode',decision:'Décision',requestKind:'Type de demande',toolName:'Outil',results:'Résultats',plan:'Plan'}
const authors={user:'Vous',assistant:'Réponse',agent:'Message d’agent',integration:'Message automatique',event:'Activité'}
const byline=(m,notice=publicationNotice(m))=>notice?.title||authors[m.role]||'Message'
const pages=(off,next,size)=>'<div class="line end pager">'+
  (off?'<button type="button" class="bt small" data-page="'+Math.max(0,off-size)+'">'+icon('ChevronLeft')+'Précédents</button>':'')+
  (next!=null?'<button type="button" class="bt small" data-page="'+next+'">Suivants'+icon('ChevronRight')+'</button>':'')+'</div>'
function paginate(host,show){
  for(const el of all('[data-page]',host))el.onclick=()=>show(Number(el.dataset.page))
}

async function migrate(projectId,address){
  if(s.settingsOpen)s.settings.fermer()
  await go('save')
  const p=project(projectId)
  if(!p)throw Error('Choisissez le projet qui accueillera les conversations.')
  const d=dialog('Récupérer des conversations',
    '<div class="stack">'+note('Copie ponctuelle depuis T3 vers '+p.name+'. Les agents sont identifiés par leur adresse. Aucun message ne sera envoyé.')+
    (stations?'<div><button type="button" class="bt small outlined" id="openSync">'+icon('RefreshCw')+'Synchronisation de tous les projets</button></div>':'')+
    '<div class="line wrap archiveFilters">'+(address?'':'<input class="textBox grow" type="search" aria-label="Rechercher dans les archives" placeholder="Nom, groupe ou projet">')+
    '<select class="textBox" aria-label="Source des conversations"><option value="active">Agents</option><option value="archived">Archives</option>'+
    '<option value="children">Sous-agents</option><option value="oldChildren">Sous-agents archivés</option></select></div>'+
    '<div id="archiveRows" class="historyHits"></div><div class="line wrap away"><span class="note grow" role="status"></span>'+
    '<button type="button" id="recover" class="bt primary" disabled>Récupérer</button></div></div>','wide')
  const el=$('#archiveRows',d),field=$('input',d),mode=$('select',d),submit=$('#recover',d),summary=$('[role=status]',d)
  const picked=new Set()
  if(stations)$('#openSync',d).onclick=()=>{closeDialog();go('settings','sync')}
  let epoch=0,timer,total=0
  const filters=()=>({project:p.id,archived:['archived','oldChildren'].includes(mode.value),children:['children','oldChildren'].includes(mode.value)})
  const selection=()=>{
    summary.textContent=picked.size?picked.size+(picked.size>1?' conversations choisies':' conversation choisie'):
      total?total+(total>1?' conversations disponibles':' conversation disponible'):''
    submit.disabled=!picked.size||picked.size>100
  }
  async function show(offset=0){
    const token=++epoch
    el.innerHTML=waiting('Recherche des correspondances')
    try{
      const data=await api.archiveList({...filters(),query:field?.value||'',addresses:address?[address]:undefined,offset})
      if(token!==epoch||!d.isConnected)return
      if(!data.total&&address&&mode.value==='active'){
        mode.value='archived'
        return show()
      }
      total=data.total
      el.innerHTML=!total?empty('Aucun fil correspondant',address?'Consultez les archives ou les sous-agents. La recherche ne se fie jamais au nom.':'Vérifiez les filtres ou le nom du projet.'):
        data.rows.map((r,i)=>{
          const state=r.imported?'Compléter':r.existing?'Rattacher au contact':'Ajouter'
          const where=[r.group,r.root.split('/').pop(),r.forked?'Fil issu d’une bifurcation':'',stamp(r.updated)].filter(Boolean)
          const hint=r.root+(r.fetched?' · Dernière copie le '+stamp(r.fetched):'')
          return '<label class="hit archiveRow" data-tip="'+esc(hint)+'"><input type="checkbox" value="'+i+'" '+(picked.has(r.address)?'checked':'')+'>'+
            '<span class="grow"><strong>'+esc(r.title)+'</strong><small>'+esc(where.join(' · '))+'</small></span><small>'+state+'</small></label>'
        }).join('')+pages(offset,data.next,60)
      for(const check of all('input',el))check.onchange=()=>{
        picked[check.checked?'add':'delete'](data.rows[Number(check.value)].address)
        selection()
      }
      paginate(el,show)
      selection()
      el.scrollTop=0
    }catch(error){el.innerHTML=errorHtml(error)}
  }
  mode.onchange=()=>{picked.clear();selection();show()}
  if(field)field.oninput=()=>{
    ++epoch
    clearTimeout(timer)
    el.replaceChildren()
    timer=setTimeout(show,200)
  }
  submit.onclick=async()=>{
    if(!picked.size||submit.disabled)return
    const q={...filters(),addresses:[...picked]}
    ++epoch
    clearTimeout(timer)
    submit.disabled=mode.disabled=true
    if(field)field.disabled=true
    el.innerHTML=waiting('Lecture des conversations')
    const report=({detail:e})=>{
      if(e.type!=='migration')return
      const {title,current,total,done,count}=e.progress
      el.innerHTML='<strong>'+esc(title)+'</strong><progress value="'+current+'" max="'+total+'"></progress>'
      summary.textContent='Conversation '+(done+1)+' sur '+count
    }
    document.addEventListener('native',report)
    try{
      const result=await api.archiveImport(q)
      await go('refresh')
      if(!d.isConnected){toast('Récupération terminée.');return}
      const count=result.messages
      el.innerHTML='<strong>'+(count?count+(count>1?' messages ajoutés':' message ajouté'):'Aucun nouveau message')+'</strong>'+
        (result.missing?note('Pièces indisponibles dans la source · '+result.missing):'')+
        note('Vos brouillons et les échanges d’origine sont conservés.')
      summary.textContent=''
      submit.textContent='Ouvrir'
      submit.disabled=false
      submit.onclick=()=>go('open',result.threads[0].id).catch(fail)
    }catch(error){
      if(d.isConnected){
        el.innerHTML=errorHtml(error)+note('Les échanges déjà copiés sont conservés. Une nouvelle lecture complétera la même conversation.')
        submit.textContent='Continuer'
        submit.disabled=false
      }else fail(error)
    }finally{document.removeEventListener('native',report)}
  }
  await show()
}

function findMessages(){
  if(!s.f)return
  const id=s.f.id
  const d=dialog('Rechercher dans la conversation',
    '<div class="stack"><input class="textBox" type="search" placeholder="Rechercher une phrase" aria-label="Texte des messages">'+
    '<label class="check"><input type="checkbox" checked>Mes messages</label><div class="historyHits"></div></div>','wide')
  const field=$('[type=search]',d),toggle=$('[type=checkbox]',d),host=$('.historyHits',d)
  let timer,epoch=0
  async function show(offset=0){
    const token=++epoch
    const query=field.value.trim()
    if((!toggle.checked||query)&&query.length<3){host.innerHTML=note('Saisissez au moins trois caractères.');return}
    try{
      const data=await api.findMessages({id,query,humans:toggle.checked,offset})
      if(!d.isConnected||token!==epoch)return
      host.innerHTML=data.rows.length?data.rows.map((m,i)=>
        '<button class="hit" data-row="'+i+'">'+icon('MessageSquareText')+'<span class="grow"><strong>'+esc(m.snippet||'Pièce jointe')+
        '</strong><small>'+byline(m)+' · '+esc(stamp(m.time))+'</small></span>'+icon('ChevronRight')+'</button>').join('')+
        pages(offset,data.next,25):empty('Aucun message trouvé',toggle.checked?'Décochez « Mes messages » pour inclure les réponses et les notifications.':'Essayez un autre mot.')
      if(data.terminalIncomplete)host.insertAdjacentHTML('afterbegin',note('Recherche partielle. Le journal du terminal reste à vérifier.'))
      paginate(host,show)
      for(const b of all('[data-row]',host))b.onclick=async()=>{
        try{
          const {terminalSeq,id:around}=data.rows[Number(b.dataset.row)]
          if(terminalSeq){
            const contact=s.f?.agent
            if(s.f?.id!==id)return
            const page=await api.subagents({id:s.f.project,contact,threadId:id,compact:true,aroundSeq:terminalSeq})
            if(!d.isConnected||token!==epoch||s.f?.id!==id||s.f.agent!==contact)return
            const panel=all('.contactHistory').find(el=>el.dataset.contact===contact&&el.getClientRects().length)
            if(!panel||!page.events?.some(e=>e.seq===terminalSeq))throw Error('Ce passage n’est plus disponible. Actualisez le fil.')
            closeDialog()
            panel.dispatchEvent(new CustomEvent('terminal-search',{detail:{page,seq:terminalSeq}}))
            return
          }
          const page=await api.thread({id,around})
          if(!d.isConnected||token!==epoch||s.f?.id!==id)return
          closeDialog()
          Object.assign(s.f,{messages:page.messages,jobs:page.jobs,hasOlder:page.hasOlder,hasNewer:page.hasNewer})
          await go('showPassage',around)
        }catch(error){fail(error)}
      }
      host.scrollTop=0
    }catch(e){if(token===epoch)host.innerHTML=errorHtml(e)}
  }
  field.oninput=()=>{
    ++epoch
    clearTimeout(timer)
    host.replaceChildren()
    toggle.checked=!field.value
    timer=setTimeout(show,200)
  }
  toggle.onchange=()=>{clearTimeout(timer);show()}
  field.focus()
  show()
}

export function priorActivity(m,openStates,notice){
  if(m.meta.continues)return m.meta.story?.length?
    '<div class="liveActivity" data-live-story="'+m.id+'"><div class="story"></div></div>':''
  if(!m.meta.steps&&!activeTurn(m.meta.status))return ''
  const {started,ended,status}=m.meta
  const key='journal-'+m.id
  const openAttr=openStates?.has(key)?' open':''
  const hint='Déplier les messages d’avancement et les opérations publiées. Les heures proviennent de l’historique conservé. Aucune commande ne sera relancée.'
  if(activeTurn(status)&&!ended){
    const running=working(status)&&!['starting','preparing'].includes(status)
    const elapsed=notice&&!running?'Envoi · Notification':overview[status]||'En cours'
    const clock=running&&started?' data-since="'+Number(started)+'" data-since-prefix="En cours · "':''
    return '<div class="liveActivity" data-live-story="'+m.id+'"><div class="story"></div>'+
      '<div class="liveHead"><span'+clock+'>'+esc(elapsed)+'</span><i></i><time>'+esc(stamp(started))+'</time></div></div>'
  }
  const text=abnormalStatus.has(status)?overview[status]+(ended&&started&&ended>=started?' · '+duration(ended-started):''):
    ended&&started&&ended>=started?'Travail effectué en '+duration(ended-started):
    overview[status]||'Voir le travail'
  return '<details class="activity" data-journal="'+m.id+'" data-collapse="'+key+'"'+openAttr+'><summary data-tip="'+hint+'">'+icon('ChevronRight',14)+
    '<span>'+esc(text)+'</span><i></i><time>'+esc(stamp(ended||started))+'</time></summary><div class="activityBody"></div></details>'
}
const preview=text=>String(text||'').replace(/[*_`#>]+/g,'').replace(/\s+/g,' ').trim().slice(0,150)
export function otherMessage(m,files,openStates){
  const e=readEnvelope(m.body),notice=publicationNotice(m),work=priorActivity(m,openStates,notice)
  if(m.role==='event')return '<section class="autoMessage" data-message="'+m.id+'">'+work+'</section>'
  const mark=e?.type==='notice'&&!e.text?icon('CircleCheck',15):e?'<img class="cardLogo" src="vendor/bridget-logo.svg" alt="">':icon('MessageSquareText',15)
  const title=e?.title||byline(m,notice),text=e?e.text:m.body
  const line=e?.type==='thread'?'':notice?.summary||preview(text)
  const row=mark+'<b>'+esc(title)+'</b><span>'+esc(line)+'</span>'+(e?.kind?'<em>'+esc(e.kind)+'</em>':'')
  const when=messageTime(m.time)
  // Rien à déplier : une simple ligne, sans flèche trompeuse.
  if(!text.trim()&&!files)return '<section class="autoMessage bridgeCard" data-message="'+m.id+'"><div class="cardLine">'+row+when+'</div>'+work+'</section>'
  const key='card-'+m.id
  const body=e?.members?e.members.map((v,i)=>'<details class="cardMember" data-collapse="'+key+'-'+i+'"'+(openStates?.has(key+'-'+i)?' open':'')+'><summary><b>'+esc(v.title)+'</b><span>'+esc(preview(v.text))+'</span>'+icon('ChevronRight',13)+
    '</summary><div class="gk-prose" data-gk-prose="true">'+prose(v.text)+'</div></details>').join(''):'<div class="gk-prose" data-gk-prose="true">'+prose(text)+'</div>'
  return '<section class="autoMessage bridgeCard" data-message="'+m.id+'"><details data-collapse="'+key+'"'+(openStates?.has(key)?' open':'')+'><summary class="cardLine">'+row+when+icon('ChevronRight',14)+
    '</summary><div class="cardBody">'+body+files+'</div></details>'+work+'</section>'
}
export function sourceNotice(m){
  if(!abnormalStatus.has(m.meta.status))return ''
  const label=overview[m.meta.status]
  return label?'<small class="sourceStatus">'+esc(label)+'</small>':''
}
async function showStep(details,id,event){
  const host=$('.stepText',details)
  const {readStep}=await import('./step-reader.mjs')
  readStep(details,host,offset=>api.stepDetail({id,event,offset}),captions)
  ensureVisibleInFeed(details)
}
// Le fil peut remplacer toute la réponse courante, y compris au dernier
// événement. Conserver le lecteur de ce tour avec ses sorties déjà ouvertes.
const readers=new WeakMap()
const stepBoxes=host=>all('[data-record],.storyOps',host)
const stepKey=box=>box.dataset.record?box.dataset.record+':'+(box.dataset.from??'all'):box.dataset.collapse
export function rememberSteps(host){
  const boxes=new Map()
  for(const box of stepBoxes(host)){
    const list=$('.activityBody,.storyDetail',box)
    if(!box.open&&!box.dataset.record&&!readers.get(list)?.offset)continue
    boxes.set(stepKey(box),{list,open:box.open,top:box.open?list.scrollTop:0,end:box.open&&remaining(list)<3,live:!!box.closest('.liveActivity')})
  }
  return {root:$('.transcript',host),boxes}
}
function restoreSteps(host,reading,openStates){
  if(!reading?.boxes.size||reading.root!==$('.transcript',host))return
  for(const box of stepBoxes(host)){
    const old=reading.boxes.get(stepKey(box))
    const list=$('.activityBody,.storyDetail',box)
    if(!old||list===old.list)continue
    if(old.live&&old.open){
      const parent=box.parentElement.closest('details.activity')
      if(parent){
        openStates?.add(parent.dataset.collapse)
        parent.open=true
      }
    }
    box.open=old.open
    if(readers.has(old.list)){
      list.replaceWith(old.list)
      if(old.open)old.list.scrollTop=old.top
    }else if(old.open)list.scrollTop=old.end?list.scrollHeight:old.top
  }
}
function stepRow(r){
  const label=kinds[r.kind]||'Opération'
  const state=abnormalStatus.has(r.status)&&overview[r.status]?' · '+overview[r.status]:''
  return '<details class="archivedStep" data-event="'+esc(r.id)+'"><summary data-tip="Afficher le détail conservé. Cette lecture ne relance rien.">'+
    icon('ChevronRight',13)+stepIcon(r.kind,13)+'<b>'+esc(label+state)+'</b><span>'+esc(r.label)+'</span><time>'+timeLabel(r.time)+'</time></summary><div class="stepText"></div></details>'
}
function wireList(box,id,turn){
  const host=$('.activityBody,.storyDetail',box)
  const total=Number(box.dataset.total)
  let reader=readers.get(host)
  if(!reader){
    reader={offset:0,more:true}
    readers.set(host,reader)
    host.classList.add('stepList')
    host.onscroll=()=>{
      if(reader.more&&remaining(host)<100)loadSteps(host,id,turn,reader)
    }
    host.addEventListener('toggle',({target:entry})=>{
      if(!entry.matches('.archivedStep'))return
      if(!entry.open){$('.stepText',entry).replaceChildren();return}
      if(!$('.stepText',entry).childElementCount)showStep(entry,id,Number(entry.dataset.event))
      else ensureVisibleInFeed(entry)
    },true)
  }
  // La conclusion peut enlever les dernières notes reprises dans la réponse.
  if(total<reader.offset){
    for(const entry of all('.archivedStep',host).slice(total))entry.remove()
    reader.offset=total
    reader.more=false
  }
  const changed=reader.last!==box.dataset.to
  reader.last=box.dataset.to
  reader.total=total
  const refresh=()=>{
    if(!box.open)return
    if(!reader.offset||(!reader.more&&(changed||total>reader.offset)))loadSteps(host,id,turn,reader)
  }
  let visible=box.open
  box.ontoggle=()=>{
    if(box.open&&!visible){refresh();ensureVisibleInFeed(box)}
    visible=box.open
  }
  refresh()
}
const remaining=host=>host.scrollHeight-host.clientHeight-host.scrollTop
async function loadSteps(host,id,turn,reader){
  const box=host.parentElement
  if(reader.loading||!box.open)return
  reader.loading=true
  const {offset,last,total}=reader
  const range=last==null?{}:{first:Number(box.dataset.from),last:Number(last)}
  const follow=offset>0&&!reader.more&&remaining(host)<3
  if(!offset)host.innerHTML=waiting('Lecture des étapes')
  $('.stepRetry',host)?.remove()
  try{
    const data=await api.steps({id,turn,offset,...range})
    if(!host.isConnected)return
    if(!offset)host.replaceChildren()
    const atEnd=follow&&remaining(host)<3
    const rows=Number.isFinite(reader.total)?data.rows.slice(0,Math.max(0,reader.total-offset)):data.rows
    host.insertAdjacentHTML('beforeend',rows.map(stepRow).join(''))
    reader.offset=offset+rows.length
    reader.more=data.next!=null&&rows.length===data.rows.length
    if(atEnd)host.scrollTop=host.scrollHeight
    if(!offset&&host.parentElement.open)ensureVisibleInFeed(host.parentElement.closest('.liveActivity')||host.parentElement)
  }catch(error){
    if(!offset)host.replaceChildren()
    host.insertAdjacentHTML('beforeend','<div class="stepRetry">'+errorHtml(error)+'<button type="button" class="bt small outlined">Réessayer la lecture</button></div>')
    $('.stepRetry button',host).onclick=()=>loadSteps(host,id,turn,reader)
    return
  }finally{reader.loading=false}
  // Une mise à jour peut avoir précédé la fin de la lecture réseau.
  if(!reader.more&&(last!==reader.last||total<reader.total&&reader.offset<reader.total))loadSteps(host,id,turn,reader)
}
const timeLabel=ts=>ts?new Date(ts).toLocaleTimeString('fr-FR'):''
function wireGroups(host,id,turn){
  for(const box of storyGroups(host))wireList(box,id,turn)
}
export function wiredSteps(host,f,{reading,openStates,afterStory,voice}={}){
  const groups=[]
  for(const live of all('[data-live-story]',host)){
    const m=f.messages.find(v=>v.id===Number(live.dataset.liveStory))
    if(!m)continue
    updateRows($('.story',live),storyParts(m.meta.story||[],{key:'t'+m.id,live:!m.meta.continues&&working(m.meta.status),openStates,voice}))
    const timer=$('[data-since]',live)
    if(timer)timer.textContent=timer.dataset.sincePrefix+duration(Math.max(0,Date.now()-Number(timer.dataset.since)))
    if(m.meta.turn)groups.push([live,m.meta.turn])
  }
  restoreSteps(host,reading,openStates)
  for(const [live,turn] of groups)wireGroups(live,f.id,turn)
  for(const box of all('[data-journal],[data-record]',host)){
    const row=f.messages.find(m=>m.id===Number(box.dataset.journal))
    const turn=box.dataset.record||row?.meta?.turn
    if(box.dataset.record){wireList(box,f.id,turn);continue}
    const load=()=>{
      const body=$('.activityBody',box)
      if(!turn||body.childElementCount)return
      loadStory(body,f.id,turn,{key:'t'+row.id,openStates,wire:part=>{wireGroups(part,f.id,turn);afterStory?.(part);ensureVisibleInFeed(box)}})
    }
    box.ontoggle=()=>{
      if(box.open){
        if(!$('.activityBody',box).childElementCount)load()
        else ensureVisibleInFeed(box)
      }
    }
    if(box.open)load()
  }
}
export function startHistory(){
  register({findMessages,archiveList:id=>migrate(id),agentArchive:id=>migrate(agent(id).project,agent(id).address),
    latestMessages:()=>go('reload',{end:true})})
}
