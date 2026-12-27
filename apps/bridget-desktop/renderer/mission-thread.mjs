import {state as s,api,agent,project,enabled,button,go,done,esc,waiting,note,fail} from './ui.mjs'
import {prose,userProse} from './prose.mjs'
import {viewEpoch} from './client.mjs'

let selection=0
export async function openMission(key){
  const ticket=++selection,epoch=viewEpoch
  const [kind,ref,id]=key.split(':')
  const job=kind==='job'&&[...s.jobs,...s.recent].find(j=>j.key===ref&&j.kind==='delegate')
  const parent=agent(job?job.owner:ref),p=project(parent?.project)
  const row=job||s.children.get(p?.id)?.find(r=>r.agent===ref&&r.id===id)
  if(!row||!p||!enabled('bridget',p))throw Error('Actualisez la liste des missions du projet.')
  const query={id:p.id,parent:parent.id,...(job?{job:ref}:{mission:id})}
  await go('save')
  if(ticket!==selection||epoch!==viewEpoch)return
  s.mission={key,query,name:row.name||row.question||'Mission',owner:row.by||parent.name}
  await go('destination','mission')
}

function steps(events){
  let html='',tools=[]
  function flush(){
    if(!tools.length)return
    html+='<details class="missionSteps"><summary>'+tools.length+(tools.length===1?' action':' actions')+'</summary>'+
      tools.map(e=>'<div dir="auto">'+esc(e.text)+'</div>').join('')+'</details>'
    tools=[]
  }
  for(const event of events){
    if(!event.text)continue
    if(event.type==='tool'||event.type==='file'){tools.push(event);continue}
    flush()
    html+='<div class="answer responseText gk-prose" dir="auto">'+prose(event.text)+'</div>'
  }
  flush()
  return html
}

export async function drawMission({area,put,active,more},verdicts){
  const m=s.mission
  const valid=()=>active()&&s.mission===m
  if(!m.data)put(waiting('Lecture de la mission…'))
  const from=more?m.data?.next:undefined
  let data=await api.subagents({...m.query,from})
  if(!valid())return
  const write=button('openDirect','MessageSquareText','Écrire en direct','Ouvrir un échange séparé avec le sous-agent.','small outlined',m.key)
  const intro='<div class="line wrap"><span class="ovQuiet">Mission confiée par '+esc(m.owner)+'</span><span class="gap"></span>'+write+'</div>'
  if(!Array.isArray(data?.events)){
    put('<div class="transcript">'+intro+note('Ce poste ne fournit pas encore le journal de mission. Vous pouvez ouvrir un échange direct.')+'</div>')
    return
  }
  if(data.closed&&m.data){
    // Garder uniquement les passages déjà lus dans cette vue de la même mission.
    data={...m.data,closed:true,phase:data.phase,more:false}
  }else if(from){
    data.events=m.data.events.concat(data.events)
    if(data.more&&data.next<m.data.recent?.from)data.recent=m.data.recent
  }
  m.data=data
  const row=s.children.get(m.query.id)?.find(r=>r.id===m.query.mission&&r.agent===m.query.parent)
  if(row&&row.phase!==data.phase){
    row.phase=data.phase
    row.ended=done(data)
    await go('refreshNav')
    if(!valid())return
  }
  const question=data.question?'<div class="mine"><div class="mineText" dir="auto">'+userProse(data.question)+'</div></div>':''
  const extra=data.more?button('moreMission','List',data.recent?'Afficher les étapes intermédiaires':'Lire la suite','Charger les étapes suivantes de cette mission.','outlined small'):''
  const answer=data.answer&&data.answer!==data.events.at(-1)?.text?steps([{text:data.answer}]):''
  const history=steps(data.events)+extra+steps(data.recent?.events||[])+answer
  const content=data.closed?history+note(history?
    'Le journal en direct est fermé. Seuls les passages déjà chargés restent visibles.':
    'Le journal en direct est fermé. Consultez le fil du pilote pour retrouver le compte rendu de cette mission.'):history
  put('<div class="transcript missionFeed">'+intro+question+'<div class="by"><strong>'+esc(m.name)+'</strong><span>'+
    esc(verdicts[data.phase]||'État à vérifier')+'</span></div>'+
    (content||note(done(data)?'Aucune réponse publiée dans ce journal.':'Le sous-agent n’a pas encore publié de réponse.'))+
    (!data.closed&&(data.partial||data.recent?.partial)?note('Le journal disponible est incomplet.'):'')+'</div>')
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
