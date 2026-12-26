import { $,state as s,register,go,fail,time,button,menuAction,popup,errorHtml,waiting,webVisibility } from './ui.mjs'
import { startReceipts } from './receipts.mjs'
import { startIntegrations } from './integrations.mjs'
import { startWorkspace,closeWeb } from './workspace.mjs'
import { header,profile } from './navigation.mjs'
import { fit,saveView } from './layout.mjs'

const panels={files:['Files','Fichiers'],diff:['GitCompare','Changements'],file:['FileText','Fichier'],piece:['Paperclip','Pièce'],
  web:['Globe','Web'],measure:['ChartNoAxesCombined','Travail confié'],receipts:['ListChecks','Reçu'],profile:['Contact','Fiche'],kairn:['Compass','Kairn'],iris:['GitPullRequest','Iris'],
  subagent:['Workflow','Sous-agent'],side:['MessageCircleQuestion','Question annexe'],alerts:['Bell','Notifications'],directory:['ContactRound','Répertoire']}
let selected=null,epoch=0
const permitted=new Set(['files','diff','profile','kairn','iris','receipts','alerts','directory'])
function fitTabs(){
  const strip=$('#tabs')
  const more=$('[data-act=allTabs]',strip)
  const items=[...strip.querySelectorAll('.tab')]
  if(!more||!strip.clientWidth)return
  more.hidden=true
  items.forEach(el=>{el.hidden=false})
  const list=$('.tablist',strip)
  const current=items.findIndex(el=>el.classList.contains('sel'))
  if(current<0||list.scrollWidth<=list.clientWidth)return
  more.hidden=false
  const widths=items.map(el=>el.offsetWidth)
  let remaining=list.clientWidth-widths[current]
  // Préserver l'onglet actif en entier et montrer les plus proches qui tiennent.
  const neighbors=items.map((_,i)=>i).filter(i=>i!==current)
    .sort((a,b)=>Math.abs(a-current)-Math.abs(b-current))
  for(const i of neighbors){
    if(remaining>=widths[i])remaining-=widths[i]
    else items[i].hidden=true
  }
  more.dataset.tip='Autres onglets ouverts. Choisir le document à afficher dans ce volet.'
}
function tabLabel(t){
  if(t.type==='receipts'){
    const j=s.f?.jobs.find(job=>job.key===t.id)
    if(j?.kind==='delegate'&&j.payload?.question)return j.payload.question.split('\n')[0].slice(0,55)
    if(j?.started&&s.tabs.some(x=>x.type===t.type&&x.id!==t.id))return 'Reçu · '+time(j.started,true)
  }
  return t.label||panels[t.type][1]
}
function tabs(){
  const list=s.tabs.map((t,index)=>{
    const label=tabLabel(t)
    return '<div class="tab '+(t===s.panel?'sel':'')+'">'+
      button('selectTab',panels[t.type][0],label,'Afficher '+label+' dans ce volet.','',index)+
      button('closeTab','X','','Fermer l’onglet '+label+'.','',index)+'</div>'
  }).join('')
  $('#tabs').innerHTML='<div class="tablist">'+list+'</div><div class="tabActions">'+
    button('allTabs','ChevronDown','','Autres onglets ouverts. Choisir un document.','','','data-popup="true" hidden')+
    button('wide',s.wide?'Minimize2':'Maximize2','',s.wide?'Retrouver la conversation.':'Agrandir le volet pour lire le contenu.')+
    button('closePanel','X','','Masquer le volet droit et conserver les onglets.')+'</div>'
  fitTabs()
}
function update(){
  header()
  fit()
  tabs()
  webVisibility()
  return saveView()
}
export async function renderPanel(){
  const t=s.panel,token=++epoch
  if(!t||!s.p)return
  const page=$('#page')
  const host=document.createElement('div')
  host.className='panelContent '+t.type+'Page'
  host.innerHTML=waiting('Lecture en cours')
  page.replaceChildren(host)
  page.scrollTop=0
  tabs()
  webVisibility()
  try{
    if(t.type==='profile')return await profile(host,t.id)
    await go('paint-'+t.type,{t,host,p:s.p,f:s.f})
  }catch(e){if(token===epoch)host.innerHTML=errorHtml(e)+button('renderPanel','RefreshCw','Actualiser','Relire la source sans envoyer de message.','outlined')}
}
async function panel(request,el){
  if(s.screen)await go('returnToWork')
  if(!s.p)return go('project')
  const t=typeof request==='string'?{type:request}:request
  if(!panels[t.type])throw Error('Ce volet est inconnu.')
  const old=s.tabs.find(v=>v.type===t.type&&v.id===t.id)
  if(el&&old&&s.panel===old&&!t.id)return closePanel()
  if(!old)s.tabs.push(t)
  s.panel=old||t
  selected=s.panel
  await update()
  return renderPanel()
}
async function closePanel(){
  selected=s.panel||selected
  s.panel=null
  s.wide=false
  epoch++
  await update()
  $('#msg')?.focus()
}
export function changeProject(){
  closeWeb().catch(fail)
  $('#terminal').replaceChildren()
  s.tabs=[]
  s.panel=null
  s.wide=false
  selected=null
  s.terminal=false
  s.termFull=false
  $('#page').replaceChildren()
  webVisibility()
}
export function leaveThread(){
  s.tabs=s.tabs.filter(t=>!['receipts','profile','piece','measure','side'].includes(t.type))
  if(!s.tabs.includes(s.panel))s.panel=null
  if(!s.tabs.includes(selected))selected=null
}
export async function restorePanels(view){
  if(!s.p)return
  s.tabs=(view.tabs||[]).filter(t=>permitted.has(t.type))
  const old=s.tabs.find(v=>v.type===view.tab&&v.id===view.tabId)
  if(old)await panel(old)
  if(view.terminal)await go('terminal')
}
export function startPanels(){
  new ResizeObserver(fitTabs).observe($('#tabs'))
  startWorkspace()
  startIntegrations()
  startReceipts()
  register({
    renderPanel,panel,closePanel,
    togglePanel:()=>s.panel?closePanel():panel(selected||s.tabs.at(-1)||'files'),
    allTabs:(_,el)=>{
      const list=s.tabs.map((t,i)=>{
        const label=tabLabel(t)
        return menuAction('selectTab',t===s.panel?'Check':panels[t.type][0],label,'Afficher '+label+' dans ce volet.',i)
      }).join('')
      const r=el.getBoundingClientRect()
      const menu=popup(el,list,'',{x:r.right-266,y:r.bottom+5})
      menu.querySelector('button')?.focus()
    },
    selectTab:i=>panel(s.tabs[Number(i)]),
    async closeTab(i){
      const removed=s.tabs.splice(Number(i),1)[0]
      if(removed?.type==='web')await closeWeb()
      if(removed===selected)selected=null
      if(removed===s.panel){
        s.panel=null
        const adjacent=s.tabs[Math.min(Number(i),s.tabs.length-1)]
        if(adjacent)return panel(adjacent)
        $('#page').replaceChildren()
        s.wide=false
      }
      return update()
    },
    wide(){s.wide=!s.wide;return update()}
  })
}
