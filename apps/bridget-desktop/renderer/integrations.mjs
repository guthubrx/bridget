import { $,all,state as s,api,esc,icon,button,go,register,toast,fold,note,row,errorHtml,empty,waiting,
  formDialog,check,fail,enabled,dialog,stamp,actForm,submit } from './ui.mjs'
import { current,remote } from './client.mjs'
import { prose } from './conversation.mjs'

const stages={a_faire:'À faire',a_faire_plus_tard:'Plus tard',en_cours:'En cours',sur_main:'Intégré',en_prod:'En service',
  en_attente:'En attente',termine:'Terminé',annule:'Annulé',bloque:'Bloqué',fait:'Fait',a_valider:'À valider'}
const stateText=value=>typeof value==='string'?(Object.hasOwn(stages,value)?stages[value]:value.replaceAll('_',' ')):''
const block=(title,text)=>text?'<section class="sourceBlock"><h3>'+esc(title)+'</h3>'+prose(text)+'</section>':''
const provider=()=>current?.label||'le poste propriétaire'
const off=k=>note('Cette liaison est désactivée pour ce dossier.')+(remote()?'':button('settings','Plug','Paramètres du projet','Voir les réglages de '+k+'.','outlined','project'))
export const heading=(name,tip)=>'<div class="bar"><h2>'+esc(name)+'</h2>'+button('renderPanel','RefreshCw','',tip)+'</div>'
function proofs(items){
  return items?.length?'<section class="sourceBlock"><h3>Preuves et livrables</h3>'+items.map(x=>prose(x)).join('')+'</section>':''
}
function visuals(entries,project){
  return entries.map(item=>'<div class="proofPair">'+(item.caption?'<p>'+esc(item.caption)+'</p>':'')+
    '<div class="line wrap">'+item.files.map((file,index)=>button('source','Image',file.label,
      'Charger cette image depuis Kairn. Elle reste hors du message.','outlined small',
      JSON.stringify({project,name:item.caption||'Preuve visuelle',files:item.files,index}))).join('')+'</div></div>').join('')
}
function records(entries,project){
  return entries.map(item=>'<details class="record"><summary>'+icon('BookOpenText',15)+'<span>'+esc(item.title||'Connaissance du projet')+'</span></summary>'+
    (item.date?note(String(item.date).slice(0,10)):'')+block('Conclusion',item.content)+block('Limites',item.limits)+proofs(item.proofs)+visuals(item.visuals,project)+
    item.pieces.map(v=>button('source','FileText',v.name,'Voir cette pièce depuis Kairn. Aucune copie dans le message.','outlined small',JSON.stringify({media:v.media,project,name:v.name}))).join('')+
    (item.content?'<button type="button" class="bt small outlined insertRecord" data-tip="Ajouter cette conclusion au brouillon pour la relire avant envoi.">'+icon('CornerDownLeft',14)+'Ajouter au message</button>':'')+'</details>').join('')
}
function wireRecords(host,items){
  all('.record',host).forEach((el,i)=>{
    const b=$('.insertRecord',el)
    if(b)b.onclick=()=>go('insert',items[i].content).catch(fail)
  })
}
async function memory(host,p){
  host.innerHTML='<form class="line"><input class="textBox grow" type="search" aria-label="Rechercher dans les connaissances" name="query" placeholder="Sujet, décision, livrable…">'+submit('Chercher')+'</form><div class="stack memoryResults"></div>'
  const output=$('.memoryResults',host)
  let request=0
  async function search(query,offset=0){
    const token=++request
    output.innerHTML=waiting('Recherche dans Kairn')
    try{
      const data=await api.searchKnowledge({id:p.id,query,offset})
      if(token!==request||!host.isConnected)return
      output.innerHTML=(data.rows.length?records(data.rows,data.project):empty('Aucun résultat','Essayez un autre mot dans la mémoire de ce projet.'))+
        '<div class="bar">'+(offset?'<button type="button" class="bt small prev">'+icon('ArrowLeft')+'Précédents</button>':'')+
        (data.more&&data.rows.length?'<button type="button" class="bt small next">Suivants'+icon('ArrowRight')+'</button>':'')+'</div>'
      wireRecords(output,data.rows)
      if($('.prev',output))$('.prev',output).onclick=()=>search(query,Math.max(0,offset-15))
      if($('.next',output))$('.next',output).onclick=()=>search(query,offset+data.rows.length)
    }catch(e){if(token===request)output.innerHTML=errorHtml(e)}
  }
  actForm($('form',host),v=>search(v.query))
  await search('')
}
const summaryFor=item=>'<span class="grow"><strong>'+esc(item.title||item.id)+'</strong><small>'+esc([stateText(item.state),item.id].filter(Boolean).join(' · '))+'</small></span>'
function confirmTask(f,item,share){
  formDialog('Lier cette tâche au fil','<h3>'+esc(item.title)+'</h3>'+note([item.id,item.goal].filter(Boolean).join(' · '))+
    check('share','Donner la référence aux prochaines missions Bridget',share,'Inclure uniquement les références du projet et de la tâche dans les nouvelles missions, jamais le contenu complet de Kairn.')+
    note('Le lien est conservé sur le poste du fil. Le fil reste dans son groupe. Cette action ne modifie pas la tâche dans Kairn.'),'Lier au fil',async v=>{
      if(f.id!==s.f?.id)throw Error('Le fil sélectionné a changé.')
      await api.link({id:f.id,item:item.id,share:!!v.share})
      s.panel.mode='task'
      await go('reload')
      await go('renderPanel')
    })
}
async function choices(host,p,f,offset=0){
  if(!f){host.innerHTML=note('Choisissez une conversation avant de la relier à une tâche.');return}
  host.innerHTML=waiting('Lecture des tâches du projet')
  const {rows,total}=await api.items({id:p.id,offset})
  const matches=remote()||offset?[]:await api.suggest({id:f.id}).catch(()=>[])
  host.innerHTML='<input class="textBox" type="search" aria-label="Rechercher une tâche" placeholder="Titre ou référence de tâche"><div class="taskList"></div>'
  function paint(query){
    const text=fold(query)
    const result=$('.taskList',host)
    const filtered=rows.filter(v=>!text||fold([v.title,v.id,v.goal].join(' ')).includes(text))
    const b=v=>remote()?'<div class="hit">'+icon('ClipboardList')+summaryFor(v)+'</div>':'<button type="button" class="hit chooseTask" data-id="'+esc(v.id)+'" data-tip="Vérifier cette tâche avant de la lier à la conversation.">'+icon('ClipboardList')+summaryFor(v)+'</button>'
    result.innerHTML=(!query&&matches.length?'<h3>Titres proches du fil</h3>'+note('Propositions tirées des mots communs. Vous choisissez le lien.')+matches.map(b).join(''):'')+
      '<h3>Tâches du projet</h3>'+(filtered.map(b).join('')||empty('Aucune tâche correspondante'))+
      '<div class="bar">'+(offset?'<button class="bt prev">Précédentes</button>':'')+
      (offset+rows.length<total?'<button class="bt next">Suivantes</button>':'')+'</div>'
    for(const el of all('.chooseTask',result)){
      const item=rows.find(v=>v.id===el.dataset.id)||matches.find(v=>v.id===el.dataset.id)
      el.onclick=()=>confirmTask(f,item,item.id===f.kairn?.item&&f.kairn.share)
    }
    const change=to=>choices(host,p,f,to).catch(e=>{host.innerHTML=errorHtml(e)})
    if($('.prev',result))$('.prev',result).onclick=()=>change(Math.max(0,offset-200))
    if($('.next',result))$('.next',result).onclick=()=>change(offset+200)
  }
  $('input',host).oninput=e=>paint(e.target.value)
  paint('')
}
async function task(host,f){
  host.innerHTML=waiting('Actualisation de la tâche liée')
  let data
  try{data=await api.knowledge({id:f.id})}
  catch(e){host.innerHTML='<h3>'+esc(f.kairn.title)+'</h3>'+errorHtml(e)+note('Dernier titre conservé avec le fil.')+
    (remote()?'':button('unlink','','Dissocier','Retirer la référence locale de ce fil.','outlined'));return}
  const share=f.kairn.share
  host.innerHTML='<div><h2>'+esc(data.title)+'</h2>'+note(data.item+' · '+data.project)+'</div><div>'+
    row('Avancement',stateText(data.state))+row('Responsable',data.owner)+row('Référence transmise',share?'Nouvelles missions Bridget':'Non')+'</div>'+
    block('Objectif',data.goal)+block('Situation',data.progress)+
    (data.deliverables.length?'<section class="sourceBlock"><h3>Livrables attendus</h3><ul>'+data.deliverables.map(x=>'<li>'+esc(x)+'</li>').join('')+'</ul></section>':'')+
    block('Contexte',data.context)+block('Limites',data.limits)+block('Notes',data.notes)+proofs(data.proofs)+
    (data.visuals.length?'<section class="sourceBlock"><h3>Preuves visuelles</h3>'+visuals(data.visuals,data.project)+'</section>':'')+
    (data.knowledge.length?'<h3>Connaissances liées</h3>'+records(data.knowledge,data.project):'')+
    (data.error?errorHtml(data.error):'')+(data.more?note('D’autres résultats sont disponibles dans la mémoire du projet.'):'')+
    (remote()?'':'<div class="line wrap">'+button('kairnMode','Search','Changer de tâche','Choisir une autre tâche pour ce fil.','small outlined','choose')+
    button('unlink','Unlink','Dissocier','Retirer uniquement la référence conservée dans ce fil.','small outlined')+
    '<button class="bt small outlined adjustShare">'+icon('Settings2',14)+'Partage</button></div>')
  if(!remote())$('.adjustShare',host).onclick=()=>confirmTask(f,{id:data.item,title:data.title,goal:data.goal},share)
  wireRecords(host,data.knowledge)
}
async function kairn({host,t,p,f}){
  if(!enabled('kairn',p)){host.innerHTML=off('Kairn');return}
  const mode=t.mode==='memory'?'memory':!f?.kairn||t.mode==='choose'?'choose':'task'
  host.innerHTML=heading('Kairn','Actualiser depuis le projet Kairn sans modifier ses données.')+
    (remote()?note('Lecture depuis '+provider()+'.'+(f?.kairn?'':' Aucune tâche liée à cette conversation.')):'')+
    '<div class="line wrap segment">'+button('kairnMode','ClipboardList',remote()&&!f?.kairn?'Tâches du projet':'Tâche du fil',remote()?'Consulter les tâches disponibles sur le poste qui détient ce fil.':'Voir ou choisir la tâche liée à cette conversation.','small '+(mode!=='memory'?'isOn':''),'task')+
    button('kairnMode','BookOpen','Mémoire du projet','Chercher des décisions, livrables et connaissances dans Kairn.','small '+(mode==='memory'?'isOn':''),'memory')+'</div>'+
    '<div class="stack linked"></div>'+
    (p.settings.kairnUrl?button('link','ExternalLink','Ouvrir Kairn','Ouvrir l’adresse configurée pour ce projet.','outlined',p.settings.kairnUrl):'')
  const content=$('.linked',host)
  if(mode==='memory')return memory(content,p)
  if(mode==='choose')return choices(content,p,f)
  return task(content,f)
}
async function iris({host,p}){
  if(!enabled('iris',p)){host.innerHTML=off('Iris');return}
  const state=await api.iris({id:p.id})
  const work=typeof state.task==='string'?state.task:(state.task?.titre||state.task?.id)
  const drift=state.changed===true?'Modifications locales':state.changed===false?'Aucun changement':null
  host.innerHTML=heading('Iris','Lire à nouveau le statut du dossier dans Iris. Aucune action sur la branche.')+
    note((remote()?provider()+' · ':'')+p.root)+'<h3>'+esc(stateText(state.state)||'État du dossier')+'</h3><div>'+
    row('Dépôt',state.repo)+row('Branche',state.branch)+row('Tâche',work)+row('Dossier',drift)+row('Publication',stateText(state.mode))+
    row('Révision locale',state.source?.slice(0,12))+row('Base distante',state.base?.slice(0,12))+'</div>'+
    block('Livraison',state.delivery)+block('Prochaine action',state.next)+
    (state.url?button('link','ExternalLink','Ouvrir la demande d’intégration','Consulter la demande GitHub signalée par Iris.','outlined',state.url):note('Aucune demande d’intégration indiquée par Iris.'))+
    (state.message?'<details class="record"><summary>Message d’Iris</summary><p class="verbatim">'+esc(state.message)+'</p></details>':'')
}
function alerts({host}){
  host.innerHTML=heading('Notifications','Relire les événements conservés avec les conversations de ce poste.')+
    (s.alerts.some(a=>!a.seen)?button('readAll','CheckCheck','Tout marquer comme lu','Marquer ces notifications comme lues. Le travail et les décisions ne changent pas.','small outlined'):'')+
    (s.alerts.map(a=>'<button class="hit" data-act="open" data-id="'+esc(a.thread)+'" data-tip="Ouvrir la conversation à l’origine de cette notification.">'+
      icon(a.seen?'MailOpen':'Mail')+'<span class="grow"><strong>'+esc(a.body)+'</strong><small>'+esc(stamp(a.time))+'</small></span></button>').join('')||empty('Aucune notification'))
}
async function openPiece({media,name,project,files=[{media}],index=0}){
  const id=s.p.id
  const choice=files.length<2?'':'<div class="line wrap segment">'+files.map(f=>
    '<button type="button" class="bt small" data-tip="Voir cette version de la preuve depuis Kairn.">'+esc(f.label)+'</button>').join('')+'</div>'
  const d=dialog('Pièce Kairn',note(name)+choice+'<div class="proofView" aria-live="polite"></div>','proofWindow')
  const host=$('.proofView',d),buttons=all('.segment button',d)
  let request=0
  async function load(i){
    const token=++request
    buttons.forEach((b,j)=>{
      b.classList.toggle('isOn',i===j)
      b.setAttribute('aria-pressed',String(i===j))
    })
    host.innerHTML=waiting('Lecture de la pièce dans Kairn')
    try{
      const data=await api.source({id,project,media:files[i].media})
      if(!d.isConnected||request!==token)return
      if(!data.src){
        host.innerHTML='<pre>'+esc(data.text||'Aucun extrait textuel disponible.')+'</pre>'+(data.more?note('Affichage limité au début de la pièce.'):'')
        return
      }
      host.innerHTML='<button type="button" class="proofImage" aria-pressed="false" aria-label="Afficher ou réduire l’image en taille réelle" data-tip="Cliquez pour passer de la vue entière à la taille réelle."><img alt=""></button>'
      const control=$('button',host),img=$('img',control)
      img.alt=[name,files[i].label].filter(Boolean).join(' · ')
      img.onerror=()=>{if(token===request)host.innerHTML=errorHtml('Impossible d’afficher cette image de Kairn.')}
      img.src=data.src
      control.onclick=()=>control.setAttribute('aria-pressed',String(control.classList.toggle('actual')))
    }catch(e){if(token===request&&d.isConnected)host.innerHTML=errorHtml(e)}
  }
  buttons.forEach((b,i)=>b.onclick=()=>load(i))
  await load(index)
}
export function startIntegrations(){
  register({
    'paint-kairn':kairn,'paint-iris':iris,'paint-alerts':alerts,
    kairnMode(mode){s.panel.mode=mode;return go('renderPanel')},
    unlink(){const f=s.f;formDialog('Dissocier la tâche du fil ?',note('La fiche et ses preuves resteront dans Kairn.'),'Dissocier',async()=>{
      await api.link({id:f.id,item:null})
      s.panel.mode='choose'
      await go('reload')
      await go('renderPanel')
      toast('Lien retiré de ce fil.')
    })},
    source:raw=>openPiece(JSON.parse(raw)),
    async readAll(){await api.alertsRead();await go('refresh');await go('renderPanel')}
  })
}
