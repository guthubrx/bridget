import { $,all,state as s,api,esc,icon,button,defaults,enabled,runtime,agent,target,go,register,toast,clamp,fold,unique,
  waiting,popup,dismiss,stamp,options,select,input,check,area,note,errorHtml,formDialog,fail,hideHint,webVisibility } from './ui.mjs'
import { remote,stations,current as station } from './client.mjs'
import { accountName,connectionOptions,displayMachine,subscriptionSummary,activeRows,suggestion } from './subscriptions.mjs'

const engines={codex:'Codex',claude:'Claude',cursor:'Cursor',antigravity:'Antigravity',ollama:'Ollama',glm:'GLM',gemini:'Gemini'}
const efforts={low:'Faible',medium:'Moyen',high:'Élevé',xhigh:'Très élevé',max:'Maximal',ultra:'Ultra',persistent:'Persistant'}
const services={standard:'Standard',priority:'Prioritaire',fast:'Rapide',flex:'Flexible'}
const marks={codex:'openai',claude:'claude-color',cursor:'cursor',antigravity:'antigravity-color',ollama:'ollama',gemini:'gemini-color'}
const access=[['read','Lecture'],['edit','Modification']]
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
  return out
}
function automatic(o){
  return {...o,engine:'',model:'',account:'',machine:'',effort:'',service:'',reason:''}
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
function machineSelect(rows,o){
  const candidates=activeRows(rows,o,['machine','account'])
  const machines=unique([...candidates.map(r=>r.machine),o.machine])
  return select('machine','Machine',[['','Automatique'],...machines.map(m=>{
    const any=candidates.some(r=>r.machine===m&&!r.disabled)
    return [m,displayMachine(m)+(any?'':' · indisponible'),!any]
  })],o.machine,'data-tip="Choisir la machine de la prochaine mission. Vos fichiers et le terminal restent sur le poste du fil."')
}
function accountSelect(rows,o){
  const candidates=activeRows(rows,o,['account'])
  const choices=connectionOptions(candidates,o.account)
  return select('account','Abonnement',[['','Automatique'],...choices],o.account,
    'data-tip="En automatique, Bridget choisit une connexion disponible. Un choix dans la liste demande cette connexion. Les connexions du même abonnement partagent le quota indiqué."')
}

export function connections(r){
  if(r.connections.length<2)return ''
  const machines=unique(r.connections.map(c=>c.machine))
  const text=machines.length===r.connections.length?machines.length+' machines':r.connections.length+' connexions'
  const distinct=unique(r.connections.map(accountName)).length>1
  return '<details class="sharedQuota"><summary data-tip="Bridget rattache ces connexions au même abonnement. Les pourcentages restants ne s’additionnent pas.">'+
    'Quota commun · '+text+'</summary>'+r.connections.map(c=>'<div>'+esc(displayMachine(c.machine))+(distinct?' · '+esc(accountName(c)):'')+
      (c.disabled?' · indisponible':c.fresh?'':' · à vérifier')+'</div>').join('')+'</details>'
}

function limits(rows,o){
  const readable=subscriptionSummary(activeRows(rows,o).filter(r=>!r.disabled))
  if(!readable.length)return ''
  const showEngine=unique(readable.map(r=>r.engine)).length>1
  const who=r=>(showEngine?engineName(r.engine)+' · ':'')+accountName(r)+(r.connections.length>1?'':' · '+displayMachine(r.machine))
  if(readable.length===1){
    const r=readable[0]
    return '<div class="quotaRow">'+(o.account?'':'<b>'+esc(accountName(r))+'</b>')+connections(r)+allowance(r)+'</div>'
  }
  const known=readable.filter(r=>r.quotaGroup).length
  const missing=readable.length-known
  const empty=readable.filter(r=>r.exhausted).length
  const label=[known?known+' abonnement'+(known>1?'s':''):'',
    missing?missing+' connexion'+(missing>1?'s':'')+(readable.some(r=>r.usageUnavailable)?' · quotas indisponibles':' sans relevé'):'',
    empty?empty+(empty===1?' quota épuisé':' quotas épuisés'):''].filter(Boolean).join(' · ')
  const headers=unique(readable.flatMap(r=>r.windows.map(w=>w.label)))
  const comparable=headers.length>0&&headers.length<=2&&readable.every(r=>r.connections.length===1&&!r.hasCredits&&!r.stale&&r.windows.length===headers.length&&
    r.windows.every(w=>!w.blocked&&Number.isFinite(w.percent)))
  const table=comparable?'<table class="balances"><thead><tr><th>Restant</th>'+headers.map(t=>
    '<th>'+esc(t.replace(/(\d)([hj])\b/g,'$1 $2'))+'</th>').join('')+'</tr></thead><tbody>'+readable.map(r=>{
      const name=who(r)
      return '<tr><th scope="row" data-tip="'+esc(name)+'">'+esc(name)+'</th>'+headers.map(t=>{
        const w=r.windows.find(w=>w.label===t)
        if(!w)return '<td>Inconnu</td>'
        const info='Relevé de Bridget du '+stamp(r.observed*1000)+(w.resets?'. Renouvellement prévu le '+stamp(w.resets*1000):'')+'.'
        return '<td data-tip="'+esc(info)+'" class="'+(w.percent<=10?'warnValue':'')+'">'+
          esc(clamp(w.percent,0,100).toLocaleString('fr-FR',{maximumFractionDigits:1}))+' %</td>'
      }).join('')+'</tr>'
    }).join('')+'</tbody></table>':readable.map(r=>
      '<div class="quotaRow"><b>'+esc(who(r))+'</b>'+connections(r)+allowance(r)+'</div>').join('')
  return '<details class="quotaMore"><summary data-tip="Comparer les relevés des abonnements compatibles. Le reçu indiquera les changements signalés par Bridget.">'+label+'</summary>'+table+'</details>'
}
function permitted(p,opts){
  const restricted=p?.settings.readOnly
  const guarded=restricted?access.slice(0,1):access
  return select('access','Autorisation',guarded,restricted?'read':opts.access||'read','data-tip="Lecture pour examiner. Modification pour demander un travail qui écrit. Les règles de la machine et de Bridget continuent de s’appliquer."')+
    select('workspace','Dossier',[['','Automatique'],['shared','Dossier du projet'],['worktree','Isolé avec Git']],opts.workspace,
      'data-tip="En automatique, une mission de modification dans un dépôt Git utilise un dossier de travail isolé. Le terminal de ce bureau reste dans le dossier du projet."')
}
function extra(rows,o,p,strict){
  const serviceValues=unique(activeRows(rows,o,['service']).flatMap(r=>r.services))
  const service=serviceValues.length?select('service','Service',[['','Automatique'],...serviceValues.map(t=>[t,choice(services,t)])],o.service):''
  return '<div class="pairFields">'+machineSelect(rows,o)+accountSelect(rows,o)+'</div>'+limits(rows,o)+
    '<div class="pairFields">'+permitted(p,o)+service+'</div>'+
    (o.model&&!o.machine?check('strict','Imposer ce modèle',strict,'Sans cette contrainte, Bridget peut chercher un autre compte compatible si le quota est épuisé.'):'')+
    (o.machine||strict?input('reason',o.machine?'Pourquoi cette machine ?':'Pourquoi ce modèle ?',o.reason,
      'maxlength="240" minlength="12" placeholder="12 caractères minimum" required')+
      note('Ce choix strict empêche la bascule automatique en cas de quota épuisé.'):'')+
    check('resume','Attendre le renouvellement du quota',o.resume,'Si la réserve est épuisée, demander à Bridget de reprendre à la recharge quand c’est possible. Sans cette option, Bridget applique la règle du projet.')
}
function anchorPicker(root,trigger,central){
  const r=trigger.getBoundingClientRect()
  const w=Math.min(central?760:790,innerWidth-24)
  root.style.width=w+'px'
  root.style.left=clamp(central?(innerWidth-w)/2:r.right-w,12,innerWidth-w-12)+'px'
  const top=central?innerHeight-30:r.top-10
  root.style.maxHeight=Math.max(280,top-12)+'px'
  root.style.top='auto'
  if(central){
    root.style.bottom='auto'
    root.style.top='50%'
    root.style.transform='translateY(-50%)'
  }else root.style.bottom=Math.max(12,innerHeight-top)+'px'
}
function selectButton(action,value,body,on,tip,disabled=false,cls=''){
  return '<button type="button" class="pickRow '+cls+(on?' selected':'')+'" data-pick="'+action+'" data-value="'+esc(value)+'" aria-pressed="'+on+
    '" aria-label="'+esc(tip.split('.')[0])+'" data-tip="'+esc(tip)+'" '+(disabled?'disabled':'')+'>'+body+(on&&action!=='engine'?icon('Check',15):'')+'</button>'
}
export function modelLabel(name){
  return String(name).replace(/^(gpt|glm)-/i,m=>m.toUpperCase()).replace(/(^|-)([a-z])/g,m=>m.toUpperCase())
}
function modelList(rows,o,query,pinned){
  const seen=new Set()
  const entries=[]
  const usable=activeRows(rows,{...o,engine:''},['model','effort','service','machine','account'])
  const keysInUse=new Set(usable.filter(r=>!r.disabled).map(r=>r.engine+'/'+r.model))
  for(const r of rows){
    const key=r.engine+'/'+r.model
    if(seen.has(key)||(o.engine&&r.engine!==o.engine)||(pinned&&!(s.prefs.savedModels||[]).includes(key))||
       !fold(r.model+' '+r.engine).includes(fold(query)))continue
    seen.add(key)
    const model=modelLabel(r.model)
    const favorite=(s.prefs.savedModels||[]).includes(key)
    const unavailable=!keysInUse.has(key)
    entries.push('<div class="modelOption">'+
      selectButton('model',JSON.stringify([r.engine,r.model]),provider(r.engine)+'<span>'+esc(model)+'</span>',o.model===r.model&&o.engine===r.engine,
        model+'. '+engineName(r.engine)+(unavailable?' indisponible.':' · Choisir ce modèle.'),unavailable)+
      selectButton('favorite',key,icon('Star',14),favorite,(favorite?'Retirer des favoris':'Ajouter aux favoris')+'. '+model,false,'star')+'</div>')
  }
  return (!pinned&&!query?selectButton('auto','',icon('Shuffle')+'<span>Modèle automatique</span>',!o.model,'Laisser Bridget choisir le modèle compatible avec vos réglages.'):'')+
    entries.join('')+(!entries.length&&(pinned||query)?note('Aucun modèle correspondant.'):'')
}
function agentLine(chosen){
  const items=s.agents.filter(a=>a.project===s.p.id&&(!a.custody||a.custody==='active'))
  return items.length>1?'<label class="inlineSelect">'+icon('UserRound',15)+'<select name="target" aria-label="Destinataire" data-tip="Changer de destinataire dans ce fil. Vous pourrez choisir le contexte avant le prochain envoi.">'+
    options(items.map(a=>[a.id,a.id===chosen.id&&a.id===s.f.target?'Changer d’agent':a.name]),chosen.id)+'</select></label>':
    button('newAgent','UserRoundPlus','Ajouter un agent','Créer ou rattacher un autre agent pour ce projet.','small',s.p.id)
}

function localOptions(models,o){
  return '<div class="localList">'+(models.length?models.map(name=>selectButton('localModel',name,provider('ollama')+'<span>'+esc(name)+'</span>',
    o.localModel===name,name+'. Utiliser ce modèle installé sur le poste du fil.')).join(''):note('Aucun modèle conversationnel installé dans Ollama.'))+'</div>'
}

async function openPicker({trigger,p=s.p,base,options:initial,onChange,direct=false,saved}){
  if(!trigger||direct&&(!s.f||s.f.archived))return
  if($('#popup.picker')){dismiss();return}
  const thread=direct?s.f:null
  let chosen=direct?agent(saved?.chosen)||target():{kind:'auto'}
  let o=saved?{...saved.options}:{...base,...initial}
  if(p?.settings.readOnly)o.access='read'
  let rows=[],models=[],failed='',loading=false,round=0,query=saved?.query||'',pinned=saved?.pinned||false
  let expiryTimer,until
  let strict=saved?.strict??Boolean(o.model&&o.reason&&!o.machine)
  const root=popup(trigger,'','picker')
  if(direct)trigger.setAttribute('aria-expanded','true')
  root.setAttribute('role','dialog')
  root.setAttribute('aria-label',direct?'Choisir le destinataire et le modèle':'Réglages d’exécution')
  const parent=trigger.closest('dialog')
  if(parent&&!parent.contains(root))parent.append(root)
  root.reposition=()=>anchorPicker(root,trigger,!direct)
  root.reposition()
  const isLive=()=>root.isConnected&&(!direct||s.f?.id===thread.id)
  const currentBase=()=>direct?defaults(chosen,p):base
  function report(message){
    $('.pickError',root).innerHTML=errorHtml(message)
    $('.pickError',root).scrollIntoView({block:'nearest'})
  }
  async function load(force=false){
    const token=++round
    rows=[]
    models=[]
    failed=''
    loading=false
    if(chosen.kind==='contact'){draw();return}
    if(chosen.kind==='auto'&&!enabled('bridget',p)){
      failed='Bridget est désactivé pour ce projet. Choisissez un agent local ou activez Bridget sur le poste du projet.'
      draw()
      return
    }
    loading=true
    draw()
    try{
      const data=await (chosen.kind==='local'?api.models():api.catalogue({id:p.id,force}))
      if(token!==round||!isLive())return
      if(chosen.kind==='local')models=data
      else{
        rows=data
        until=quotaExpiry(rows)
        if(direct)rememberQuota(p,rows)
      }
    }catch(e){if(token===round){failed=e.message;if(direct&&isLive())rememberQuota(p,[])}}
    if(token===round){loading=false;draw()}
  }
  function draw(){
    if(!isLive())return
    const auto=chosen.kind==='auto'
    const contact=chosen.kind==='contact'
    const local=chosen.kind==='local'
    const oldList=$('.modelList',root)?.scrollTop||0
    const oldOpts=$('.pickOptions',root)?.scrollTop||0
    const current=document.activeElement?.name
    const origin=direct?agentLine(chosen):''
    let html='<div class="pickTop">'+origin+
      (auto?'<label class="modelSearch">'+icon('Search')+'<input autocomplete="off" type="search" value="'+esc(query)+'" name="query" aria-label="Rechercher un modèle" placeholder="Rechercher un modèle"></label>':'<div class="gap"></div>')+
      (!contact?button('refreshCatalog','RefreshCw','','Relire les modèles et les quotas de la source.','small'):'')+
      button('dismiss','X','','Fermer le sélecteur sans modifier le prochain envoi.','small')+'</div>'
    if(loading)html+=waiting(local?'Lecture des modèles installés':'Lecture du catalogue et des abonnements')
    else if(contact)html+=contactOptions(p)
    else{
      if(failed)html+=errorHtml(failed)
      if(local)html+=localOptions(models,o)
      if(auto){
        const names=unique(rows.map(r=>r.engine))
        const choices=activeRows(rows,o,['effort','service','account','machine'])
        const available=unique(choices.flatMap(r=>r.efforts))
        const levels=available.length?'<div class="effortGroup"><span>Effort</span><div class="effortList">'+[['','Auto'],...available.map(k=>[k,effortName(k)])].map(([value,label])=>
          selectButton('effort',value,esc(label),(!value&&!o.effort)||value===o.effort,'Effort '+label+'. Les niveaux proviennent du catalogue pour ce modèle.')).join('')+'</div></div>':''
        html+='<div class="pickBody"><div class="providers">'+
          selectButton('pinned','',icon('Star',19),pinned,'Modèles favoris. Afficher uniquement les favoris enregistrés sur le poste du fil.')+
          selectButton('engine','',icon('Layers',19),!o.engine&&!pinned,'Tous les moteurs. Laisser Bridget choisir le moteur.')+
          names.map(id=>selectButton('engine',id,provider(id,21),o.engine===id&&!pinned,engineName(id)+'. Filtrer les modèles de ce moteur.')).join('')+
          '</div><div class="modelList">'+modelList(rows,o,query,pinned)+'</div><div class="pickOptions">'+levels+
          extra(rows,o,p,strict)+'</div></div>'
      }
    }
    const changing=direct&&chosen.id!==thread.target
    const confirmable=contact?changing:local?!!o.localModel&&!failed:true
    html+='<div class="pickError" role="alert"></div><div class="pickEnd">'+
      (auto?selectButton('reset','',icon('RotateCcw',14)+'Choix automatique',false,'Retirer les contraintes de moteur, machine, modèle et compte. Garder les autorisations.'):'')+
      (direct&&(auto||contact&&stations?.measurements)?'<button type="button" class="bt small pickLimits" data-pick="limits" data-tip="Comparer les réserves et les agents concernés. Revenir ici sans appliquer les choix.">'+icon('Gauge',15)+'<span>Limites</span></button>':'')+
      '<span class="gap"></span>'+(direct&&auto&&!loading&&rows.length?forecast(rows,o,chosen,p):'')+
      (contact&&!changing?'':'<button type="button" class="bt primary" data-pick="apply" '+(loading||!confirmable?'disabled':'')+'>'+
      (changing?'Préparer la passation':direct&&thread.messages.length?'Vérifier le changement':'Appliquer')+'</button>')+'</div>'
    root.innerHTML=html
    if($('.modelList',root))$('.modelList',root).scrollTop=oldList
    if($('.pickOptions',root))$('.pickOptions',root).scrollTop=oldOpts
    if(current==='query')$('[name=query]',root)?.focus()
    clearTimeout(expiryTimer)
    const indicator=$('.pickForecast',root)
    if(indicator&&until){
      const expire=()=>{
        if(!indicator.isConnected)return
        indicator.textContent='Relevé à actualiser'
        indicator.dataset.tip='Le dernier relevé a expiré. Actualisez les quotas avant de choisir. Vos réglages restent inchangés.'
        indicator.classList.remove('ovIssue')
      }
      if(until<=Date.now())expire()
      else expiryTimer=setTimeout(expire,until-Date.now())
    }
    root.reposition()
    webVisibility()
  }
  function ensureCompatible(){
    const candidates=activeRows(rows,o)
    const anyAxis=axes.some(k=>o[k])
    if((o.machine||strict)&&(o.reason||'').trim().length<12)throw Error('Expliquez ce choix en douze caractères ou plus.')
    if(anyAxis&&!candidates.some(r=>!r.disabled))throw Error('Combinaison indisponible. Retirez une contrainte ou revenez au choix automatique.')
    if(o.account&&!candidates.some(r=>!r.disabled&&!r.exhausted))throw Error('Cet abonnement est épuisé. Choisissez un autre compte ou laissez Bridget décider.')
  }
  async function apply(){
    if(chosen.kind==='auto')ensureCompatible()
    if(chosen.kind==='local'&&!models.includes(o.localModel))throw Error('Choisissez un modèle installé.')
    const next=chosen.kind==='contact'?{}:deltas(o,currentBase())
    if(!direct){
      await onChange(next)
      dismiss()
      return
    }
    if(!isLive())return dismiss()
    const changed=thread.target!==chosen.id||keys.some(k=>(thread.options[k]??null)!==(next[k]??null))
    if(!changed){dismiss();return}
    dismiss()
    if(thread.messages.length||thread.target!==chosen.id)return handoff(thread,chosen,next)
    return change(thread,chosen,next,'')
  }
  root.addEventListener('input',e=>{
    if(e.target.name==='query'){
      query=e.target.value
      const list=$('.modelList',root)
      if(list)list.innerHTML=modelList(rows,o,query,pinned)
    }
    if(e.target.name==='reason')o.reason=e.target.value
  })
  root.addEventListener('change',e=>{
    const el=e.target
    if(el.name==='target'){
      chosen=agent(el.value)
      o=chosen.id===thread.target?runtime():defaults(chosen,p)
      if(p?.settings.readOnly)o.access='read'
      strict=Boolean(o.model&&o.reason&&!o.machine)
      load().catch(fail)
    }else if(el.name==='strict'){
      strict=el.checked
      o.reason=''
      draw()
      if(strict)$('[name=reason]',root)?.focus()
    }else if(['machine','account','service','access','workspace','resume'].includes(el.name)){
      o[el.name]=el.type==='checkbox'?el.checked:el.value
      if(el.name==='machine'){o.reason='';strict=false}
      draw()
      if(o.account&&!activeRows(rows,o).some(r=>!r.disabled&&!r.exhausted))report('Ce compte reste imposé. Choisissez une combinaison compatible ou remettez l’abonnement en automatique.')
    }
  })
  root.addEventListener('click',async e=>{
    if(e.target.closest('[data-act=refreshCatalog]')){
      e.stopPropagation()
      await load(true)
      return
    }
    const b=e.target.closest('[data-pick]')
    if(!b||b.disabled)return
    hideHint()
    const {pick,value}=b.dataset
    try{
      if(pick==='limits'&&direct){
        const selection={chosen:chosen.id,options:{...o},strict,pinned,query,expanded:$('.quotaMore',root)?.open,
          scroll:$('.pickOptions',root)?.scrollTop,models:$('.modelList',root)?.scrollTop}
        s.limitSelection=chosen.kind==='auto'?selection:null
        s.usage.tab='limits'
        s.usage.scope=chosen.kind==='auto'&&enabled('bridget',p)?'project':'all'
        await go('destination','usage',{picker:()=>{
          if(s.f?.id!==thread.id||s.f?.target!==thread.target||s.f?.generation!==thread.generation||
            JSON.stringify(s.f?.options)!==JSON.stringify(thread.options))throw Error('Le destinataire ou les choix du fil ont changé. Vérifiez le prochain envoi.')
          return openPicker({trigger:$('.route'),base:defaults(),options:s.f.options,direct:true,saved:selection})
        }})
        return
      }
      if(pick==='apply'){
        b.disabled=true
        try{await apply()}finally{b.disabled=false}
        return
      }
      if(pick==='reset'){strict=false;o=automatic(o)}
      if(pick==='engine'){
        if(o.account&&value&&!rows.some(r=>r.engine===value&&r.account===o.account)){
          report('Ce moteur n’utilise pas le compte imposé. Repassez d’abord l’abonnement en automatique.')
          return
        }
        strict=false
        o={...o,engine:value,model:'',effort:'',service:'',reason:o.machine?o.reason:''}
        query=''
        pinned=false
      }
      if(pick==='pinned'){pinned=!pinned;query=''}
      if(pick==='auto'){strict=false;o={...o,model:'',effort:'',service:'',reason:o.machine?o.reason:''}}
      if(pick==='model'){
        const [engine,model]=JSON.parse(value)
        const next={...o,engine,model,effort:'',service:''}
        if(!activeRows(rows,next).some(r=>!r.disabled)){
          report('Ce modèle est incompatible avec la machine ou le compte choisi. Remettez le champ concerné en automatique.')
          return
        }
        if(!o.machine&&(o.engine!==engine||o.model!==model)){strict=false;next.reason=''}
        o=next
      }
      if(pick==='effort')o.effort=value
      if(pick==='localModel')o.localModel=value
      if(pick==='favorite'){
        const entries=new Set(s.prefs.savedModels||[])
        if(entries.has(value))entries.delete(value)
        else entries.add(value)
        s.prefs=await api.settings({prefs:{...s.prefs,savedModels:[...entries]}})
      }
      draw()
    }catch(e){if(root.isConnected)report(e);else fail(e)}
  })
  await load()
  if(isLive()&&saved){
    if(saved.expanded&&$('.quotaMore',root))$('.quotaMore',root).open=true
    if($('.pickOptions',root))$('.pickOptions',root).scrollTop=saved.scroll||0
    if($('.modelList',root))$('.modelList',root).scrollTop=saved.models||0
  }
  if(isLive())$('[name=query]',root)?.focus({preventScroll:true})
}

function description(a,o){
  return a.kind==='local'?o.localModel||'Modèle à choisir sur le poste du fil':a.kind==='contact'?'Session existante sur Bridget':
    [engineName(o.engine),o.model,effortName(o.effort),o.machine&&displayMachine(o.machine),o.account?'Compte demandé':'Abonnement automatique',o.access==='edit'?'Modification':'Lecture'].filter(Boolean).join(' · ')
}
async function change(f,a,opts,context){
  if(f.id!==s.f?.id||f.target!==s.f.target||s.sending)throw Error('La conversation a changé. Vérifiez le destinataire.')
  await go('save')
  await api.changeTarget({id:f.id,target:a.id,options:opts,context})
  await go('reload')
  toast('Choix enregistré. Aucun message envoyé.')
  $('#msg')?.focus()
}
async function handoff(f,a,opts){
  const updating=a.id===f.target
  const unfinished=s.jobs.filter(j=>j.thread===f.id)
  const excerpt=f.handoff||await api.context({id:f.id})
  if(f.id!==s.f?.id)return
  const confirm=formDialog(updating?'Vérifier le prochain envoi':'Passer la suite à '+a.name,
    '<div class="handoffRoute">'+provider(a.kind==='local'?'ollama':a.kind==='contact'?'contact':({...defaults(a),...opts}).engine,22)+
    '<div><b>'+esc(a.name)+'</b><small>'+esc(description(a,{...defaults(a),...opts}))+'</small></div></div>'+
    (unfinished.length?'<div class="problem">'+icon('Clock3')+'Les demandes en attente restent auprès de leurs destinataires. Leurs réponses reviendront ici.</div>':'')+
    (a.mandate?'<details><summary>Consignes du profil jointes au message</summary><p class="copyable">'+esc(a.mandate)+'</p></details>':'')+
    (excerpt?check('include','Transmettre cet extrait au prochain envoi',!!f.handoff,'Seul le texte coché et relu sera joint comme contexte au prochain message.')+
    '<div class="excerpt" '+(f.handoff?'':'hidden')+'>'+area('context','Extrait modifiable',excerpt,'maxlength="12000"')+'</div>':'')+
    (f.draft.files.length?note('Pièces prévues pour le prochain envoi · '+f.draft.files.map(x=>x.name).join(', ')):'')+
    note('Le titre, le groupe, les messages et le brouillon restent ici. Les fichiers non joints et le terminal restent sur le poste du fil. La prochaine demande ne partira qu’avec le bouton d’envoi.')+
    (updating&&a.kind!=='contact'?note('Sans extrait, ce profil peut retrouver ses propres échanges récents. Les choix ponctuels expirent après le prochain envoi.'):
      note('Seul le destinataire de la suite change. Il peut déjà connaître ses propres échanges.')),
    'Appliquer sans envoyer',v=>change(f,a,opts,v.include?v.context.trim():''),'wide')
  if(confirm.elements.include)confirm.elements.include.onchange=e=>{$('.excerpt',confirm).hidden=!e.target.checked}
}
async function defaultsEditor({host,options:initial,project:p,base,onChange}){
  const opts={...base,...initial}
  if(p?.settings.readOnly)opts.access='read'
  const data=[
    ['Moteur',engineName(opts.engine)],['Modèle',opts.model||'Automatique'],['Effort',effortName(opts.effort)||'Automatique'],
    ['Machine',displayMachine(opts.machine)||'Automatique'],['Abonnement',opts.account?accountName({label:opts.account}):'Automatique'],
    ['Autorisation',opts.access==='edit'?'Modification':'Lecture'],['Dossier',({shared:'Partagé',worktree:'Isolé'})[opts.workspace]||'Automatique']
  ]
  if(opts.service)data.push(['Service',choice(services,opts.service)])
  host.innerHTML='<div class="bar"><h3>Exécution par défaut</h3>'+(Object.keys(initial).length?'<button type="button" class="bt small textlink resetDefaults">Hériter</button>':'')+'</div>'+
    '<div class="defaultRows">'+data.map(([label,value])=>'<button type="button" data-popup="true" class="defaultRow" data-tip="Régler '+esc(label.toLowerCase())+' et les choix compatibles pour les prochaines missions."><span>'+
      esc(label)+'</span><b>'+esc(value)+'</b>'+icon('ChevronRight',14)+'</button>').join('')+'</div>'
  for(const el of all('.defaultRow',host))el.onclick=()=>openPicker({trigger:el,p,base,options:initial,onChange}).catch(fail)
  const reset=$('.resetDefaults',host)
  if(reset)reset.onclick=()=>Promise.resolve(onChange({})).catch(fail)
}
export function startPicker(){
  register({
    picker:()=>s.f?openPicker({trigger:$('.route'),base:defaults(),options:s.f.options,direct:true}):null,
    managedTarget(id){
      const a=agent(id)
      if(!s.f||!a||a.project!==s.f.project||a.kind!=='auto')throw Error('Profil indisponible pour ce projet.')
      dismiss()
      return openPicker({trigger:$('.route'),base:defaults(),options:s.f.options,direct:true,
        saved:{chosen:a.id,options:defaults(a,s.p)}})
    },
    defaultsEditor,
    reviewHandoff:()=>handoff(s.f,target(),s.f.options),
    async backTarget(){
      if(!s.f||s.sending)return
      await go('save')
      await api.back({id:s.f.id})
      await go('reload')
      $('#msg')?.focus()
      toast('Choix précédent rétabli. Aucun message relancé.')
    }
  })
}

function contactOptions(p){
  const managed=s.agents.filter(a=>a.project===p?.id&&a.kind==='auto'&&(!a.custody||a.custody==='active'))
  const enabledHere=enabled('bridget',p)
  const next=managed.length===1?button('managedTarget','Shuffle','Passer la suite à '+managed[0].name,
    'Examiner les réglages de cet agent, puis choisir le contexte. Rien ne sera envoyé.','outlined small',managed[0].id):
    managed.length?note('Dans la liste en haut, choisissez un profil géré par Bridget pour lui passer la suite.'):
    remote()?note('Pour passer la suite à un profil géré par Bridget, créez ce profil sur '+(station?.label||'le poste du projet')+'.'):
    button('managedNew','UserRoundPlus','Créer un profil pour la suite',
      'Choisir le nom et les consignes. Vous pourrez ensuite décider de l’extrait à transmettre, sans quitter cet échange.','outlined small',p.id)
  return '<div class="fixedTarget stack">'+note('Cette conversation rejoint un agent déjà ouvert. Sa session fixe le moteur, le compte et la machine.')+
    (enabledHere?next+'<div>'+button('delegate','Workflow','Confier une mission distincte',
      'Choisir le moteur et l’abonnement d’un sous-agent. Votre brouillon reste ici.','small')+'</div>':
    remote()?note('La liaison avec Bridget est désactivée pour ce projet. Elle se règle sur '+(station?.label||'le poste du projet')+'.'):
    button('settings','Plug','Liaisons du projet','Voir les conditions d’utilisation de Bridget dans ce dossier.','outlined small','project'))+'</div>'
}
function scopeOf(key,o,chosen,p){
  const pending=chosen.id===s.f?.target?s.f.options:{}
  const layers=[['Prochain envoi',pending],['Agent',chosen.options],['Projet',p.settings.runtime],['Préférences générales',s.prefs.runtime]]
  const own=layers.find(([,value])=>value&&Object.hasOwn(value,key))
  return own&&(own[1][key]||'')===(o[key]||'')?own[0]:o[key]||own?'Prochain envoi':'Automatique'
}
function prediction(rows,o){
  const {type,row}=suggestion(rows,o)
  if(type==='blocked')return {title:'Compte indisponible',warning:true,help:'Le compte imposé ne convient plus. Modifiez le choix ou revenez en automatique.'}
  if(type==='incompatible')return {title:'Choix indisponible',warning:true,help:'Aucune connexion compatible. Retirez une contrainte ou actualisez les comptes.'}
  if(type==='exhausted')return {title:'Quotas épuisés',warning:true,help:'Les limites signalées concernent cette sélection. Voyez les renouvellements dans Limites.'}
  if(!row)return {title:type==='manual'?'Compte imposé':'Compte auto',help:type==='manual'?'Le compte est imposé.':'Bridget choisira parmi les connexions compatibles à l’admission. Aucun choix unique ne peut être confirmé maintenant.'}
  const name=accountName(row)
  const win=!row.stale&&row.windows.find(w=>Number.isFinite(w.percent)&&!w.blocked)
  const left=win?' · '+clamp(win.percent,0,100).toLocaleString('fr-FR',{maximumFractionDigits:1})+' % sur '+win.label.replace(/(\d)([hj])\b/g,'$1 $2'):''
  const help=(type==='recommended'?'Bridget recommande cet abonnement pour le moteur et les choix indiqués. La disponibilité sera revérifiée à l’admission.':
    'Vous avez imposé ce compte. Bridget ne peut pas lui en substituer un autre.')+
    (row.stale?' Relevé ancien.':row.observed?' Part restante relevée le '+stamp(row.observed*1000)+'.':'')
  return {title:(type==='recommended'?'Auto · ':'')+name+left,quota:left.slice(3),help}
}
function forecast(rows,o,chosen,p){
  const r=prediction(rows,o)
  const tip=r.help+'\nAbonnement · '+scopeOf('account',o,chosen,p)+'\nModèle · '+scopeOf('model',o,chosen,p)+
    '\nMachine · '+scopeOf('machine',o,chosen,p)+'\nAutorisation · '+(p.settings.readOnly?'Lecture imposée par le projet':scopeOf('access',o,chosen,p))
  return '<span class="pickForecast '+(r.warning?'ovIssue':'')+'" tabindex="0" data-tip="'+esc(tip)+'">'+esc(r.title)+'</span>'
}
function quotaExpiry(rows){
  return rows.reduce((time,r)=>!r.stale&&r.validUntil?Math.min(time,r.validUntil*1000):time,Date.now()+45000)
}
let badgeTimer
export function rememberQuota(p,rows){
  if(p?.id!==s.p?.id||!p||s.offline||!enabled('bridget',p))return
  clearTimeout(badgeTimer)
  if(s.quota?.rows!==rows||s.quota?.project!==p.id)s.quota={project:p.id,rows,until:quotaExpiry(rows)}
  const spot=$('.routeQuota')
  if(!spot)return
  const r=rows.length&&target()?.kind==='auto'&&enabled('bridget',p)?prediction(rows,runtime()):null
  spot.textContent=r?.title||''
  if(r?.quota){
    const who=document.createElement('span')
    who.textContent=r.title.slice(0,-r.quota.length)
    spot.replaceChildren(who,r.quota)
  }
  spot.classList.toggle('ovIssue',!!r?.warning)
  spot.hidden=!r
  spot.dataset.tip=r?r.title+'\n'+r.help:''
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
