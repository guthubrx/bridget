// Palette de commandes universelle (Cmd+K / Ctrl+K) et vues d'espace de travail enregistrees.
// Aucun UUID ni cle technique affiche. Respecte le focus des modales et la saisie en cours.
import { $, api, state as s, project, esc, fold, icon, dialog, closeDialog, register, go, toast, fail, askDialog, formDialog, input } from './ui.mjs'
import { currentBoardSnapshot, applyBoardSnapshot } from './mosaic.mjs'
import { currentProjectFilter, peerAgentsForPalette } from './navigation.mjs'

function savedViews(){
  return Array.isArray(s.prefs?.savedViews)?s.prefs.savedViews:[]
}

async function persistViews(next){
  await api.settings({prefs:{...s.prefs,savedViews:next}})
  s.prefs={...s.prefs,savedViews:next}
}

export async function saveCurrentWorkspaceView(){
  const board=currentBoardSnapshot()
  const projectFilter=currentProjectFilter()||''
  const threadId=s.f?.id||''
  const defaultName=projectFilter||s.p?.name||'Ma vue'
  formDialog('Enregistrer cette vue de travail',
    input('name','Nom de la vue',defaultName,'required maxlength="48" placeholder="Ex. Twinz 3D, Maintenance Bridget"')+
    '<p class="note">Mémorise la mosaïque ouverte'+(projectFilter?' et le filtre « '+esc(projectFilter)+' »':'')+' pour y revenir en un clic depuis ⌘K.</p>',
    'Enregistrer',async data=>{
      const name=String(data.name||'').trim().slice(0,48)
      if(!name)throw Error('Indiquez un nom pour cette vue.')
      const existing=savedViews().filter(v=>fold(v.name)!==fold(name))
      const entry={
        id:crypto.randomUUID(),
        name,
        project:projectFilter,
        board:board||'',
        thread:threadId
      }
      await persistViews([entry,...existing].slice(0,24))
      toast('Vue enregistrée : '+name)
    })
}

export async function applyWorkspaceView(id){
  const view=savedViews().find(v=>v.id===id)
  if(!view)throw Error('Cette vue enregistrée n’existe plus.')
  closeDialog()
  if(view.project!==undefined)await go('filterProject',view.project||'')
  if(view.board){
    const applied=await applyBoardSnapshot(view.board)
    if(applied){toast('Vue chargée : '+view.name);return}
  }
  if(view.thread)await go('open',view.thread)
  toast('Vue chargée : '+view.name)
}

export async function deleteWorkspaceView(id){
  const view=savedViews().find(v=>v.id===id)
  if(!view)return
  if(!await askDialog('Supprimer cette vue ?','La vue « '+view.name+' » sera retirée. Vos conversations et dossiers restent intacts.','Supprimer'))return
  await persistViews(savedViews().filter(v=>v.id!==id))
  toast('Vue supprimée.')
}

function buildItems(query){
  const q=fold(query.trim())
  const tokens=q?q.split(/\s+/).filter(Boolean):[]
  const score=(label,detail='')=>{
    if(!tokens.length)return 10
    const hay=fold(label+' '+detail)
    if(!tokens.every(t=>hay.includes(t)))return 0
    const low=fold(label)
    if(low===q)return 100
    if(low.startsWith(q))return 80
    if(tokens.every(t=>low.includes(t)))return 60
    return 35
  }
  const rows=[]

  // 1. Vues d'espace de travail enregistrees
  for(const v of savedViews()){
    const detail=v.project?'Filtre : '+v.project:'Mosaïque enregistrée'
    const sc=score(v.name,detail+' vue mosaique')
    if(sc)rows.push({group:'Vues enregistrées',icon:'Bookmark',label:v.name,detail,score:sc+15,
      run:()=>applyWorkspaceView(v.id),deleteId:v.id})
  }

  // 2. Agents locaux et distants actifs
  const localAgents=s.agents.filter(a=>a.latest&&!a.archived)
  for(const a of localAgents){
    const proj=project(a.project)?.name||''
    const sc=score(a.name,proj)
    if(!sc)continue
    const boost=(a.favorite?8:0)+(a.markedUnread?6:0)+(a.pilot?4:0)
    rows.push({group:'Agents',icon:a.pilot?'Sparkles':'MessageSquare',label:a.name,detail:proj||'Ce poste',score:sc+boost,
      run:()=>{closeDialog();return go('agent',a.id)}})
  }
  for(const peer of peerAgentsForPalette()){
    const sc=score(peer.name,peer.stationLabel+' '+peer.projectName)
    if(!sc)continue
    rows.push({group:'Autres postes',icon:'Monitor',label:peer.name,detail:[peer.stationLabel,peer.projectName].filter(Boolean).join(' · '),score:sc,
      run:()=>{closeDialog();return go('visitPeer',JSON.stringify([peer.stationId,peer.id]))}})
  }

  // 3. Projets
  const seenProj=new Set()
  for(const p of s.projects){
    if(seenProj.has(p.name))continue
    seenProj.add(p.name)
    const sc=score(p.name,'projet filtre')
    if(sc)rows.push({group:'Projets',icon:'Folder',label:p.name,detail:'Filtrer la colonne sur ce projet',score:sc-5,
      run:()=>{closeDialog();return go('filterProject',p.name)}})
  }

  // 4. Actions rapides
  const actions=[
    {icon:'Bookmark',label:'Enregistrer la vue de travail courante',detail:'Mosaïque et filtre actif',run:()=>{closeDialog();return saveCurrentWorkspaceView()}},
    {icon:'Inbox',label:'Ouvrir À traiter (triage rapide)',detail:'Décisions, questions et blocages en attente',run:()=>{closeDialog();return go('destination','attention')}},
    {icon:'Search',label:'Rechercher dans ce fil',detail:'⌘F · occurrences dans la conversation ouverte',run:()=>{closeDialog();return go('threadFind')}},
    ...(s.f&&s.p?[{icon:'GitCompare',label:'Voir les changements Git et points de reprise',detail:'Diff hors fil principal et restauration par tour',run:()=>{closeDialog();const b=document.createElement('button');b.dataset.act='showDiff';b.style.display='none';document.body.append(b);b.click();b.remove()}}]:[]),
    {icon:'PanelsTopLeft',label:'Ouvrir la mosaïque',detail:'Ajouter une tuile ou changer de disposition',run:()=>{closeDialog();return go('mosaic')}},
    {icon:'Activity',label:'Ouvrir Activité et missions',detail:'Suivi des travaux et sous-agents',run:()=>{closeDialog();return go('destination','activity')}},
    {icon:'Settings',label:'Ouvrir Paramètres · Stockage et hygiène',detail:'Base locale, index FTS5 et worktrees Git',run:()=>{closeDialog();return go('settings','execution')}},
    {icon:'SunMoon',label:'Basculer le thème clair / sombre',detail:'Apparence immédiate',run:()=>{closeDialog();return go('theme')}}
  ]
  for(const act of actions){
    const sc=score(act.label,act.detail)
    if(sc)rows.push({group:'Actions',icon:act.icon,label:act.label,detail:act.detail,score:sc-2,run:act.run})
  }

  rows.sort((a,b)=>b.score-a.score||a.label.localeCompare(b.label,'fr'))
  return rows.slice(0,24)
}

export function openCommandPalette(){
  if(s.settingsOpen)return
  if($('#modal')?.classList.contains('cmdPaletteModal')){closeDialog();return}
  const previousFocus=document.activeElement
  const d=dialog('Aller à…',
    '<div class="cmdPalette">'+
      '<div class="cmdInputRow">'+icon('Search',16)+'<input type="search" class="cmdInput" placeholder="Agent, projet, vue enregistrée ou action…" autocomplete="off" aria-label="Rechercher un agent, un projet ou une action"><kbd class="cmdKbd">Échap</kbd></div>'+
      '<div class="cmdList" role="listbox" aria-label="Résultats rapides"></div>'+
    '</div>','cmdPaletteModal')
  const field=$('.cmdInput',d)
  const list=$('.cmdList',d)
  let items=[],activeIdx=0

  const paint=()=>{
    items=buildItems(field.value)
    if(activeIdx>=items.length)activeIdx=Math.max(0,items.length-1)
    if(!items.length){
      list.innerHTML='<p class="note cmdEmpty">Aucun résultat. Essayez un autre nom d’agent, de projet ou d’action.</p>'
      return
    }
    let lastGroup=''
    list.innerHTML=items.map((it,idx)=>{
      const head=it.group!==lastGroup?'<div class="cmdGroup">'+esc(it.group)+'</div>':''
      lastGroup=it.group
      return head+'<div class="cmdRow'+(idx===activeIdx?' isActive':'')+'" data-cmd-idx="'+idx+'" role="option" aria-selected="'+(idx===activeIdx)+'">'+
        '<button type="button" class="cmdPick" data-cmd-pick="'+idx+'">'+icon(it.icon,15)+
        '<span class="cmdText"><strong>'+esc(it.label)+'</strong>'+(it.detail?'<small>'+esc(it.detail)+'</small>':'')+'</span></button>'+
        (it.deleteId?'<button type="button" class="bt ico small cmdDel" data-cmd-del="'+esc(it.deleteId)+'" aria-label="Supprimer cette vue" data-tip="Supprimer cette vue">'+icon('Trash2',14)+'</button>':'')+
      '</div>'
    }).join('')
    $('.cmdRow.isActive',list)?.scrollIntoView({block:'nearest'})
  }

  const runSelected=idx=>{
    const item=items[idx]
    if(!item)return
    Promise.resolve(item.run()).catch(fail)
  }

  field.oninput=()=>{activeIdx=0;paint()}
  field.onkeydown=e=>{
    if(e.key==='ArrowDown'){e.preventDefault();if(items.length){activeIdx=(activeIdx+1)%items.length;paint()}}
    else if(e.key==='ArrowUp'){e.preventDefault();if(items.length){activeIdx=(activeIdx-1+items.length)%items.length;paint()}}
    else if(e.key==='Enter'){e.preventDefault();runSelected(activeIdx)}
  }
  list.onclick=e=>{
    const del=e.target.closest('[data-cmd-del]')
    if(del){
      e.preventDefault()
      deleteWorkspaceView(del.dataset.cmdDel).then(()=>paint()).catch(fail)
      return
    }
    const pick=e.target.closest('[data-cmd-pick]')
    if(pick)runSelected(Number(pick.dataset.cmdPick))
  }
  d.addEventListener('close',()=>{
    if(previousFocus?.isConnected&&!$('#modal'))previousFocus.focus({preventScroll:true})
  },{once:true})
  paint()
  field.focus()
}

export function startCommandPalette(){
  register({
    commandPalette:openCommandPalette,
    saveWorkspaceView:saveCurrentWorkspaceView,
    applyWorkspaceView,
    deleteWorkspaceView
  })
  document.addEventListener('keydown',e=>{
    if(e.defaultPrevented||e.isComposing)return
    if((e.metaKey||e.ctrlKey)&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==='k'){
      if(s.settingsOpen)return
      e.preventDefault()
      openCommandPalette()
    }
  })
}
