import { $,all,api,esc,icon,errorHtml,waiting,messageTime } from './ui.mjs'
import { prose } from './prose.mjs'
import { withoutRelay } from './envelope.mjs'

const icons={command:'SquareTerminal',read:'Eye',edit:'FilePenLine',web:'Globe',agent:'Bot',plan:'ListTodo',compact:'FoldVertical',
  error:'CircleAlert',question:'MessageCircleQuestion',tool:'Wrench'}
const words={command:['commande','commandes'],read:['lecture','lectures'],edit:['fichier modifié','fichiers modifiés'],web:['recherche web','recherches web'],
  agent:['sous-agent','sous-agents'],plan:['plan mis à jour','mises à jour du plan'],compact:['résumé de la conversation','résumés de la conversation'],
  error:['erreur','erreurs'],question:['question','questions'],tool:['outil','outils']}
const order=['edit','command','read','web','agent','question','plan','tool','compact','error']
export function workTitle(counts,images=0){
  // Une image regardée est plus parlante qu'une lecture de fichier.
  if(images){
    const {read=0,...rest}=counts,left=Math.max(0,read-images)
    return [images+(images>1?' images regardées':' image regardée'),workTitle(left?{...rest,read:left}:rest)].filter(Boolean).join(' · ')
  }
  return order.filter(k=>counts[k]).map(k=>counts[k]+' '+words[k][counts[k]>1?1:0]).join(' · ')
}
const seen=new Set()
const fresh=key=>{
  if(seen.has(key))return ''
  if(seen.size>4000)seen.clear()
  seen.add(key)
  return ' fresh'
}
export const imageStrip=images=>images?.length?'<div class="msgThumbs storyThumbs">'+images.map(f=>
  '<div class="msgThumb" role="button" tabindex="0" data-img-file="'+esc(f.id)+'" data-img-name="'+esc(f.name)+
  '" data-tip="Agrandir '+esc(f.name)+'" aria-label="Agrandir '+esc(f.name)+'"><span class="thumbFallback">'+icon('Image',18)+'</span></div>').join('')+'</div>':''

// detail(block) fournit un contenu déjà reçu. Sinon il est lu à l'ouverture.
export function storyHtml(blocks,options){
  return '<div class="story">'+storyParts(blocks,options).map(([,html])=>html).join('')+'</div>'
}
export function storyParts(blocks,{key,live=false,openStates,detail,voice,fullProse=prose}){
  const lastWork=live&&blocks.at(-1)?.type==='work'?blocks.at(-1):null
  const render=b=>{
    const id=key+'-'+b.id
    const enter=live?fresh(id):''
    if(b.type==='say')return '<div class="storySay responseText gk-prose'+enter+'" data-gk-prose="true">'+messageTime(b.time)+fullProse(withoutRelay(b.text))+(voice?.(b)||'')+'</div>'
    const main=order.find(k=>b.counts[k]===Math.max(...Object.values(b.counts)))||'tool'
    const running=b===lastWork
    const open=openStates?.has('work-'+id)?' open':''
    return '<div class="storyWork'+enter+(running?' isRunning':'')+'"><details class="storyOps" data-collapse="work-'+esc(id)+'"'+open+(detail?'':' data-from="'+b.from+'" data-to="'+b.to+'"')+'>'+
      '<summary data-tip="Voir le détail des opérations. Rien ne sera relancé.">'+icon(icons[main],15)+'<span>'+esc(b.terminalLabel||workTitle(b.counts,b.images?.length)+(b.lines?'  +'+b.lines.added+'  -'+b.lines.removed:''))+'</span>'+
      (b.failed?'<em>'+b.failed+(b.failed>1?' échecs':' échec')+'</em>':'')+messageTime(b.time)+icon('ChevronRight',13)+'</summary><div class="storyDetail">'+(detail?detail(b):'')+'</div></details>'+
      (running&&b.last?.label&&b.last.running?'<div class="storyNow"><i></i><span>'+esc(b.last.label)+'</span></div>':'')+imageStrip(b.images)+'</div>'
  }
  const parts=blocks.map(b=>[b.id,render(b)])
  if(live&&!(lastWork?.last?.running&&lastWork.last.label))
    parts.push(['thinking','<div class="storyNow isThinking"><i></i><span>Réflexion en cours</span></div>'])
  return parts
}
export async function loadStory(host,id,turn,{key,openStates,wire,before=null}){
  if(before==null)host.innerHTML=waiting('Lecture du travail')
  try{
    const data=await api.story({id,turn,before})
    if(!host.isConnected)return
    const html=storyHtml(data.blocks,{key,openStates})
    if(before==null)host.innerHTML=html
    else{
      $('[data-story-before]',host)?.remove()
      host.insertAdjacentHTML('afterbegin',html)
    }
    if(data.before!=null){
      host.insertAdjacentHTML('afterbegin','<button type="button" class="bt small outlined" data-story-before>'+icon('History',14)+'<span>Début du travail</span></button>')
      $('[data-story-before]',host).onclick=()=>loadStory(host,id,turn,{key,openStates,wire,before:data.before})
    }
    wire(host)
  }catch(error){if(host.isConnected)host.innerHTML=errorHtml(error)}
}
export const storyGroups=host=>all('.storyOps[data-from]',host)

function eventFamily(e){
  if(e.type==='file')return 'edit'
  if(e.kind==='plan')return 'plan'
  if(e.kind==='approval')return 'question'
  if(/command/.test(e.kind||''))return 'command'
  const name=String(e.text||'')
  return /^(?:read|grep|glob|ls|view)\b/i.test(name)?'read':/^(?:edit|write)\b/i.test(name)?'edit':/^web/i.test(name)?'web':'tool'
}
export function publishedSteps(events,{key,live=false,openStates,voice,tail,passive=false,turn='',terminal=false}={}){
  // Même récit que les fils synchronisés : phrases, puis groupes d'opérations.
  const blocks=[]
  events.forEach((e,i)=>{
    if(e.type==='note'){blocks.push({type:'say',id:i,seq:e.seq,time:e.time,text:e.text});return}
    let g=blocks.at(-1)
    if(g?.type!=='work'||!!g.files!==!!e.file)blocks.push(g={type:'work',id:i,time:e.time,n:0,counts:{},failed:0,events:[],files:e.file?new Set():null,added:0,removed:0,totals:true})
    const kind=eventFamily(e)
    g.n++;g.counts[kind]=(g.counts[kind]||0)+1
    if(e.failed)g.failed++
    g.last={kind,label:String(e.text||'').replace(/\s+/g,' ').slice(0,140),running:live}
    if(g.files){
      g.files.add(e.file.path)
      g.totals&&=Number.isInteger(e.file.added)&&Number.isInteger(e.file.removed)
      g.added+=e.file.added||0
      g.removed+=e.file.removed||0
      g.terminalLabel=workTitle({edit:g.files.size})+(g.totals?'  +'+g.added+'  -'+g.removed:'')
    }else if(terminal)g.terminalLabel=workTitle(g.counts)
    g.events.push([e,i])
  })
  const entries=b=>b.events.map(([ev,i])=>{
    const label=ev.file?ev.file.path+({rename:' · renommé',delete:' · supprimé',binary:' · binaire'}[ev.file.change]||''):ev.text
    const title=icon(ev.type==='file'?'FileCode2':'SquareTerminal',14)+'<span>'+(ev.failed?'Échec · ':'')+esc(label)+(ev.retry!=null?' · Nouvel essai':'')+'</span>'+
      (ev.duration!=null?'<small>'+esc(String(ev.duration/1000))+' s</small>':'')+
      (ev.exit!=null?'<small>Code '+esc(String(ev.exit))+'</small>':'')+messageTime(ev.time)
    const detail=[ev.input!==ev.text&&ev.input,ev.output].filter(Boolean).map(t=>'<pre>'+esc(t)+'</pre>').join('')
    const item=key+'-step-'+i
    if(ev.detailRef)return '<details class="publicStep" data-collapse="'+esc(item)+'" data-public-ref="'+esc(ev.detailRef)+'" data-order="'+esc(String(ev.seq))+'"'+(openStates?.has(item)?' open':'')+'><summary>'+icon('ChevronRight',14)+title+'</summary><div class="stepLazy"></div></details>'
    if(detail)return '<details class="publicStep" data-collapse="'+esc(item)+'"'+(openStates?.has(item)?' open':'')+'><summary data-tip="Afficher les détails publiés. Aucune commande ne sera relancée.">'+icon('ChevronRight',14)+title+'</summary>'+detail+'</details>'
    if(ev.hasDetail&&turn&&Number.isSafeInteger(ev.seq)){
      return '<details class="publicStep" data-collapse="'+esc(item)+'" data-step-turn="'+esc(turn)+'" data-step-seq="'+ev.seq+'"'+(openStates?.has(item)?' open':'')+'><summary data-tip="Charger le détail de cette étape. Aucune commande ne sera relancée.">'+icon('ChevronRight',14)+title+'</summary><div class="stepLazy"></div></details>'
    }
    return '<div class="publicStep line">'+title+(ev.unavailable?'<small>Résultat indisponible</small>':'')+'</div>'
  }).join('')
  const end=tail&&blocks.at(-1)?.type==='work'?blocks.pop():null
  // Un clic sur un groupe replié dans une tuile active le fil complet.
  // Seul le groupe en cours a besoin de ses lignes dans la vue passive.
  const story=blocks.length||live?storyHtml(blocks,{key,live,openStates,detail:passive?()=>'':entries,voice}):''
  return story+(tail?tail(end?.n||0,end?entries(end):'',end?.id):'')
}

const wired=new WeakSet()
export function wirePublic(root,query,read=q=>api.subagents(q)){
  for(const d of root.querySelectorAll('details[data-public-ref]')){
    if(wired.has(d))continue
    wired.add(d)
    d.ontoggle=async()=>{
      const box=d.querySelector('.stepLazy')
      if(!d.open){box.replaceChildren();return}
      if(box.childNodes.length)return
      const {readStep}=await import('./step-reader.mjs')
      if(!box.childNodes.length)readStep(d,box,offset=>read({...query,compact:true,detail:d.dataset.publicRef,offset}))
    }
    if(d.open)d.ontoggle()
  }
}
