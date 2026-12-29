import {checkHandoff,firstCharacters} from './text-size.mjs'
import {manualModel} from './model-confirmation.mjs'
import { $,all,state as s,api,esc,icon,button,defaults,enabled,runtime,target,go,register,toast,clamp,fold,unique,
  waiting,popup,dismiss,stamp,options,check,area,note,errorHtml,formDialog,fail,hideHint,webVisibility } from './ui.mjs'
import { accountName,displayMachine,subscriptionSummary,suggestion,fastTier } from './subscriptions.mjs'

const engines={codex:'Codex',claude:'Claude',cursor:'Cursor',antigravity:'Antigravity',ollama:'Ollama',glm:'GLM',gemini:'Gemini'}
const efforts={low:'Faible',medium:'Moyen',high:'Élevé',xhigh:'Très élevé',max:'Maximal',ultra:'Ultra',persistent:'Persistant'}
const marks={codex:'openai',claude:'claude-color',cursor:'cursor',antigravity:'antigravity-color',ollama:'ollama',gemini:'gemini-color'}
const axes=['engine','model','effort','machine','account','service']
const keys=[...axes,'access','workspace','resume','reason','localModel']
const choice=(set,id)=>Object.hasOwn(set,id)?set[id]:id
export const engineName=id=>choice(engines,id)||'Automatique'
export const effortName=id=>choice(efforts,id)||''
export const provider=(id,n=17)=>Object.hasOwn(marks,id)?
  '<img class="provider '+id+'" width="'+n+'" height="'+n+'" alt="" src="vendor/'+marks[id]+'.svg">':icon(id==='contact'?'UserRound':'Shuffle',n)
function deltas(o,base){
  const out={}
  for(const key of keys){
    if((o[key]??'')!==(base[key]??''))out[key]=o[key]??(key==='resume'?false:'')
  }
  if(o.reason===manualModel&&o.model){
    out.engine=o.engine
    out.model=o.model
    out.reason=manualModel
  }
  return out
}
export function allowance(row,allWindows=true){
  if(!row)return ''
  const stampText=row.observed?stamp(row.observed*1000):''
  if(row.usageUnavailable)return '<small data-tip="Le modèle est connu. Bridget n’a pas pu lire les quotas. Actualisez pour obtenir le relevé.">Relevé indisponible</small>'
  if(!row.windows.length)return '<small>Quota non communiqué</small>'
  return '<div class="allowance">'+(allWindows?row.windows:row.windows.slice(0,1)).map(w=>{
    const label=String(w.label||'').replace(/(\d)([hj])\b/g,'$1 $2')
    const info='Part restante communiquée par Bridget'+(stampText?' le '+stampText:'')+(w.resets?'. Renouvellement prévu le '+stamp(w.resets*1000):'')+'.'
    if(w.blocked||w.percent===null)return '<div class="line wrap" data-tip="'+esc(info)+'"><span>'+esc(label)+'</span><b class="warnValue">'+
      (w.blocked?'Limite signalée':'Non mesuré')+'</b></div>'
    const v=clamp(w.percent,0,100)
    return '<div class="meter '+(row.stale?'stale':v<=10?'low':'')+'" data-tip="'+esc(info)+'">'+
      '<span>'+esc(label)+'</span><meter min="0" max="100" value="'+v+'" aria-label="'+esc(label)+'"></meter><b>'+esc(v.toLocaleString('fr-FR',{maximumFractionDigits:1}))+' %</b></div>'
  }).join('')+'<small>'+esc([row.stale?'Ancien relevé':'Restant',stampText].filter(Boolean).join(' · '))+'</small>'+
      (row.empty&&row.hasCredits?note('Quota inclus épuisé. Des crédits sont signalés. Leur utilisation dépend des règles de Bridget.'):'')+'</div>'
}
export function connections(r){
  if(r.connections.length<2)return ''
  const machines=unique(r.connections.map(c=>c.machine))
  const text=machines.length===r.connections.length?machines.length+' machines':r.connections.length+' connexions'
  const distinct=unique(r.connections.map(accountName)).length>1
  return '<details class="sharedQuota"><summary data-tip="Bridget rattache ces connexions au même abonnement. Les pourcentages restants ne s’additionnent pas.">'+
    'Quota commun · '+text+'</summary>'+r.connections.map(c=>'<div>'+esc(displayMachine(c.machine))+(distinct?' · '+esc(accountName(c)):'')+
      (c.ended?' · abonnement terminé':c.disabled?' · indisponible':c.fresh?'':' · à vérifier')+'</div>').join('')+'</details>'
}

function anchorPicker(root,trigger,central){
  const r=trigger.getBoundingClientRect()
  const w=Math.min(430,innerWidth-24)
  root.style.width=w+'px'
  root.style.left=clamp(central?(innerWidth-w)/2:r.right-w,12,innerWidth-w-12)+'px'
  const below=!central&&r.top<innerHeight-r.bottom
  const top=central?innerHeight-30:below?innerHeight-r.bottom-8:r.top-10
  root.style.maxHeight=Math.max(140,top-12)+'px'
  root.style.transform=central?'translateY(-50%)':'none'
  root.style.top=central?'50%':below?r.bottom+8+'px':'auto'
  root.style.bottom=central||below?'auto':Math.max(12,innerHeight-top)+'px'
}
function selectButton(action,value,body,on,tip,disabled=false,cls=''){
  return '<button type="button" class="pickRow '+cls+(on?' selected':'')+'" data-pick="'+action+'" data-value="'+esc(value)+'" aria-pressed="'+on+
    '" aria-label="'+esc(tip.split('.')[0])+'"'+(['model','more','localModel'].includes(action)?'':' data-tip="'+esc(tip)+'"')+' '+(disabled?'disabled':'')+'>'+body+(on&&action!=='engine'?icon('Check',15):'')+'</button>'
}
export function modelLabel(name){
  const words=String(name).replace(/-(\d+)-(\d+)(?=-|$)/,'-$1.$2').split('-')
  const label=words.map(w=>/^(gpt|glm)$/i.test(w)?w.toUpperCase():w.replace(/^[a-z]/,c=>c.toUpperCase())).join(' ')
  return label.replace(/^(GPT|GLM) (?=\d)/,'$1-')
}
// Antigravity publie un modèle par niveau d'effort. Les réunir sous un seul nom.
const graded=/-(low|medium|high|xhigh|max)$/
export function modelChoice(o){
  const level=!o.effort&&String(o.model||'').match(graded)?.[1]
  return level?{name:o.model.replace(graded,''),effort:level}:{name:o.model||'',effort:o.effort||''}
}
const foreign={antigravity:/^(claude|gpt)/,claude:/^glm/}
// Un modèle est récent quand sa famille n'a pas de version plus récente.
export function modelFamilies(rows,engine){
  const found=new Map()
  for(const r of rows){
    if(r.engine!==engine)continue
    const level=!r.efforts.length&&r.model.match(graded)?.[1]
    const name=level?r.model.replace(graded,''):r.model
    if(!found.has(name))found.set(name,{engine,name,levels:new Map(),rows:[]})
    const m=found.get(name)
    m.rows.push(r)
    for(const k of level?[level]:r.efforts)m.levels.set(k,level?r.model:name)
  }
  const list=[...found.values()].map(m=>{
    const version=m.name.match(/\d+(?:[.-]\d+)*/)?.[0]
    return {...m,label:modelLabel(m.name),family:m.name.replace(/-?\d+(?:[.-]\d+)*/,''),
      version:version?version.split(/[.-]/).map(Number):null,
      state:m.rows.every(r=>r.ended)?'Abonnement terminé':m.rows.every(r=>r.disabled)?'Indisponible':m.rows.every(r=>r.disabled||r.exhausted)?'Quota épuisé':''}
  })
  const newer=(a,b)=>{for(let i=0;i<Math.max(a.length,b.length);i++){const d=(a[i]||0)-(b[i]||0);if(d)return d>0}return false}
  const versioned=list.some(m=>m.version)
  for(const m of list)m.recent=!foreign[engine]?.test(m.name)&&(m.version?!list.some(n=>n.version&&n.family===m.family&&newer(n.version,m.version)):!versioned)
  return list.sort((a,b)=>b.recent-a.recent||(a.version&&b.version&&newer(a.version,b.version)?-1:a.version&&b.version&&newer(b.version,a.version)?1:0)||a.label.localeCompare(b.label,'fr'))
}
function choose(m,effort,o,clicked=false){
  const levels=[...m.levels.keys()]
  const wanted=levels.includes(effort)?effort:levels.includes('high')?'high':levels.at(-1)||''
  const model=m.levels.get(wanted)||m.name
  const confirmed=clicked||o.reason===manualModel&&o.engine===m.engine&&modelChoice(o).name===m.name
  return {...o,engine:m.engine,model,effort:model===m.name?wanted:'',service:o.engine===m.engine&&modelChoice(o).name===m.name?o.service||'':'',machine:'',reason:confirmed?manualModel:''}
}
const rights={read:['Lecture seule','Eye','Lit les fichiers et répond. Ne modifie rien.'],
  edit:['Accès complet','ShieldOff','Modifie les fichiers, lance les commandes et utilise le réseau sans demander.']}
export const accessName=id=>rights[id==='edit'?'edit':'read'][0]
function serviceChoice(rows,o){
  const tier=fastTier(rows,o)
  if(!tier&&!o.service)return ''
  const current=o.service||''
  const choices=[['','Standard']]
  if(tier)choices.push([tier,'Fast'])
  if(current&&current!==tier)choices.push([current,'Fast indisponible',true])
  return '<select class="speedChoice" name="service" aria-label="Vitesse de réponse" data-tip="Fast peut consommer plus de quota. Le choix vaut pour les prochains messages.">'+options(choices,current)+'</select>'
}
function slider(levels,effort){
  if(!levels.length)return ''
  const at=Math.max(0,levels.indexOf(effort)),last=levels.length-1
  return '<div class="effortSlide"><div class="line"><span>Effort</span><b>'+esc(effortName(levels[at]))+'</b></div><div class="track"><i class="fill"></i>'+
    levels.map((k,n)=>'<i class="tick'+(n<=at?' on':'')+'"></i>').join('')+
    '<input type="range" name="effort" min="0" max="'+last+'" step="1" value="'+at+'" '+(last?'':'disabled ')+'aria-label="Effort" aria-valuetext="'+esc(effortName(levels[at]))+'"></div>'+
    '<div class="line ends"><small>Plus rapide</small><small>Réfléchit plus</small></div></div>'
}
function place(root){
  const range=$('[name=effort]',root)
  if(!range)return
  const last=Number(range.max)||1,at=Number(range.value)
  $('.track .fill',root).style.width=at/last*100+'%'
  all('.track .tick',root).forEach((el,n)=>{el.style.left=n/last*100+'%';el.classList.toggle('on',n<=at)})
}
function accounts(rows,selected){
  // Les connexions du même abonnement partagent un seul quota.
  const list=subscriptionSummary(rows.filter(r=>!r.disabled)).map(r=>{
    const left=r.windows.filter(w=>Number.isFinite(w.percent)&&!w.blocked).map(w=>w.percent)
    return [r.account,accountName(r)+(r.exhausted?' · quota épuisé':r.stale||!left.length?'':' · '+Math.round(Math.min(...left))+' % restants'),r.exhausted]
  })
  if(selected&&!list.some(([id])=>id===selected))list.push([selected,accountName({label:selected})])
  return list
}
// Un seul éditeur. Une passation, un envoi ou un changement de zone attend
// que le poste ait accepté le modèle choisi sur le fil quitté.
let writingChoice
export async function finishChoice(){
  while(writingChoice)await writingChoice
}
async function openPicker({trigger,p=s.p,base,options:initial,onChange,direct=false}){
  if(!trigger||direct&&(!s.f||s.f.archived))return
  if($('#popup.picker')){dismiss();return}
  if(direct&&writingChoice){
    const from=s.f
    await finishChoice()
    if(s.f?.id!==from.id||from.target!==s.f.target||!trigger.isConnected)return
    initial=s.f.options
  }
  const thread=direct?s.f:null
  const local=direct&&target()?.kind==='local'
  let o={...base,...initial}
  let rows=[],models=[],failed='',loading=true,query='',tab='',more=false,panel=false,queued,choice=thread?.choice
  const root=popup(trigger,'','picker')
  if(direct)trigger.setAttribute('aria-expanded','true')
  root.setAttribute('role','dialog')
  root.setAttribute('aria-label','Choisir le modèle')
  const parent=trigger.closest('dialog')
  if(parent&&!parent.contains(root))parent.append(root)
  const directAnchor=()=>{
    const route=$('.route')
    return route?.getClientRects().length?route:$('#mobileComposerTools')||trigger
  }
  root.reposition=()=>anchorPicker(root,direct?directAnchor():trigger,!direct)
  root.reposition()
  const isLive=()=>root.isConnected&&(!direct||s.f?.id===thread.id)
  const families=()=>modelFamilies(rows,tab)
  const current=()=>o.model?modelFamilies(rows,o.engine).find(m=>m.name===modelChoice(o).name):null
  const level=()=>p?.settings.readOnly?'read':o.access==='edit'?'edit':'read'
  async function load(force=false){
    try{
      if(local)models=await api.models()
      else{
        if(!enabled('bridget',p))throw Error('Bridget est désactivé pour ce projet. Activez-le dans les paramètres du projet.')
        const found=await api.catalogue({id:p.id,force})
        const near=found.filter(r=>r.here)
        rows=near.length?near:found
        if(direct)rememberQuota(p,found)
      }
      failed=''
    }catch(e){failed=e.message}
    loading=false
    const names=unique(rows.map(r=>r.engine))
    tab=names.includes(o.engine)?o.engine:names[0]||''
    draw()
  }
  function keep(){
    if(!direct||!isLive())return
    if(thread.target!==s.f.target||s.sending){
      report('La conversation a changé. Vérifiez le destinataire avant de modifier le modèle.')
      return
    }
    queued=deltas(o,defaults(target(),p))
    if(writingChoice)return
    const apply=async()=>{
      while(queued){
        const next=queued,expectedChoice=choice
        queued=null
        const f=await api.changeTarget({id:thread.id,target:thread.target,options:next,context:thread.handoff??null,expectedChoice})
        choice=f.choice
        if(s.f?.id!==thread.id||s.f.target!==thread.target)continue
        if(s.f.choice!==expectedChoice&&s.f.choice!==choice)continue
        s.f.options=f.options
        s.f.choice=choice
        await go('composerControls')
        const anchor=directAnchor()
        if(root.isConnected){anchor.setAttribute('aria-expanded','true');root.trigger=anchor}
      }
    }
    writingChoice=apply().finally(()=>{writingChoice=null})
    writingChoice.catch(e=>{
      queued=null
      if(root.isConnected)report(e.message)
      else fail(e)
      if(s.f?.id===thread.id)go('reload').catch(fail)
    })
  }
  function report(message){$('.pickError',root).innerHTML=errorHtml(message)}
  const row=m=>selectButton('model',JSON.stringify([m.engine,m.name]),provider(m.engine)+'<span>'+esc(m.label)+'</span>'+(m.state?'<small>'+m.state+'</small>':''),
    o.engine===m.engine&&modelChoice(o).name===m.name,m.label+'. '+(m.state||engineName(m.engine))+'.',!!m.state)
  function listing(){
    if(local)return models.length?models.map(name=>selectButton('localModel',name,provider('ollama')+'<span>'+esc(name)+'</span>',o.localModel===name,name+'. Modèle installé sur ce poste.')).join(''):note('Aucun modèle conversationnel installé dans Ollama.')
    if(query)return unique(rows.map(r=>r.engine)).flatMap(e=>modelFamilies(rows,e)).filter(m=>fold(m.label+' '+engineName(m.engine)).includes(fold(query))).map(row).join('')||note('Aucun modèle correspondant.')
    const found=families(),older=found.filter(m=>!m.recent)
    // Un ancien modèle déjà choisi reste visible.
    const open=more||older.some(m=>o.engine===m.engine&&modelChoice(o).name===m.name)
    return found.filter(m=>m.recent||open).map(row).join('')+
      (older.length?selectButton('more','','<span>'+(open?'Afficher moins':'Afficher plus')+'</span>',false,(open?'Garder seulement':'Voir aussi')+(open?' les modèles récents.':' les modèles plus anciens.'),open&&!more,'moreModels'):'')
  }
  function draw(){
    if(!isLive())return
    if(loading||failed&&!rows.length&&!models.length){
      root.innerHTML=loading?waiting('Lecture des modèles'):errorHtml(failed)+'<div class="pickEnd">'+button('refreshCatalog','RefreshCw','Réessayer','Relire les modèles disponibles.','small')+'</div>'
      root.reposition()
      return
    }
    const m=local?null:current(),now=modelChoice(o),levels=m?Object.keys(efforts).filter(k=>m.levels.has(k)):[]
    const held=!s.launch&&level()==='edit'
    const hasMessages=Boolean(direct&&thread?.messages?.length)
    root.innerHTML='<div class="pickBody'+(local?' localBody':'')+'">'+(local?'':'<div class="providers">'+unique(rows.map(r=>r.engine)).map(id=>
        selectButton('engine',id,provider(id,21),tab===id,engineName(id)+'. Voir ses modèles.')).join('')+'</div>')+
      '<div class="modelList">'+(local?'':'<label class="modelSearch">'+icon('Search')+'<input type="search" name="query" autocomplete="off" value="'+esc(query)+'" aria-label="Rechercher un modèle" placeholder="Rechercher un modèle"></label>')+
      '<div class="modelRows">'+listing()+'</div></div></div>'+slider(levels,now.effort)+
      (local?'':'<div class="speedSlot">'+serviceChoice(rows,o)+'</div>')+'<div class="pickError" role="alert"></div>'+
      (local?'':'<div class="pickEnd"><label class="footChoice">Compte <select name="account" aria-label="Compte">'+options([['','Automatique'],...accounts(m?m.rows:rows.filter(r=>r.engine===tab),o.account)],o.account)+'</select></label><span class="gap"></span>'+
      (hasMessages?'<button type="button" class="pickRow" data-pick="handoff" data-tip="Préparer ou paginer l’extrait borné transmis lors du changement de modèle ou de compte.">'+icon('FileText',14)+'Contexte</button>':'')+
      '<button type="button" class="pickRow rightsBtn" data-pick="rights" aria-expanded="'+panel+'" data-tip="Ce que l’agent peut faire dans cette conversation.">'+icon(rights[level()][1],15)+accessName(level())+icon('ChevronUp',13)+'</button>'+
      (direct?'':'<button type="button" class="bt primary" data-pick="apply">Appliquer</button>')+'</div>')+
      (panel?'<div class="rightsPop"><b>Droits de l’agent</b><div class="rightsBar">'+Object.entries(rights).map(([k,v])=>
        '<button type="button" class="pickRow" data-pick="access" data-value="'+k+'" aria-pressed="'+(k===level())+'" aria-label="'+v[0]+'" '+(p?.settings.readOnly&&k==='edit'?'disabled':'')+'>'+icon(v[1],17)+'</button>').join('')+'</div>'+
        '<strong>'+accessName(level())+'</strong><p>'+rights[level()][2]+'</p>'+
        (p?.settings.readOnly?note('Ce projet est limité à la lecture dans ses paramètres.'):held?launchNote():'')+'</div>':'')
    place(root)
    root.reposition()
    webVisibility()
  }
  root.addEventListener('input',e=>{
    if(e.target.name==='query'){query=e.target.value;$('.modelRows',root).innerHTML=listing()}
    if(e.target.name==='effort'){
      const m=current(),levels=Object.keys(efforts).filter(k=>m.levels.has(k)),picked=levels[e.target.value]
      o=choose(m,picked,o)
      $('.speedSlot',root).innerHTML=serviceChoice(rows,o)
      $('.effortSlide b',root).textContent=effortName(picked)
      e.target.setAttribute('aria-valuetext',effortName(picked))
      place(root)
      keep()
    }
  })
  root.addEventListener('change',e=>{
    if(e.target.name==='account'){
      o={...o,account:e.target.value}
      $('.speedSlot',root).innerHTML=serviceChoice(rows,o)
      keep()
    }
    if(e.target.name==='service'){o={...o,service:e.target.value};keep()}
  })
  root.addEventListener('click',async e=>{
    if(e.target.closest('[data-act=refreshCatalog]')){e.stopPropagation();loading=true;draw();return load(true)}
    const b=e.target.closest('[data-pick]')
    if(!b){if(panel&&!e.target.closest('.rightsPop')){panel=false;draw()}return}
    if(b.disabled)return
    hideHint()
    const {pick,value}=b.dataset
    if(pick==='apply'){
      b.disabled=true
      try{await onChange(deltas(o,base));dismiss()}catch(e){b.disabled=false;report(e.message)}
      return
    }
    if(pick==='engine'){tab=value;query='';more=false}
    if(pick==='more')more=!more
    if(pick==='rights')panel=!panel
    if(pick==='handoff'&&direct&&thread){dismiss();openContextHandoffDialog(thread.id,o).catch(fail);return}
    if(pick==='access'){o={...o,access:value};keep()}
    if(pick==='localModel'){o={...o,localModel:value};keep()}
    if(pick==='model'){
      const [engine,name]=JSON.parse(value),m=modelFamilies(rows,engine).find(m=>m.name===name)
      const same=m.rows.some(r=>r.account===o.account)
      o={...choose(m,modelChoice(o).effort,o,true),account:same?o.account:''}
      tab=engine
      query=''
      keep()
    }
    draw()
  })
  draw()
  await load()
  if(isLive())$('[name=query]',root)?.focus({preventScroll:true})
}
// L'accès complet se donne une fois par poste, depuis l'application ou un navigateur associé.
export function launchNote(){
  return '<div class="launchNote">'+button('launchAccess','ShieldOff','Autoriser l’accès complet','Donner une fois ce droit à Bridget Desktop, pour tous les projets de ce poste.','outlined small')+'</div>'
}
const pageSize=8
async function getContextPage(id,options={}){
  const info=await api.context({id,limit:pageSize,detailed:true,...options})
  // Un poste qui n'a pas encore reçu la mise à jour renvoie une chaîne.
  return typeof info==='string'?{text:info,legacy:true}:info
}
function contextEditor(f,info){
  return (info.legacy?'':'<div class="ctxPager"><span class="ctxMeta" role="status"></span><div class="line wrap">'+
    '<button type="button" class="bt small outlined" data-ctx="older">Précédents</button>'+
    '<button type="button" class="bt small outlined" data-ctx="newer">Plus récents</button>'+
    '<button type="button" class="bt small outlined" data-ctx="moreText">Suite du texte</button>'+
    '<button type="button" class="bt small outlined" data-ctx="resetText">Début du texte</button>'+
    '<select class="textBox smallSelect" data-ctx="cap" aria-label="Limite par message">'+
      [['900','900'],['1800','1 800'],['3600','3 600']].map(([v,l])=>'<option value="'+v+'"'+(v==='1800'?' selected':'')+'>'+l+' car. max. par message</option>').join('')+
    '</select></div></div>')+area('context','Extrait à transmettre',f.handoff??info.text)+
    note('Seul le texte affiché ci-dessus sera transmis si vous choisissez cet extrait.')
}
function bindContextPager(form,id,first){
  const {context,autoResume,include}=form.elements
  const selectExcerpt=()=>{
    if(autoResume)autoResume.checked=false
    if(include)include.checked=true
  }
  context.oninput=selectExcerpt
  if(first.legacy)return
  const edits=new Map()
  const keyOf=info=>[info.messageOffset,info.textOffset,info.maxCharsPerItem].join('/')
  let page=first,loading=false
  const by=key=>$('[data-ctx="'+key+'"]',form)
  const paint=()=>{
    const start=page.messageOffset+1
    const end=Math.min(page.totalMessages,page.messageOffset+pageSize)
    $('.ctxMeta',form).textContent=page.totalMessages?
      'Messages '+(page.totalMessages-end+1)+' à '+(page.totalMessages-start+1)+' sur '+page.totalMessages+
        (page.textOffset?' · suite à partir du caractère '+(page.textOffset+1):''):'Aucun échange à transmettre'
    by('older').disabled=loading||!page.hasMoreMessages
    by('newer').disabled=loading||page.messageOffset===0
    by('moreText').hidden=!page.hasMoreText
    by('resetText').hidden=!page.textOffset
    by('cap').value=String(page.maxCharsPerItem)
    for(const el of [by('cap'),by('moreText'),by('resetText'),$('button[type=submit]',form)])if(el)el.disabled=loading
    context.readOnly=loading
  }
  const load=async(action,cap)=>{
    if(loading)return
    const opts={snapshot:page.snapshot,messageOffset:page.messageOffset,textOffset:0,maxCharsPerItem:cap||page.maxCharsPerItem}
    if(action==='older')opts.messageOffset+=pageSize
    if(action==='newer')opts.messageOffset=Math.max(0,page.messageOffset-pageSize)
    if(action==='moreText')opts.textOffset=page.nextTextOffset
    if(context.value!==page.text)edits.set(keyOf(page),context.value)
    else edits.delete(keyOf(page))
    loading=true
    paint()
    try{
      const next=await getContextPage(id,opts)
      if(!form.isConnected)return
      if(next.legacy)throw Error('Le poste a changé de version. Rouvrez la fenêtre pour actualiser les échanges.')
      page=next
      context.value=edits.get(keyOf(next))??next.text
      selectExcerpt()
    }finally{
      loading=false
      if(form.isConnected)paint()
    }
  }
  for(const el of all('[data-ctx]',form)){
    if(el.tagName==='SELECT')el.onchange=()=>load('cap',Number(el.value)).catch(fail)
    else el.onclick=()=>load(el.dataset.ctx).catch(fail)
  }
  paint()
}
async function openContextHandoffDialog(id,nextOptions=null){
  if(s.f?.id!==id)await go('thread',id)
  await finishChoice()
  if(s.f?.id!==id)return
  const f=s.f
  if(!f)return
  const info=await getContextPage(id)
  if(s.f?.id!==id)return
  const baseNow=defaults(target(),s.p)
  const curRuntime={...baseNow,...f.options}
  const nextRuntime=nextOptions?{...baseNow,...nextOptions}:curRuntime
  const sessionCompatible=modelChoice(curRuntime).engine===modelChoice(nextRuntime).engine&&
    (curRuntime.account||'')===(nextRuntime.account||'')
  const form=formDialog('Contexte du prochain message',
    contextEditor(f,info)+(sessionCompatible?
      check('autoResume','Continuer la session en cours sans envoyer cet extrait',f.handoff==null):''),
    'Enregistrer le contexte',async v=>{
      await go('save')
      const opts=nextOptions?deltas(nextOptions,baseNow):f.options
      await api.changeTarget({id,target:f.target,expectedChoice:f.choice,options:opts,context:v.autoResume&&sessionCompatible?null:checkHandoff(v.context).trim()})
      await go('reload')
      $('#msg')?.focus()
    })
  bindContextPager(form,id,info)
}
async function passOn(id){
  if(s.f?.id!==id)await go('thread',id)
  await finishChoice()
  if(s.f?.id!==id)return
  const f=s.f
  const list=s.agents.filter(a=>a.project===f.project&&a.id!==f.agent&&(!a.custody||a.custody==='active'))
  if(!list.length)return toast('Ce projet n’a pas d’autre agent.')
  const currentPage=await getContextPage(id)
  if(s.f?.id!==id)return
  const chosen=f.target!==f.agent?f.target:list[0].id
  const rowsOf=q=>list.filter(a=>fold(a.name).includes(fold(q))).map(a=>'<label class="passRow"><input type="radio" name="to" value="'+a.id+'"'+(a.id===chosen?' checked':'')+' required><span><b>'+esc(a.name)+'</b>'+
    (a.mandate?'<small>'+esc(firstCharacters(a.mandate,120))+'</small>':'')+'</span></label>').join('')||note('Aucun agent correspondant.')
  const form=formDialog('Transmettre à un autre agent',
    '<h3 class="passTitle">Qui répond à la suite ?</h3>'+(list.length>7?'<input type="search" class="textBox passFind" aria-label="Rechercher un agent" placeholder="Rechercher un agent">':'')+
    '<div class="passList">'+rowsOf('')+'</div>'+check('include','Lui transmettre les derniers échanges',f.handoff!=='')+
    '<details class="contextPreview"><summary>Relire ou modifier l’extrait</summary>'+contextEditor(f,currentPage)+'</details>'+
    note('Rien ne part maintenant. Cet agent recevra votre prochain message.'),'Choisir cet agent',async v=>{
      await go('save')
      await api.changeTarget({id,target:v.to,expectedChoice:f.choice,options:{},context:v.include?checkHandoff(v.context).trim():''})
      await go('reload')
      $('#msg')?.focus()
    })
  const find=$('.passFind',form)
  if(find)find.oninput=()=>{$('.passList',form).innerHTML=rowsOf(find.value)}
  bindContextPager(form,id,currentPage)
}
async function defaultsEditor({host,options:initial,project:p,base,onChange}){
  const opts={...base,...initial},now=modelChoice(opts)
  const data=[['Modèle',opts.model?modelLabel(now.name):'Automatique'],['Effort',effortName(now.effort)||'Automatique'],
    ['Compte',opts.account?accountName({label:opts.account}):'Automatique'],['Droits',accessName(p?.settings.readOnly?'read':opts.access)]]
  host.innerHTML='<div class="bar"><h3>Réglages de départ</h3>'+(Object.keys(initial).length?'<button type="button" class="bt small textlink resetDefaults">Hériter</button>':'')+'</div>'+
    '<div class="defaultRows">'+data.map(([label,value])=>'<button type="button" data-popup="true" class="defaultRow" data-tip="Choisir le modèle, l’effort, le compte et les droits de départ."><span>'+
      esc(label)+'</span><b>'+esc(value)+'</b>'+icon('ChevronRight',14)+'</button>').join('')+'</div>'
  for(const el of all('.defaultRow',host))el.onclick=()=>openPicker({trigger:el,p:p||s.p,base,options:initial,onChange}).catch(fail)
  const reset=$('.resetDefaults',host)
  if(reset)reset.onclick=()=>Promise.resolve(onChange({})).catch(fail)
}
export function startPicker(){
  register({
    picker:(_id,el)=>s.f&&target()?.kind!=='contact'?openPicker({trigger:el||$('.route'),base:defaults(),options:s.f.options,direct:true}):null,
    defaultsEditor,passOn,
    reviewHandoff:()=>passOn(s.f.id),
    async backTarget(){
      if(!s.f||s.sending)return
      const {id,target:to}=s.f
      await go('save')
      if(s.f?.id!==id||s.f.target!==to||s.sending)return
      await api.back({id,expectedChoice:s.f.choice})
      await go('reload')
      $('#msg')?.focus()
    }
  })
}
function warning(rows,o){
  const {type}=suggestion(rows,o)
  return ({blocked:['Compte indisponible','Le compte choisi ne convient plus. Choisissez-en un autre ou revenez en automatique.'],
    incompatible:['Modèle indisponible','Aucun compte ne propose ce modèle pour le moment. Choisissez-en un autre.'],
    exhausted:['Quotas épuisés','Les comptes de ce modèle ont atteint leur limite. Voyez les renouvellements dans Consommation.']})[type]
}
function quotaExpiry(rows){
  return rows.reduce((time,r)=>{
    if(r.services?.length&&r.serviceUntil*1000>Date.now())time=Math.min(time,r.serviceUntil*1000)
    return !r.stale&&r.validUntil?Math.min(time,r.validUntil*1000):time
  },Date.now()+45000)
}
let badgeTimer
export function rememberQuota(p,rows){
  if(p?.id!==s.p?.id||!p||s.offline||!enabled('bridget',p))return
  clearTimeout(badgeTimer)
  if(s.quota?.rows!==rows||s.quota?.project!==p.id)s.quota={project:p.id,rows,until:quotaExpiry(rows)}
  const spot=$('.routeQuota')
  if(!spot)return
  const slot=$('.routeSpeed')
  if(slot&&target()?.kind==='auto'){
    const thread=s.f,expectedChoice=thread.choice,to=thread.target
    const hadFocus=slot.contains(document.activeElement)
    slot.innerHTML=serviceChoice(rows,runtime())
    if(hadFocus)slot.querySelector('select')?.focus({preventScroll:true})
    slot.onchange=e=>{
      if(writingChoice||s.sending||s.f?.id!==thread.id||s.f.target!==to||s.f.choice!==expectedChoice){
        rememberQuota(p,rows)
        return
      }
      const next=deltas({...runtime(),service:e.target.value},defaults())
      e.target.setAttribute('aria-busy','true')
      writingChoice=api.changeTarget({id:thread.id,target:to,options:next,context:thread.handoff??null,expectedChoice}).then(f=>{
        if(s.f?.id!==thread.id||s.f.target!==to||s.f.choice!==expectedChoice)return
        s.f.options=f.options
        s.f.choice=f.choice
        return go('composerControls')
      }).finally(()=>{writingChoice=null})
      writingChoice.catch(err=>{
        fail(err)
        if(s.f?.id===thread.id)go('reload').catch(fail)
      })
    }
  }
  const r=rows.length&&target()?.kind==='auto'?warning(rows,runtime()):null
  spot.textContent=r?.[0]||''
  spot.classList.toggle('ovIssue',!!r)
  spot.hidden=!r
  spot.dataset.tip=r?r.join('\n'):''
  if(r)badgeTimer=setTimeout(()=>{spot.hidden=true;spot.textContent=''},s.quota.until-Date.now())
}
let quotaTimer
export function prepareQuota(){
  clearTimeout(quotaTimer)
  const p=s.p
  if(!enabled('bridget',p)||!s.f||target()?.kind!=='auto'||s.f.archived||s.offline)return
  if(s.quota?.project===p.id&&Date.now()<s.quota.until){
    rememberQuota(p,s.quota.rows)
    return
  }
  quotaTimer=setTimeout(async()=>{
    if(s.p?.id!==p.id||s.screen||s.stopping||target()?.kind!=='auto'||s.offline)return
    const previous=s.quota
    try{
      const data=await api.catalogue({id:p.id})
      if(s.quota===previous)rememberQuota(p,data)
    }catch{if(s.quota===previous)rememberQuota(p,[])}
  },450)
}
