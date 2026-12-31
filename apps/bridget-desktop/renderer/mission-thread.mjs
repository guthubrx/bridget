import {state as s,api,agent,project,enabled,button,go,done,esc,waiting,note,fail,messageTime} from './ui.mjs'
import {wirePublic} from './story.mjs'
import {publishedSteps} from './story.mjs'
import {userProse} from './prose.mjs'

export async function openMission(key){
  const [kind,ref,id]=key.split(':')
  const job=kind==='job'&&[...s.jobs,...s.recent].find(j=>j.key===ref&&j.kind==='delegate')
  const parent=agent(job?job.owner:ref),p=project(parent?.project)
  const row=job||s.children.get(p?.id)?.find(r=>r.agent===ref&&r.id===id)
  if(!row||!p||!enabled('bridget',p))throw Error('Actualisez la liste des missions du projet.')
  const query={id:p.id,parent:parent.id,...(job?{job:ref}:{mission:id})}
  const mission={key,query,name:row.name||row.question||'Mission',owner:row.by||parent.name}
  await go('destination','mission',{mission})
}

export async function drawMission({area,put,active,more},verdicts){
  const m=s.mission
  const valid=()=>active()&&s.mission===m
  if(!m.data)put(waiting('Lecture de la mission…'))
  const from=more?m.data?.next:undefined
  let data=await api.subagents({...m.query,from,compact:true})
  if(!valid())return
  const pending=data.phase==='accepted'&&!m.query.job
  const write=data.dialogue?button('missionDialogue','MessagesSquare','Poursuivre la discussion',
    'Retrouver la question et la réponse dans un fil indépendant, sans relancer la mission ni reprendre ses droits.','small outlined',m.key):
    pending||done(data)?'':button('openDirect','MessageSquareText','Écrire en direct','Ouvrir un échange séparé avec le sous-agent.','small outlined',m.key)
  const intro='<div class="line wrap"><span class="ovQuiet">Mission confiée par '+esc(m.owner)+'</span><span class="gap"></span>'+write+'</div>'
  if(!Array.isArray(data?.events)){
    put('<div class="transcript">'+intro+note('Ce poste ne fournit pas encore le journal de mission. Vous pouvez ouvrir un échange direct.')+'</div>')
    return
  }
  if(pending&&m.data){
    // Pendant une reprise, conserver le journal déjà affiché de cette mission.
    data={...m.data,phase:data.phase,more:false}
  }else if(data.closed&&!data.archived&&m.data){
    // Garder uniquement les passages déjà lus dans cette vue de la même mission.
    data={...m.data,closed:true,phase:data.phase,more:false}
  }else if(from&&m.data){
    data.partial||=m.data.partial
    data.events=m.data.events.concat(data.events)
    if(data.more&&data.next<m.data.recent?.from)data.recent=m.data.recent
  }
  if(data.archived&&!data.events.length&&!from&&m.data?.events.length){
    data.events=m.data.events
    data.recent=m.data.recent
    data.partial=true
  }
  m.data=data
  const row=s.children.get(m.query.id)?.find(r=>r.id===m.query.mission&&r.agent===m.query.parent)
  if(row&&row.phase!==data.phase){
    row.phase=data.phase
    row.ended=done(data)
    await go('refreshNav')
    if(!valid())return
  }
  const question=data.question?'<div class="mine"><div class="mineText" dir="auto">'+userProse(data.question)+'</div>'+messageTime(data.questionTime)+'</div>':''
  const extra=data.more?button('moreMission','List',data.recent?'Afficher les étapes intermédiaires':'Lire la suite','Charger les étapes suivantes de cette mission.','outlined small'):''
  const steps=(events,part)=>{
    let html='',group=[]
    const flush=()=>{html+=publishedSteps(group,{key:m.key+'-'+part+'-'+group[0]?.seq});group=[]}
    for(const event of events){
      if(event.type!=='question'){group.push(event);continue}
      flush()
      html+='<div class="mine"><div class="mineText" dir="auto">'+userProse(event.text)+'</div>'+messageTime(event.time)+'</div>'
    }
    flush()
    return html
  }
  const recent=data.recent?.events||[]
  const last=recent.at(-1)||data.events.at(-1)
  const answer=data.answer&&!(last?.type==='note'&&last.text.trim()===data.answer.trim())?
    steps([{type:'note',text:data.answer,time:data.answerTime}],'answer'):''
  const history=steps(data.events,'start')+extra+steps(recent,'recent')+answer
  const content=data.closed&&!data.archived?history+note(history?
    'Le journal en direct est fermé. Seuls les passages déjà chargés restent visibles.':
    'Le journal en direct est fermé. Consultez le fil du pilote pour retrouver le compte rendu de cette mission.'):history
  put('<div class="transcript missionFeed">'+intro+question+'<div class="by"><strong>'+esc(m.name)+'</strong><span>'+
    esc(verdicts[data.phase]||'État à vérifier')+'</span></div>'+
    (pending?note('Bridget a enregistré la mission. La remise de la consigne reste à confirmer.'):'')+
    (pending?content:content||note(done(data)?'Aucune réponse publiée dans ce journal.':'Le sous-agent n’a pas encore publié de réponse.'))+
    ((data.partial||data.recent?.partial||data.events.some(e=>e.partial))?note('Certaines étapes ou sorties d’outils ne sont pas disponibles.'):'')+'</div>')
  if(area?.querySelector)wirePublic(area,m.query)
  if(!done(data)){
    const update=()=>{
      if(!valid())return
      if(document.hidden||area.querySelector('details[open]')||area.contains(document.getSelection()?.anchorNode)||from){
        if(!from)setTimeout(update,10000)
        return
      }
      go('paintOverview',{top:area.scrollTop}).catch(fail)
    }
    setTimeout(update,10000)
  }
}
