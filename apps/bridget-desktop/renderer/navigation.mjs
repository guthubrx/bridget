import { attentionJobs } from './worklist.mjs'
import { $, all, api, state as s, project, group, agent, enabled, fold, esc, stamp, avatar, icon, button, menuAction as item, register, go, doAction,
  popup, dialog, closeDialog, formDialog, select, input, area, check, submit, actForm, toast, note, errorHtml, waiting, empty, statusNames, theme, fail } from './ui.mjs'
import { fit,saveView } from './layout.mjs'
import { browser,stations,current as stationNow,remote } from './client.mjs'
import { moving,canTransfer,transferText } from './transfer.mjs'
import { mark } from './mark.mjs'

const nav=()=>$('.as-nav-stack')
// Un rafraîchissement entre l’appui et le relâchement annulerait le clic
// en remplaçant le bouton. Conserver chaque zone tant qu’elle reste identique.
const rendered=new WeakMap()
function draw(host,html){
  if(rendered.get(host)===html)return
  host.innerHTML=html
  rendered.set(host,html)
}
const agents=p=>s.agents.filter(a=>a.project===p.id)
const labels={local:'Modèle sur ce Mac',auto:'Exécution par Bridget',contact:'Agent du répertoire Bridget'}
const contextButton=(type,id,name)=>button('context','ChevronDown','','Actions de '+name+'. Également par clic droit.','ctx',type+':'+id)
const rightMenu=(type,id)=>' data-context="'+type+':'+esc(id)+'"'
const path=g=>g?(g.parent?path(group(g.parent))+' / ':'')+g.name:''
const groups=(p,exclude)=>[['','À la racine du projet'],...s.groups.filter(g=>g.project===p.id&&g.id!==exclude).map(g=>[g.id,path(g)])]
function status(j){
  return '<span class="status '+esc(j.phase)+'">'+esc(statusNames[j.phase])+'</span>'
}
function person(a,short=false){
  const current=s.f?.agent===a.id
  const hint=[a.name,labels[a.kind],path(group(a.groupId)),a.pilot?'Pilote du groupe':''].filter(Boolean).join(' · ')
  const jobs=s.jobs.filter(j=>j.owner===a.id)
  const observed=enabled('bridget',project(a.project))?(s.children.get(a.project)||[]).filter(row=>row.agent===a.id):[]
  const tasks=jobs.filter(j=>j.kind==='delegate').concat(observed)
  const active=jobs.find(j=>j.phase==='decision')||jobs.find(j=>j.kind!=='delegate')
  const badge=moving(a)?'<i class="crown" data-tip="Cette copie est en lecture seule. Consultez le transfert depuis la fiche.">'+icon(a.custody==='frozen'?'LockKeyhole':'ArrowRightLeft',14)+'</i>':active?status(active):a.pilot?'<i class="crown" data-tip="Pilote désigné dans la fiche de cet agent.">'+icon('Crown',14)+'</i>':''
  const flags=(a.favorite?'<span class="pin" aria-label="Favori">'+icon('Star',12)+'</span>':'')+
    (a.hasDraft?'<span class="hasdraft" data-tip="Cette conversation contient un brouillon.">'+icon('PencilLine',12)+'</span>':'')
  let result='<div class="aRow '+(current?'on':'')+'"'+rightMenu('agent',a.id)+'>'+
    '<button class="person" data-act="agent" data-id="'+a.id+'" aria-label="'+esc(a.name)+'" '+(current?'aria-current="true"':'')+
    ' data-tip="'+esc(hint)+'. Ouvrir le dernier fil pour écrire. Clic droit pour les autres conversations et les réglages.">'+
    avatar(a)+'<span class="nm">'+esc(a.name)+'</span>'+flags+badge+'</button>'+contextButton('agent',a.id,a.name)+'</div>'
  if(!short&&tasks.length){
    const open=!(s.view.folded||[]).includes(a.id)
    result+='<div class="sub"><div class="gRow"><button class="fold" aria-expanded="'+open+'" data-act="foldTasks" data-id="'+a.id+
      '" data-tip="Missions déléguées dans les conversations de cet agent. Ouvrir une ligne permet de lire son reçu et d’intervenir."><i class="arrow"></i>Sous-agents '+tasks.length+'</button></div>'+
      (open?'<div class="branch">'+tasks.map(j=>{
        const link=j.key?button('job','',j.question||'Mission','Voir la demande et son état dans le fil d’origine. '+j.question,'person',j.key):
          button('subagent','',j.name,'Mission confiée par '+(j.by||a.name)+', annoncée par Bridget. Voir son état et les moyens de joindre le sous-agent.','person',j.id)
        return '<div class="aRow">'+link.replace('</button>',status(j)+'</button>')+'</div>'
      }).join('')+'</div>':'')+'</div>'
  }
  return result
}
function branch(p,g=null){
  const node=g||p
  const type=g?'group':'project'
  const open=remote()?(s.view.expanded?.[node.id]??!node.collapsed):!node.collapsed
  const name=g?path(g):p.name+' · '+p.root
  const children=s.groups.filter(v=>v.project===p.id&&v.parent===(g?.id||null))
  const profiles=agents(p).filter(a=>a.groupId===(g?.id||null))
  const childrenHtml=open?profiles.map(a=>person(a)).join('')+children.map(v=>branch(p,v)).join(''):''
  const tip=(open?'Replier ':'Déplier ')+name+'. Clic droit pour classer les agents ou créer un sous-groupe.'
  return '<div class="folder '+(g?'team':'project')+'"><div class="gRow"'+rightMenu(type,node.id)+'>'+
    '<button class="fold" aria-expanded="'+open+'" data-act="'+(g?'foldGroup':'foldProject')+'" data-id="'+node.id+'" data-tip="'+esc(tip)+'">'+
    '<i class="arrow"></i>'+(g?icon(open?'FolderOpen':'Folder',14):'<span class="entity-ico">'+icon('Box',17)+'</span>')+
    '<span class="nm">'+esc(node.name)+'</span></button>'+
    (g?contextButton(type,node.id,node.name):button('context','Plus','','Ajouter un agent ou un groupe dans '+node.name+'. Choisir une action avant toute création.','plus',type+':'+p.id))+'</div>'+
    (open?'<div class="branch">'+(childrenHtml||button('newAgent','UserRoundPlus','Ajouter un agent','Créer un profil ou rattacher un agent à '+p.name+'.','fill navTool',p.id+':'+(g?.id||'')))+'</div>':'')+'</div>'
}
function hit(f){
  return '<button class="hit '+(s.f?.id===f.id?'on':'')+'" data-act="open" data-id="'+f.id+'"'+rightMenu('thread',f.id)+' data-tip="Ouvrir cette conversation. Clic droit pour la classer.">'+
    icon(f.archived?'Archive':f.favorite?'Star':'MessageSquareText')+'<span class="grow"><strong>'+esc(f.title)+'</strong><small>'+
    esc([f.name,project(f.project)?.name,stamp(f.updated)].filter(Boolean).join(' · '))+'</small></span></button>'
}
let searchTask,shownQuery='',shownOffset=0
const firstHit=()=>$('.person[data-act=agent],.hit[data-act=open]',nav())
function cancelSearch(){
  clearTimeout(searchTask?.timer)
  searchTask=null
}
function paintSearch(query,offset=query===shownQuery?shownOffset:0,defer=false){
  if(searchTask?.query===query&&searchTask.offset===offset)return
  cancelSearch()
  const field=$('#find'),panel=nav()
  const task=searchTask={query,offset}
  const current=()=>searchTask===task&&field.value.trim()===query
  const changed=query!==shownQuery||offset!==shownOffset
  // Ne laisser aucun résultat de la saisie précédente sous le pointeur.
  if(changed){
    shownQuery=query
    shownOffset=offset
    draw(panel,waiting('Recherche…'))
    panel.scrollTop=0
  }
  task.run=async()=>{
    if(task.started||!current())return
    task.started=true
    clearTimeout(task.timer)
    try{
      const q=fold(query)
      const matches=offset?[]:s.agents.filter(a=>fold(a.name+' '+a.mandate+' '+path(group(a.groupId))+' '+project(a.project).name).includes(q))
      const people=matches.length?'<div class="menuTitle">Agents</div>'+matches.map(a=>person(a,true)).join(''):''
      if(changed&&people)draw(panel,people+waiting('Recherche dans les conversations…'))
      const page=await api.list({query,archived:null,offset})
      if(!current())return
      const content=page.rows.length?'<div class="menuTitle">Conversations</div>'+page.rows.map(hit).join(''):
        offset?note('Les résultats ont changé. Revenez à la page précédente.'):people?'':note('Aucun agent ou message trouvé.')
      const top=panel.scrollTop
      draw(panel,people+content+pages('searchPage',page)+button('clear','X','Effacer','Revenir aux projets sans changer de fil.','navTool fill'))
      panel.scrollTop=top
      if(task.open&&document.activeElement===field)firstHit()?.click()
    }catch(error){
      if(current())draw(panel,errorHtml(error))
    }finally{
      if(searchTask===task)searchTask=null
    }
  }
  if(defer)task.timer=setTimeout(task.run,180)
  else return task.run()
}
function pages(action,{previous,next}){
  if(previous===null&&next===null)return ''
  return '<div class="bar">'+button(action,'ChevronLeft','Précédents','Revenir à la page précédente.','small',previous??0,previous===null?'disabled':'')+
    button(action,'ChevronRight','Suivants','Afficher la page suivante.','small',next??0,next===null?'disabled':'')+'</div>'
}
export function navigation(){
  const q=$('#find').value.trim()
  const fav=s.agents.filter(a=>a.favorite)
  if(q)paintSearch(q)
  else{
    cancelSearch()
    const scroll=shownQuery?0:nav().scrollTop
    shownQuery=''
    shownOffset=0
    draw(nav(),(fav.length?'<div class="menuTitle">Favoris</div>'+fav.map(a=>person(a,true)).join(''):'')+
      s.projects.map(p=>branch(p)).join('')+
      button('project','FolderPlus','Ouvrir un projet','Choisir un dossier sur le Mac. Les documents restent à cet emplacement.','fill navTool'))
    nav().scrollTop=scroll
  }
  const unseen=s.alerts.filter(a=>!a.seen).length
  const available=s.p!=null
  const link=(name,symbol,label,tip,n)=>button('panel',symbol,'',label+'. '+tip,s.panel?.type===name&&!s.screen?'isOn':'',name)
    .replace('</button>',n?'<span class="linkCount">'+n+'</span></button>':'</button>')
  const station=$('#station')
  if(station&&stationNow)draw(station,button('stations',s.offline?'WifiOff':'Monitor',stationNow.label+(s.offline?' · Hors ligne':''),'Poste qui conserve vos conversations. Ouvrir un autre poste sans déplacer les agents.','fill')
    .replace('</button>','<span class="gap"></span>'+icon('ChevronsUpDown',13)+'</button>'))
  const aux=(enabled('kairn')?link('kairn','Compass','Kairn','Voir la tâche du fil et consulter la mémoire de ce projet. Une liaison se confirme avant tout partage.'):'')+
    (enabled('iris')?link('iris','GitPullRequest','Iris','Lire l’état du dossier et de sa livraison dans Iris. Aucune publication.'):'')+
    (enabled('bridget')?link('directory','ContactRound','Répertoire Bridget','Retrouver un agent du projet ou d’un autre dossier, consulter les messages à classer.'):'')+
    (s.alerts.length?link('alerts','Bell','Notifications','Décisions, réponses et incidents enregistrés par le bureau.',unseen):'')
  const entry=(id,symbol,name,help,n)=>button('destination',symbol,name,help,'fill destination',id,
    id===s.screen?'aria-current="page"':'').replace('</button>',n?'<span class="needCount">'+n+'</span></button>':'</button>')
  const known=s.pendingIssues&&Date.now()-s.pendingIssues.at<45000&&!s.offline
  const pending=attentionJobs(s.jobs).length+(known?s.pendingIssues.count:0)
  draw($('#links'),(aux?'<div class="supportLinks" aria-label="Outils du projet">'+aux+'</div>':'')+
    (available||s.screen?button(s.screen?'returnToWork':'history','MessagesSquare','Conversations',
      s.screen?'Revenir au travail et au brouillon.':'Retrouver les fils, les favoris et les archives de tous les projets.','fill destination'):'')+
    entry('attention','Inbox','À traiter',known?'Demandes et blocages relevés sur ce poste et dans le service.':
      'Le nombre indique les demandes du poste. Ouvrir pour vérifier aussi les brouillons et les signalements.',pending)+
    entry('activity','Network','Activité','Retrouver une mission, ses dépendances et la machine qui travaille. Consulter les incidents.')+
    entry('usage','ChartNoAxesCombined','Consommation','Jetons mesurés par Bridget, coût estimé et abonnements partagés. Ouvre tous les projets.'))
}
export function header(){
  const themeButton=button('theme',theme.etat().estSombre?'Sun':'Moon','','Passer au thème '+(theme.etat().estSombre?'clair.':'sombre.'))
  if(s.screen){
    draw($('#heading'),'<strong class="screenTitle">'+esc(s.screenTitle)+'</strong>')
    draw($('#tools'),button('returnToWork','MessagesSquare',s.pickerReturn?'Revenir au choix':s.f?'Revenir au fil':'Revenir au bureau',
      'Retrouver la conversation, le brouillon et les outils ouverts.','workBack')+
      (s.screen==='tools'?'':button('refreshOverview','RefreshCw','','Actualiser les mesures sans renvoyer de message.','updateOverview'))+themeButton)
    return
  }
  const f=s.f,a=agent(f?.agent)
  const skip=(next,off)=>button(next?'forward':'previous',next?'ArrowRight':'ArrowLeft','','Revenir à la conversation '+(next?'suivante':'précédente')+'.','',null,off?'disabled':'')
  draw($('#heading'),(s.returnScreen?button('returnScreen','ArrowLeft',s.returnScreen.title,
    'Revenir à la vue précédente avec les filtres et la date sélectionnée.','returnScreen'):'')+(s.trail.length>1&&!s.returnScreen?'<div class="line hist">'+skip(false,s.index<1)+skip(true,s.index>=s.trail.length-1)+'</div>':'')+
    (a?'<button class="name" data-act="profile" data-id="'+a.id+'" data-tip="Modifier le rôle, les consignes et les réglages de cet agent.">'+esc(a.name)+'</button>'+
      (f.title===a.name?
        button('context','ChevronDown','','Actions de cette conversation. Renommer, ajouter aux favoris ou retrouver un autre fil.','compactTopic','thread:'+f.id):
        button('context','',f.title,'Titre et actions de cette conversation. Renommer, ajouter aux favoris, classer ou retrouver un autre fil.','topic','thread:'+f.id)
        .replace('</button>',icon('ChevronDown',13)+'</button>')):
      (s.p?'<button class="name" data-act="settings" data-id="project" data-tip="Paramètres du dossier '+esc(s.p.root)+'">'+esc(s.p.name)+'</button>':'')))
  const tool=(id,i,tip)=>button('panel',i,'',tip,s.panel?.type===id?'isOn':'',id)
  const sep='<i class="split"></i>'
  draw($('#tools'),(f?button('agentUsage','ChartNoAxesCombined','','Consommation liée à cet agent. Seules les mesures prouvées sur ce poste sont attribuées.')+
    button('findMessages','Search','','Rechercher dans cette conversation. Retrouver mes messages et ouvrir le passage correspondant.'):'')+(s.p&&!remote()?tool('files','Files','Fichiers du projet sur le Mac. Lire une pièce ou la joindre à la saisie.')+
    tool('diff','GitCompare','Changements Git dans le dossier du Mac. Aucun changement de branche.')+
    tool('web','Globe','Ouvrir une page web isolée dans le volet droit.')+sep+
    button('terminal','SquareTerminal','Terminal','Terminal du dossier local, même avec une mission distante. Ctrl + accent grave.','tool '+(s.terminal?'isOn':''))+
    button('togglePanel','PanelRight','','Afficher ou masquer le volet de travail.',s.panel?'isOn':'')+sep:'')+
    (remote()&&s.p?button('togglePanel','PanelRight','','Afficher ou masquer le volet de travail.',s.panel?'isOn':''):'')+
    themeButton)
}
export function homeScreen(){
  const p=s.p
  $('.foot').replaceChildren()
  if(s.noTree){
    $('.feed').innerHTML='<div class="emptyHome">'+mark+'<h1>Poste des conversations indisponible</h1>'+
      note('Les mesures de Bridget restent accessibles. Vous pouvez aussi ouvrir un autre poste.')+
      button('retryStation','RefreshCw','Revoir la connexion','Relire le poste des conversations. Aucun envoi.','outlined')+
      button('stations','Monitor','Ouvrir un poste','Voir les postes associés.','outlined')+'</div>'
    return
  }
  if(remote()){
    $('.feed').innerHTML='<div class="emptyHome">'+mark+'<h1>'+esc(p?.name||stationNow?.label)+'</h1>'+
      (p&&agents(p).length?note('Choisissez un agent pour reprendre votre conversation.')+
      button('history','History','Conversations','Afficher les échanges de ce poste.','primary'):
      note('Aucune conversation sur ce poste. Ouvrez la machine qui conserve votre fil.'))+
      button('stations','Monitor','Ouvrir un poste','Voir les postes associés et accéder à leurs conversations.','outlined')+'</div>'
    return
  }
  $('.feed').innerHTML='<div class="emptyHome">'+mark+'<h1>'+esc(p?p.name:'Bridget Desktop')+'</h1>'+
    (p?'<p>'+(agents(p).length?'Choisissez un agent à gauche pour reprendre sa conversation.':'Ajoutez votre premier agent. Vous pourrez ensuite lui écrire dans ce projet.')+'</p>'+
      '<div class="line wrap">'+button('newAgent','UserRoundPlus','Ajouter un agent','Créer un profil local, confier des missions à Bridget ou rattacher un agent.','primary',p.id)+
      button('settings','Plug','Liaisons','Activer ou couper Bridget, Kairn ou Iris pour ce projet.','outlined','project')+'</div>':
    '<p>Choisissez le dossier dans lequel vous voulez travailler. Vous pourrez ensuite créer un agent ou retrouver ceux du projet.</p>'+
    button('project','FolderOpen','Ouvrir un projet','Sélectionner un dossier sur le Mac. Les liaisons se règlent ensuite pour ce projet.','primary')+
    button('settings','Settings','Paramètres','Modèles locaux, liaisons et préférences du bureau.','textlink'))+'</div>'
}

// Menu contextuel et fiche partagent les mêmes commandes.
async function context(value,el,event){
  const [type,id]=value.split(':')
  const pos=event?.type==='contextmenu'?{x:event.clientX,y:event.clientY}:null
  const head=title=>'<span class="menuTitle">'+esc(title)+'</span>'
  const p=project(id),a=agent(id),g=group(id)
  let html
  const move=a&&canTransfer()?item('transfer','ArrowRightLeft',transferText(a),'Déplacer les fils, les pièces et les brouillons. La session et le dossier restent sur leur machine.',id):''
  if(type==='agent'&&a&&(moving(a)||remote()))html=head(a.name)+
    item('profile','Contact','Voir la fiche','Consulter le rôle et les consignes.',id)+move+
    item('history','History','Ses conversations','Retrouver ses fils et ses archives.',id)+
    (moving(a)?'':item('new','MessageSquarePlus','Nouveau fil','Conversation vide sans créer un autre agent.',id))
  else if(type==='agent'&&a)html=head(a.name)+move+
    item('profile','Contact','Modifier la fiche','Nom, consignes, groupe et réglages par défaut de cet agent.',id)+
    (api.archiveList&&a.kind==='contact'?item('agentArchive','History','Retrouver son historique','Chercher l’identité exacte de ce contact dans les archives locales.',id):'')+
    item('history','History','Ses conversations','Retrouver les autres fils de cet agent. Les archives restent consultables.',id)+
    item('new','MessageSquarePlus','Nouveau fil','Conversation vide avec cet agent. Aucun agent supplémentaire ne sera lancé.',id)+
    '<hr>'+item('pinAgent','Star',a.favorite?'Retirer des favoris':'Ajouter aux favoris','Modifier le raccourci de cet agent dans la colonne de gauche.',id)+
    item('agentGroup','FolderInput','Changer de groupe','Déplacer le profil et toutes ses conversations dans le même projet.',id)
  if(type==='project'&&p&&!remote())html=head(p.name)+
    item('newAgent','UserRoundPlus','Ajouter un agent','Créer un profil ou rattacher un agent du projet existant.',id)+
    item('newGroup','FolderPlus','Créer un groupe','Ranger vos agents. Vous pourrez imbriquer les groupes.',id)+
    (api.archiveList?item('archiveList','History','Récupérer des conversations','Choisir les échanges à importer depuis une archive locale.',id):'')+
    (enabled('bridget',p)?item('directory','ContactRound','Répertoire Bridget','Rattacher un agent déjà connu de Bridget.',id):'')+
    '<hr>'+item('projectSettings','Settings','Paramètres du projet','Changer les liaisons et les réglages de ce dossier.',id)
  if(type==='group'&&g&&!remote())html=head(g.name)+
    item('newAgent','UserRoundPlus','Ajouter un agent','Ajouter un profil dans ce groupe.',g.project+':'+id)+
    item('newGroup','FolderPlus','Créer un sous-groupe','Ajouter un groupe dans ce groupe.',g.project+':'+id)+
    item('editGroup','Pencil','Renommer ou déplacer','Changer le nom ou le groupe parent.',id)+
    item('ungroup','FolderMinus','Dissoudre le groupe','Conserver les agents et les sous-groupes au niveau supérieur.',id)
  if(type==='thread'){
    const f=id===s.f?.id?s.f:await api.thread({id})
    if(moving(agent(f.agent)))html=head(f.title)+item('history','History','Ses conversations','Consulter les autres fils de cet agent.',f.agent)
    else html=head(f.title)+item('rename','Pencil','Renommer','Choisir le titre. Le renommage automatique ne le remplacera plus.',id)+
      item('pinThread','Star',f.favorite?'Retirer des favoris':'Ajouter aux favoris','Classer ce fil dans les conversations favorites.',id)+
      item('archive',f.archived?'ArchiveRestore':'Archive',f.archived?'Rouvrir le fil':'Archiver le fil','Conserver les messages, les pièces et les reçus de cette conversation.',id)+
      '<hr>'+item('history','History','Autres conversations','Afficher les conversations de cet agent, archives comprises.',f.agent)+
      item('new','MessageSquarePlus','Nouveau fil','Nouvel échange avec cet agent, sans créer de sous-agent.',f.agent)
  }
  if(html)popup(el,html,'',pos)
}

function groupForm(p,parent,g){
  formDialog(g?'Modifier le groupe':parent?'Créer un sous-groupe':'Créer un groupe',
    input('name','Nom du groupe',g?.name,'required maxlength="180" autocapitalize="sentences"')+
    select('parent','Dans '+p.name,groups(p,g?.id),g?.parent||parent),
    g?'Enregistrer':'Créer',async values=>{
      const row=await api.group({project:p.id,data:{id:g?.id,...values}})
      await reveal(p,row.parent)
      await go('refresh')
    })
}
export async function reveal(p,id){
  if(remote()){
    s.view.expanded??={}
    s.view.expanded[p.id]=true
    for(let g=group(id);g;g=group(g.parent))s.view.expanded[g.id]=true
    return
  }
  if(p.collapsed)await api.editProject({id:p.id,collapsed:false})
  for(let parent=group(id);parent;parent=group(parent.parent)){
    if(parent.collapsed)await api.group({project:p.id,data:{id:parent.id,collapsed:false}})
  }
}
function basicFields(p,a){
  return input('name','Nom dans la colonne de gauche',a.name,'required maxlength="180"')+
    area('mandate',a.kind==='contact'?'Consignes jointes à mes messages':'Rôle et consignes',a.mandate,'maxlength="8000" placeholder="Ce que cet agent doit faire et les limites à respecter"')+
    select('groupId','Groupe',groups(p),a.groupId)+
    '<div class="checkedLine">'+check('pilot','Pilote',a.pilot,'Afficher la couronne et classer cet agent en premier dans son groupe.')+
    check('favorite','Favori',a.favorite,'Créer un raccourci au-dessus des projets.')+'</div>'
}
function lifetime(a){
  return select('lifetime','Durée de vie',[['persistent','Permanent'],['temporary','Temporaire']],a.lifetime||'persistent')+
    note('Un agent permanent peut poursuivre une mission si Bridget confirme qu’elle est encore ouverte. Une mission temporaire s’arrête après sa réponse. Le fil reste sur le Mac.')
}
const fields=v=>({name:v.name,mandate:v.mandate,groupId:v.groupId||null,pilot:!!v.pilot,favorite:!!v.favorite})
function describe(kind){
  return ({
    local:'Ce modèle répond sur le Mac avec Ollama. Il reçoit uniquement le contexte du fil et vos pièces, sans accès direct au dossier.',
    auto:'Bridget choisit un compte et une machine disponibles à chaque nouvelle mission, dans les limites de vos réglages. Le premier message lance le travail.',
    contact:'Le bureau réutilise un agent déjà présent. Son moteur, sa machine et ses droits restent ceux de sa session.',
    spawn:'Bridget lance un agent sur ce Mac, en lecture. Une confirmation sera demandée avant le lancement.'
  })[kind]
}
async function fillLocal(container,current='',onChange){
  container.innerHTML=waiting('Recherche des modèles sur ce Mac')
  try{
    const models=await api.models()
    if(!container.isConnected)return
    if(!models.length)throw Error('Aucun modèle conversationnel installé dans Ollama.')
    container.innerHTML=select('localModel','Modèle sur ce Mac',[['','Choisir un modèle'],...models],current,'required')
    $('select',container).onchange=e=>onChange?.(e.target.value)
  }catch(e){container.innerHTML=errorHtml(e)+note('Vous pouvez conserver le profil et choisir un modèle plus tard dans la saisie.')}
}
async function addAgent(id,forThread=false){
  const [projectId,g]=id.split(':')
  const source=forThread?s.f?.id:null
  const p=project(projectId||s.p?.id)
  if(!p)return go('project')
  const linked=enabled('bridget',p)
  const kinds=[['local','Modèle local avec Ollama'],['auto','Missions confiées à Bridget'],['contact','Rattacher un agent Bridget'],['spawn','Lancer un agent sur ce Mac']]
  const d=dialog('Ajouter un agent','<form class="stack">'+select('mode','Exécution',kinds,linked?'auto':'local')+
    '<div id="agentInfo"></div><div id="agentChoice"></div><div class="stack" id="agentFields">'+basicFields(p,{groupId:g})+'</div>'+
    '<div class="stack" id="agentLifetime"></div><div class="line end formEnd">'+button('dismissDialog','','Annuler','Fermer sans créer de profil.','outlined')+submit('Créer le profil')+'</div></form>')
  const form=$('form',d),mode=form.elements.mode,info=$('#agentInfo',form),choice=$('#agentChoice',form),life=$('#agentLifetime',form)
  if(forThread){mode.value='auto';mode.disabled=true}
  const send=$('[type=submit]',form)
  let entries=[],loading=0
  async function change(){
    const token=++loading
    const kind=mode.value
    const disconnected=kind!=='local'&&!linked
    info.innerHTML=note(describe(kind))
    life.innerHTML=['auto','spawn'].includes(kind)?lifetime({}):''
    choice.replaceChildren()
    choice.hidden=false
    send.textContent=kind==='contact'?'Rattacher':kind==='spawn'?'Lancer…':'Créer le profil'
    send.disabled=disconnected
    if(disconnected){
      choice.innerHTML=note('La liaison Bridget est coupée pour '+p.name+'.')+
        button('projectSettings','Plug','Régler la liaison','Activer la liaison depuis les paramètres du projet.','outlined',p.id)
      return
    }
    if(kind==='local')return fillLocal(choice,p.settings.runtime?.localModel||s.prefs.runtime?.localModel)
    if(kind==='auto'){choice.hidden=true;return}
    send.disabled=true
    choice.innerHTML=waiting('Lecture du répertoire Bridget')
    try{
      const data=await (kind==='contact'?api.directory({id:p.id}):api.types({id:p.id}))
      if(token!==loading||!d.isConnected)return
      entries=data
      if(!data.length)throw Error(kind==='contact'?'Aucun agent annoncé pour ce dossier.':'Aucun moteur géré observé sur ce Mac.')
      if(kind==='contact'){
        choice.innerHTML=select('address','Agent',data.map(row=>[row.address,[row.name,row.type,row.host].filter(Boolean).join(' · ')]),data[0].address,'required')
        const fillName=()=>{form.elements.name.value=entries.find(a=>a.address===form.elements.address.value)?.name||''}
        form.elements.address.onchange=fillName
        fillName()
      }else choice.innerHTML=select('type','Moteur',data,data[0],'required')
      send.disabled=false
    }catch(e){if(token===loading)choice.innerHTML=errorHtml(e)}
  }
  mode.onchange=()=>change().catch(fail)
  actForm(form,async v=>{
    if(forThread)v.mode='auto'
    const from=entries.find(row=>row.address===v.address)
    const data={...fields(v),kind:v.mode,address:v.address||null,lifetime:from?(from.persistent?'persistent':'temporary'):(v.lifetime||'persistent'),
      options:v.localModel?{localModel:v.localModel}:{}}
    const a=await (v.mode==='spawn'?api.spawn({id:p.id,data:{...data,type:v.type,persistent:v.lifetime==='persistent'}}):
      api.agent({project:p.id,data}))
    if(!a)return
    if(agent(a.id))toast('Cet agent est déjà rattaché. Ouverture de son fil.')
    await reveal(p,a.groupId)
    closeDialog()
    await go('refresh')
    if(forThread&&source&&source===s.f?.id)return go('managedTarget',a.id)
    await go('agent',a.id)
  })
  form.elements.name.focus()
  await change()
}
export async function profile(host,id){
  const a=agent(id)
  if(!a)throw Error('Ce profil ne figure plus dans le projet.')
  const p=project(a.project)
  const transfer=canTransfer()?button('transfer','ArrowRightLeft',transferText(a),'Consulter la passation et les dossiers autorisés.','outlined',a.id):''
  if(moving(a)||remote()){
    host.innerHTML='<div class="stack profile"><h2>'+esc(a.name)+'</h2>'+note(p.name+' · '+labels[a.kind])+
      (a.mandate?'<h3>Rôle et consignes</h3><div class="copyable">'+esc(a.mandate)+'</div>':'')+
      (a.groupId?note(path(group(a.groupId))):'')+note(moving(a)?'Cette copie est en lecture seule.':'Les réglages permanents se modifient sur le poste de cet agent.')+transfer+'</div>'
    return
  }
  let opts={...a.options}
  host.innerHTML='<form class="stack profile"><div class="line">'+avatar(a)+'<div class="grow"><h2>'+esc(a.name)+'</h2><small>'+esc(p.name)+' · '+esc(labels[a.kind])+'</small></div></div>'+
    basicFields(p,a)+(a.kind==='auto'?lifetime(a):note(describe(a.kind)))+
    (a.kind==='contact'?'':'<div id="agentDefaults" class="stack"></div>')+
    '<div class="line end formEnd">'+button('profileReset','','Annuler','Reprendre les valeurs enregistrées.','outlined',a.id)+submit('Enregistrer la fiche')+'</div></form>'+transfer
  const form=$('form',host)
  const area=$('#agentDefaults',form)
  if(a.kind==='local')await fillLocal(area,opts.localModel,v=>{opts.localModel=v})
  if(a.kind==='auto'){
    const update=()=>go('defaultsEditor',{host:area,options:opts,project:p,base:{...s.prefs.runtime,...p.settings.runtime},onChange:v=>{opts=v;update().catch(fail)}})
    await update()
  }
  actForm(form,async v=>{
    const data={id:a.id,...fields(v),lifetime:v.lifetime||a.lifetime,options:opts}
    await api.agent({project:p.id,data})
    await reveal(p,data.groupId)
    await go('refresh')
    toast('Fiche enregistrée. Les travaux en cours gardent leurs réglages.')
    if(s.panel?.id===a.id)await go('renderPanel')
  })
}

function history(id){
  const a=agent(id)
  const d=dialog(a?'Conversations de '+a.name:'Conversations',
    '<div class="stack"><div class="line"><input class="textBox" type="search" aria-label="Rechercher dans les conversations" placeholder="Titre, agent ou message">'+
    '<select aria-label="Classement" class="textBox" style="width:155px">'+(a?'<option value="all">Tous les fils</option>':'')+
    '<option value="active">En cours</option><option value="favorites">Favoris</option><option value="archives">Archives</option></select></div>'+
    '<div class="results"></div></div>','wide')
  const field=$('input',d),filter=$('select',d),result=$('.results',d)
  let epoch=0
  async function show(offset=0){
    const token=++epoch
    const page=await api.list({agent:a?.id,query:field.value,archived:filter.value==='all'||filter.value==='favorites'?null:filter.value==='archives',favorites:filter.value==='favorites',offset})
    if(token!==epoch||!d.isConnected)return
    result.innerHTML=page.rows.map(f=>'<div class="line">'+hit(f)+button('context','Ellipsis','','Actions de cette conversation.','', 'thread:'+f.id)+'</div>').join('')+
      (page.rows.length?'':empty('Aucun fil trouvé',offset?'Revenez à la page précédente.':'Essayez un autre mot ou changez le classement.'))+
      pages('historyPage',page)
    for(const b of all('[data-act=historyPage]',d)){
      b.removeAttribute('data-act')
      b.onclick=()=>show(Number(b.dataset.id)).catch(fail)
    }
    $('.modalBody',d).scrollTop=0
  }
  field.oninput=filter.onchange=()=>show().catch(fail)
  field.focus()
  return show()
}
async function edit(id,patch){
  await go('save')
  closeDialog()
  const f=await api.editThread({id,patch})
  await go('refresh')
  if(id===s.f?.id||f.archived===false&&'archived' in patch)await go('open',id)
}
async function pickProject(){
  const p=await api.project()
  if(!p)return
  await go('refresh')
  const recent=(await api.list({project:p.id})).rows[0]
  if(recent)return go('open',recent.id)
  return go('home',p.id)
}
async function editScope(id,section){
  closeDialog()
  if(!s.p||s.p.id!==id)await go('home',id)
  return section==='directory'?go('panel','directory'):go('settings','project')
}
let creating=false
async function openAgent(id,force){
  if(creating)return
  creating=true
  try{
    const a=agent(id||s.f?.target)
    if(!a)return addAgent(s.p?.id||'')
    await go('save')
    $('#find').value=''
    await reveal(project(a.project),a.groupId)
    await go('refresh')
    const previous=force?null:agent(a.id).latest
    if(!previous&&moving(a))return history(a.id)
    const threadId=previous||(await api.newThread({agent:a.id})).id
    await go('open',threadId)
  }finally{creating=false}
}

function foldHere(row){
  s.view.expanded??={}
  s.view.expanded[row.id]=!(s.view.expanded[row.id]??!row.collapsed)
  navigation()
}
export function startNavigation(){
  register({refreshNav:navigation})
  register({
    async subagent(id){
      const record=[...s.children.values()].flat().find(r=>r.id===id)
      const owner=agent(record?.agent)
      if(!owner)throw Error('Cette mission n’est plus annoncée par Bridget.')
      if(s.p?.id!==owner.project)await go('agent',owner.id)
      await go('panel',{type:'subagent',id,label:record.name})
    },
    stations(){
      if(!stations)return
      const d=dialog('Ouvrir un poste',note('Vous consultez ses agents et reprenez le travail sur place. Aucun fil ne change de machine.')+
        '<div class="historyHits">'+stations.stations.map(item=>button('station',item.id===stationNow.id?'Check':'Monitor',item.label,
          'Consulter les agents et les conversations de '+item.label+'.','fill',item.id)).join('')+'</div>'+
        (browser?'<form action="./logout" method="post"><button type="submit" class="bt outlined">Déconnecter cet appareil</button></form>':''))
      $('[data-act="station"]',d)?.focus()
    },
    context,project:pickProject,newAgent:id=>addAgent(id),managedNew:id=>addAgent(id+':'+(agent(s.f?.agent)?.groupId||''),true),history,profileReset:()=>go('renderPanel'),
    directory:id=>editScope(id,'directory'),projectSettings:id=>editScope(id,'project'),
    async profile(id){
      const a=agent(id||s.f?.target)
      if(!a)return
      if(a.project!==s.p?.id)await go('home',a.project)
      await go('panel',{type:'profile',id:a.id,label:a.name})
    },
    agent:id=>openAgent(id,false),new:id=>openAgent(id,true),
    previous:()=>s.index>0?go('open',{id:s.trail[s.index-1],index:s.index-1}):null,
    forward:()=>s.index<s.trail.length-1?go('open',{id:s.trail[s.index+1],index:s.index+1}):null,
    async pinAgent(id){const a=agent(id);await api.agent({project:a.project,data:{id,name:a.name,favorite:!a.favorite}});await go('refresh')},
    agentGroup(id){
      const a=agent(id),p=project(a.project)
      formDialog('Groupe de '+a.name,select('groupId','Groupe',groups(p),a.groupId),'Déplacer',async v=>{
        await api.agent({project:p.id,data:{id,name:a.name,groupId:v.groupId||null}})
        await reveal(p,v.groupId)
        await go('refresh')
      })
    },
    async foldGroup(id){const g=group(id);if(remote())return foldHere(g);await api.group({project:g.project,data:{id,collapsed:!g.collapsed}});await go('refresh')},
    async foldProject(id){if(remote())return foldHere(project(id));await api.editProject({id,collapsed:!project(id).collapsed});await go('refresh')},
    foldTasks(id){const ids=new Set(s.view.folded||[]);if(ids.has(id))ids.delete(id);else ids.add(id);s.view.folded=[...ids];navigation();return saveView()},
    newGroup(id){const [p,g]=id.split(':');groupForm(project(p),g)},
    editGroup(id){const g=group(id);groupForm(project(g.project),g.parent,g)},
    ungroup(id){
      formDialog('Dissoudre '+group(id).name+' ?',note('Les agents et les sous-groupes remontent au niveau supérieur. Les conversations sont conservées.'),'Dissoudre',async()=>{
        await api.ungroup({id});await go('refresh')
      })
    },
    async archive(id){await edit(id,{archived:!(await api.thread({id})).archived})},
    async pinThread(id){await edit(id,{favorite:!(await api.thread({id})).favorite})},
    async rename(id){const f=await api.thread({id});formDialog('Renommer le fil',input('title','Titre',f.title,'required maxlength="180"'),'Renommer',v=>edit(id,v))},
    clear(){ $('#find').value='';navigation();$('#msg')?.focus() },
    searchPage:offset=>paintSearch($('#find').value.trim(),Number(offset)),
    search(){if(s.compact){s.rail.basculerRail(false);if(s.panel&&innerWidth<1030)doAction('closePanel');fit()}$('#find').focus();$('#find').select()}
  })
  document.addEventListener('contextmenu',e=>{
    const row=e.target.closest('[data-context]')
    if(!row)return
    e.preventDefault()
    doAction('context',row.dataset.context,row,e)
  })
  $('#find').oninput=e=>{
    const query=e.target.value.trim()
    if(query)paintSearch(query,undefined,true)
    else navigation()
  }
  $('#find').onblur=()=>{if(searchTask)searchTask.open=false}
  $('#find').onkeydown=e=>{
    if(e.isComposing)return
    if(e.key==='Escape'){e.preventDefault();doAction('clear')}
    if(e.key==='Enter'&&!e.repeat&&e.target.value.trim()){
      e.preventDefault()
      const hit=firstHit()
      if(hit)hit.click()
      else if(searchTask){
        searchTask.open=true
        searchTask.run()
      }
    }
  }
}
