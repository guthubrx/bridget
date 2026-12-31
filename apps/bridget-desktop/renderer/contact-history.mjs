function append(target,entries,terminal){
  for(const e of entries){
    const last=target.at(-1)
    if(e.kind==='text'&&last?.kind==='text'||terminal&&e.fragment&&last?.fragment)last.text+=e.text
    else target.push({...e})
  }
}
// Le Bureau garde le nœud en mémoire entre deux visites du fil.
// Relancer son suivi au retour sans créer de seconde boucle.
const mounted=new WeakMap()
const sources=new Map(),reads=new Map()
function readOnce(api,source,q){
  const key=JSON.stringify([source,q])
  if(!reads.has(key))reads.set(key,api.subagents(q).finally(()=>reads.delete(key)))
  return reads.get(key)
}
// Un seul temporisateur par fil visible. Les panneaux ont chacun leur défilement.
function subscribe(key,reader){
  let group=sources.get(key)
  if(!group){
    group={readers:new Set()}
    sources.set(key,group)
    const tick=()=>{
      for(const r of group.readers)if(!r.visible())group.readers.delete(r)
      if(!group.readers.size){sources.delete(key);return}
      if(!document.hidden)for(const r of group.readers)r.refresh()
      group.timer=setTimeout(tick,2500)
    }
    group.timer=setTimeout(tick,2500)
  }
  group.readers.add(reader)
}
const marks=new Map()

export function mountContactHistory(panel,a,empty,valid,tools){
  const {terminalCache,post,api,esc,button,avatar,note,userProse,messageTime,displayMachine,wirePublic,publishedSteps,liveDuration}=tools
  const question=(text,time)=>'<div class="mine"><div class="mineText" dir="auto">'+userProse(text)+'</div>'+messageTime(time)+'</div>'

  if(!panel)return
  const resume=mounted.get(panel)
  if(resume)return resume()
  const station=post()?.id,source=JSON.stringify([station,a.project,a.id,a.address])
  const query={id:a.project,contact:a.id,compact:true}
  const read=q=>readOnce(api,source,q)
  let away=marks.get(source),marker,lastState,lastTitle
  const body=panel.querySelector('.contactBody')
  let pending=false,loaded=false,failures=0,savedAt=0
  const current=()=>panel.isConnected&&station===post()?.id&&valid()&&panel.dataset.contact===a.id
  const again=()=>{
    const b=document.createElement('button')
    b.type='button'
    b.className='bt outlined small'
    b.textContent='Actualiser l’historique'
    b.onclick=()=>load()
    body.append(b)
  }
  let follow,activity,events=[],partial=false,latest,previous,readingPast=false
  const earlier=document.createElement('button')
  earlier.type='button'
  earlier.className='bt outlined small contactEarlier'
  earlier.onclick=()=>loadEarlier()
  function previousButton(failed=false){
    earlier.disabled=readingPast
    earlier.textContent=failed?'Réessayer les échanges précédents':readingPast?'Lecture des échanges précédents…':'Échanges précédents'
    if(!previous)earlier.remove()
    else if(!earlier.isConnected)body.querySelector('.historyOrigin')?.after(earlier)
  }
  const observer=new IntersectionObserver(entries=>{
    if(!panel.isConnected){observer.disconnect();return}
    if(entries.some(entry=>entry.isIntersecting))resumeReading()
  })
  observer.observe(panel)
  const reader={
    visible:()=>{
      const shown=current()&&panel.open&&panel.getClientRects().length>0
      if(!panel.isConnected)observer.disconnect()
      if(!shown||document.hidden)away=follow?.from
      return shown
    },
    refresh:()=>{if(follow&&!pending)load('follow')}
  }
  function schedule(){
    if(current()&&panel.open&&follow&&!pending)subscribe(source,reader)
  }
  function replace(host,html){
    const keep=new Map([...host.querySelectorAll('details[open][data-public-ref]')].map(d=>[d.dataset.publicRef,d]))
    const positions=new Map([...host.querySelectorAll('.storyOps[open]')].map(d=>[d.dataset.collapse,d.querySelector('.storyDetail')?.scrollTop]))
    const focus=document.activeElement
    const tpl=document.createElement('template')
    tpl.innerHTML=html
    for(const d of tpl.content.querySelectorAll('details[data-public-ref]')){
      const old=keep.get(d.dataset.publicRef)
      if(old)d.replaceWith(old)
    }
    host.replaceChildren(tpl.content)
    for(const d of host.querySelectorAll('.storyOps[open]')){
      const list=d.querySelector('.storyDetail')
      if(list)list.scrollTop=positions.get(d.dataset.collapse)||0
    }
    if(host.contains(focus))focus.focus({preventScroll:true})
    wirePublic(host,query,read)
  }
  function render(page){
    const feed=panel.closest('.feed')
    const height=feed?.scrollHeight,atEnd=feed&&height-feed.clientHeight-feed.scrollTop<48
    const origin=page.closed===true?'Mission terminée':page.closed===false?'Mission en cours':'Échanges du terminal'
    const header='<div class="historyOrigin">'+esc(origin+(page.machine?' · '+displayMachine(page.machine):'')+' · Lecture seule')+'</div>'
    if(page.live&&!latest){
      latest=document.createElement('div')
      latest.className='terminalTurn'
      body.innerHTML=header
      body.append(latest)
      previous=page.earlier
      previousButton()
    }
    const blocks=page.live?[]:[header]
    if(page.question)blocks.push(question(page.question,page.questionTime))
    const host=page.live?latest:body
    const story=transcript(host,events,a.id+'-history',page.live)
    lastState=page.state
    lastTitle=page.activity
    activity=page.activity||({starting:'Démarrage…',catchingUp:'Mise à jour…',working:'En cours',waiting:'En attente'})[page.state]
    const clock=page.started?'<time data-since="'+Number(page.started)+'" data-compact>'+liveDuration(Math.max(0,Date.now()-page.started))+'</time>':''
    const now=activity?'<div class="storyNow" role="status"><i></i><span>'+esc(activity)+'</span>'+clock+'</div>':''
    replace(host,blocks.join('')+story+now+(!story&&!now&&!page.question?note('Aucun échange publié pour le moment.'):'')+
      (partial?note('Certaines étapes du journal ne sont pas disponibles.'):'') )
    if(atEnd&&page.live&&!readingPast)feed.scrollTop=feed.scrollHeight
    loaded=true
    if(!follow)again()
  }
  function transcript(host,rows,key,terminal=true){
    const openStates=new Set(Array.from(host.querySelectorAll('details[open][data-collapse]'),e=>e.dataset.collapse))
    const blocks=[]
    let group=[]
    function flush(){
      if(group.length)blocks.push(publishedSteps(group,{key:key+'-'+blocks.length,openStates,terminal}))
      group=[]
    }
    for(const event of rows){
      if(event===marker){flush();blocks.push('<div class="terminalReturn">Depuis ton départ</div>')}
      if(event.type==='question'){flush();blocks.push(question(event.text,event.time))}
      else group.push(event)
    }
    flush()
    return blocks.join('')
  }
  // Une seule question antérieure à la fois. Montrer sa première page
  // immédiatement, sans suspendre le suivi du tour en cours.
  async function loadEarlier(){
    if(!previous||readingPast||!current())return
    const host=document.createElement('div'),rows=[],key=previous
    let cursor=previous,from=1,prior,missing=false,failed=false
    host.className='terminalTurn'
    readingPast=true
    previousButton()
    earlier.after(host)
    try{
      for(;;){
        const page=await read({...query,cursor,from})
        if(!current()||!panel.open||!host.isConnected){host.remove();return}
        if(page.unavailable||page.live||!Array.isArray(page.events)||
          page.more&&(!page.cursor||!Number.isSafeInteger(page.next)||page.next<=from))throw Error()
        if(from===1)prior=page.earlier
        append(rows,page.events,true)
        missing||=page.partial
        if(page.events.length||!page.more)replace(host,transcript(host,rows,key)+
          (missing?note('Certaines étapes du journal ne sont pas disponibles.'):'') )
        if(!page.more)break
        cursor=page.cursor
        from=page.next
      }
      previous=prior
    }catch{
      host.remove()
      failed=true
    }finally{
      readingPast=false
      if(current())previousButton(failed)
    }
  }
  function disconnected(){
    away=follow.from
    const title=latest?.querySelector('.storyNow')
    if(title)title.textContent='Reconnexion…'
    lastState=null
  }
  async function load(mode='initial'){
    if(pending||!current()||!panel.open||!panel.getClientRects().length)return
    if(mode==='follow'&&document.hidden)return schedule()
    // Une coupure du navigateur ne périme pas le curseur du poste.
    // Ne consommer aucun essai tant que la liaison est indisponible.
    if(mode==='follow'&&follow&&!navigator.onLine){
      disconnected()
      return
    }
    pending=true
    let cursor=mode==='follow'?follow:null
    const reconnect=mode==='follow'&&failures>=2
    if(reconnect)cursor=null
    if(!cursor&&!reconnect){
      body.innerHTML='<p role="status">Lecture de l’historique…</p>'
      events=[];partial=false;follow=previous=latest=null;failures=0;savedAt=0
    }
    let page,saved
    try{
      if(!cursor&&terminalCache){
        saved=await terminalCache.read(source)
        if(!current()||!panel.open)return
        if(saved)cursor={cursor:saved.cursor,from:saved.from}
      }
      do{
        try{
          page=await read({...query,...cursor})
        }catch(error){
          // Un redémarrage du service peut avoir invalidé le repère.
          if(!saved||!current()||!panel.open||!navigator.onLine)throw error
          void terminalCache.clear(source)
          saved=null
          cursor=null
          page=await read(query)
        }
        if(!current()||!panel.open)return
        if(page.unavailable){
          void terminalCache?.clear(source)
          follow=null
          body.innerHTML=empty?'<div class="emptyHome">'+avatar(a)+'<h1>'+esc(a.name)+'</h1>'+
            '<p>Aucun échange accessible dans ce projet. Vérifiez le dossier de la session.</p>'+
            button('findTerminal','Search','Retrouver cet agent','Vérifier le poste et le projet.','outlined',a.address)+'</div>':
            note('Aucun historique accessible pour cette fiche dans ce projet.')
          loaded=true
          again()
          return
        }
        if(reconnect&&!cursor){
          savedAt=0
          events=[];partial=false;follow=previous=latest=null;loaded=false
        }
        if(!Array.isArray(page.events)||(page.live||page.more)&&(!page.cursor||!Number.isSafeInteger(page.next)))throw Error()
        if(saved){
          if(!page.live||page.next<saved.from)throw Error()
          events=saved.events
          partial=saved.partial
          page={...page,earlier:saved.earlier}
          if(!saved.more)away=saved.from
          latest=null
          loaded=false
          savedAt=saved.from
          saved=null
        }
        failures=0
        cursor={cursor:page.cursor,from:page.next}
        const oldLength=events.length
        append(events,page.events,page.live)
        if(page.live){
          if(away&&events.length>oldLength){
            marker=events.slice(oldLength).find(e=>e.seq>=away)
            if(marker)away=null
          }
          marks.set(source,page.next)
          if(marks.size>256)marks.delete(marks.keys().next().value)
        }
        partial||=page.partial||page.events.some(e=>e.partial)
        if(page.live){
          follow=cursor
          // Point de reprise pendant le rattrapage, puis une seule écriture
          // par changement. Aucun résultat de commande ou média ouvert.
          if(terminalCache&&page.next!==savedAt){
            savedAt=page.next
            void terminalCache.save(source,{...cursor,events,partial,more:page.more,earlier:page.earlier||previous})
          }
          if(!loaded||mode==='initial'||page.events.length||page.state!==lastState||page.activity!==lastTitle)render(page)
        }else if(page.more&&!body.querySelector('.contactProgress')){
          body.innerHTML=(page.question?question(page.question,page.questionTime):'')+
            '<p class="contactProgress" role="status">Lecture des étapes suivantes…</p>'+
            (page.answer?publishedSteps([{type:'note',text:page.answer,time:page.answerTime}],{key:a.id+'-final'}):'')
        }
        if(!panel.open){if(!page.live)loaded=false;return}
      }while(page.more)
      if(!page.live){
        if(page.answer&&events.at(-1)?.text?.trim()!==page.answer.trim())events.push({type:'note',text:page.answer,time:page.answerTime})
        render(page)
      }
    }catch{
      // Lors d'une bascule du service, réessayer la lecture seule puis
      // redemander une page autorisée si le repère précédent a expiré.
      if(follow&&current()&&(!navigator.onLine||!reconnect&&++failures<=2)){
        disconnected()
        return
      }
      follow=null
      if(current()){
        if(reconnect){events=[];latest=null;body.replaceChildren()}
        const msg=note('Lecture interrompue. Les échanges directs restent disponibles.')
        const progress=body.querySelector('.contactProgress')
        if(progress)progress.outerHTML=msg
        else if(events.length)body.insertAdjacentHTML('beforeend',msg)
        else body.innerHTML=msg
        again()
      }
    }finally{
      pending=false
      schedule()
    }
  }
  function resumeReading(){
    if(!current()||!panel.open||pending)return
    if(previous&&!readingPast&&earlier.disabled)previousButton()
    if(!loaded)load()
    else if(follow)schedule()
  }
  mounted.set(panel,resumeReading)
  panel.ontoggle=()=>{
    if(panel.open)resumeReading()
    else away=follow?.from
  }
  resumeReading()
}

// Les branches sont celles déjà vérifiées pour le parent par le service.
// Le nom est purement visuel. Seule la clé de mission choisit le destinataire.
export function mountBranches(host,a,rows,tools){
  const {api,esc,button,wirePublic,publishedSteps,userProse,duration,post}=tools
  const station=post()?.id
  const signature=JSON.stringify(rows.map(r=>[r.id,r.key,r.phase,r.name,r.ended]))
  if(host.signature===signature&&host.childElementCount)return
  host.signature=signature
  const active=()=>host.isConnected&&host.signature===signature&&station===post()?.id
  const start=Math.min(...rows.map(r=>r.started).filter(Number.isFinite))
  const end=Math.max(...rows.map(r=>Number.isFinite(r.ended)?r.ended:r.phase==='working'?Date.now():0))
  const list=document.createElement('details')
  list.open=host.firstElementChild?.open||false
  list.className='branchList'
  const title=document.createElement('summary')
  title.textContent=rows.length+(rows.length===1?' sous-agent':' sous-agents')
  list.append(title)
  const status={accepted:'En attente',working:'En cours',finished:'Terminé',failed:'Échec',paused:'En pause',cancelled:'Annulé'}
  for(const row of rows){
    const ref=row.key?'job:'+row.key:'child:'+a.id+':'+row.id
    const query={id:a.project,parent:a.id,compact:true,...(row.key?{job:row.key}:{mission:row.id})}
    const elapsed=Number.isFinite(row.ended)?row.ended:row.phase==='working'?Date.now():null
    const box=document.createElement('details')
    const summary=document.createElement('summary')
    const name=row.name||row.question||'Mission'
    summary.textContent=name+' · '+(status[row.phase]||'État inconnu')
    if(elapsed&&Number.isFinite(row.started)&&elapsed>=row.started&&end>start){
      const bar=document.createElement('i')
      bar.setAttribute('aria-label','Durée de la mission')
      bar.style.marginInlineStart=(100*(row.started-start)/(end-start))+'%'
      bar.style.width=(100*(elapsed-row.started)/(end-start))+'%'
      summary.append(' · '+duration(elapsed-row.started),bar)
    }
    const feed=document.createElement('div')
    const action=document.createElement('div')
    action.innerHTML=button('tileChild','PanelsTopLeft','Ouvrir à côté','Afficher cette session dans une autre tuile.','small outlined',ref)
    box.append(summary,action,feed)
    list.append(box)
    let ticket=0
    box.ontoggle=async()=>{
      const generation=++ticket
      feed.replaceChildren()
      if(!box.open)return
      let from
      const valid=()=>active()&&box.open&&generation===ticket
      const next=async()=>{
        const more=document.createElement('button')
        more.type='button'
        more.className='bt outlined small'
        more.textContent='Lecture…'
        more.disabled=true
        feed.append(more)
        try{
          const page=await readOnce(api,station,{...query,from})
          if(!valid())return
          more.remove()
          if(!from&&page.question)feed.insertAdjacentHTML('beforeend','<div class="mine">'+userProse(page.question)+'</div>')
          feed.insertAdjacentHTML('beforeend',publishedSteps(page.events||[],{key:ref+'-'+(from||0)}))
          wirePublic(feed,query,q=>readOnce(api,station,q))
          if(page.more&&page.next>(from||0)){
            from=page.next
            more.textContent='Lire la suite'
            more.disabled=false
            more.onclick=()=>{more.remove();next()}
            feed.append(more)
          }else if(page.answer&&page.events?.at(-1)?.text!==page.answer){
            feed.insertAdjacentHTML('beforeend','<p>'+esc(page.answer)+'</p>')
          }else if(!feed.childNodes.length)feed.textContent='Aucun échange publié pour le moment.'
        }catch{if(valid())feed.textContent='Mission indisponible.'}
      }
      await next()
    }
  }
  host.replaceChildren(list)
}
