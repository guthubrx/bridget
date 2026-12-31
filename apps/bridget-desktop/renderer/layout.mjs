import { $,all,state as s,api,clamp,storage,theme,register,icon,button,webVisibility,doAction,fail } from './ui.mjs'
import { mark } from './mark.mjs'

const divider=(id,label,h=false)=>'<div id="'+id+'" class="divide '+(h?'level':'vertical')+'" role="separator" aria-orientation="'+(h?'horizontal':'vertical')+'" aria-label="'+label+'" tabindex="0" data-tip="'+label+'. Glissez ou utilisez les flèches. Double-clic pour rétablir la taille initiale."></div>'

export function saveView(){
  Object.assign(s.view,{project:s.p?.id,thread:s.f?.id,terminal:s.terminal,
    tabs:s.tabs.filter(t=>['files','diff','profile','kairn','iris','receipts','alerts','directory'].includes(t.type)).map(({type,id,label})=>({type,id,label})),
    tab:s.panel?.type,tabId:s.panel?.id})
  return api.view(s.view)
}

let lastFit=''
export function fit(){
  const root=$('#appShell')
  if(!s.rail||!root)return
  const rail=s.rail.etat()
  const w=root.clientWidth,h=root.clientHeight
  const mobile=document.body.classList.contains('browser')&&w<=760
  const mobileOpen=mobile&&$('#appSidebar').classList.contains('is-mobile-open')
  const shrunk=!mobile&&(rail.railCompact||!!(!s.screen&&s.panel&&w<1030&&!s.wide))
  const room=w-(shrunk?66:rail.largeurPx+6)
  const maxPanel=Math.max(290,room-390)
  const right=clamp(s.view.right||Math.round(w*.31),290,maxPanel)
  const maxTerm=Math.max(115,h-$('.foot').offsetHeight-184)
  const term=clamp(s.view.bottom||Math.round(h*.25),115,maxTerm)
  const flags={'is-navrail':shrunk,rightOpen:!!s.panel,takeover:s.panel&&(s.wide||room<680),
    termOpen:s.terminal&&!s.wide,termFull:s.terminal&&s.termFull&&!s.wide,thin:!shrunk&&rail.largeurPx<263,narrow:!shrunk&&rail.largeurPx<224}
  s.compact=shrunk
  const sig=JSON.stringify([w,h,mobileOpen,shrunk,right,maxPanel,term,maxTerm,rail.largeurPx,flags])
  if(sig===lastFit)return
  lastFit=sig
  $('.as-main-col').inert=mobileOpen
  for(const [name,on] of Object.entries(flags))root.classList.toggle(name,!!on)
  $('#right').style.setProperty('--pw',right+'px')
  $('#terminal').style.setProperty('--th',term+'px')
  $('#btnToggleNavrail').setAttribute('aria-expanded',String(!shrunk))
  $('#btnToggleNavrail').dataset.tip=shrunk?'Déplier les projets et les agents.':'Replier les projets en gardant les initiales des agents.'
  for(const [id,n,lo,hi] of [['rightResize',right,290,maxPanel],['termResize',term,115,maxTerm],['sidebarResizer',shrunk?60:rail.largeurPx,60,360]]){
    const node=$('#'+id)
    node.setAttribute('aria-valuenow',n)
    node.setAttribute('aria-valuemin',lo)
    node.setAttribute('aria-valuemax',hi)
  }
  webVisibility()
}

function resize(){
  for(const grip of all('.divide,#sidebarResizer')){
    const name=grip.id==='rightResize'?'right':grip.id==='termResize'?'bottom':'sidebar'
    const adjust=n=>{
      if(name==='sidebar')s.rail.definirLargeur(n)
      else s.view[name]=clamp(n,+grip.getAttribute('aria-valuemin'),+grip.getAttribute('aria-valuemax'))
      fit()
    }
    const value=()=>Number(grip.getAttribute('aria-valuenow'))
    grip.ondblclick=()=>{
      if(name==='sidebar'){s.rail.basculerRail(false);s.rail.definirLargeur(280)}
      else delete s.view[name]
      fit()
      saveView().catch(fail)
    }
    grip.onkeydown=e=>{
      if(!['ArrowDown','ArrowUp','ArrowLeft','ArrowRight'].includes(e.key))return
      e.preventDefault()
      const left=e.key==='ArrowLeft'||e.key==='ArrowUp'
      adjust(value()+((name==='sidebar')===left?-20:20))
      saveView().catch(fail)
    }
    if(name==='sidebar')continue
    grip.onpointerdown=e=>{
      e.preventDefault()
      const base=value(),start=name==='right'?e.clientX:e.clientY
      grip.setPointerCapture(e.pointerId)
      grip.classList.add('dragging')
      grip.onpointermove=ev=>adjust(base+start-(name==='right'?ev.clientX:ev.clientY))
      grip.onlostpointercapture=()=>{
        grip.onpointermove=null
        grip.classList.remove('dragging')
        saveView().catch(fail)
      }
    }
  }
  new ResizeObserver(fit).observe($('.foot'))
  window.addEventListener('resize',fit)
  document.addEventListener('typography',fit)
}

export function mount(){
  theme.appliquer()
  $('#app').innerHTML=window.AppShellKit.rendreCoqueHtml({
    nomApplication:'Bridget',logoHtml:mark,titreVue:'Bridget',largeurSidebarPx:280,
    boutonRepliHtml:button('menu','PanelLeft','','Replier les projets et les agents','as-rail-toggle').replace('<button','<button id="btnToggleNavrail"'),
    groupesNavigation:[],iconeParametresHtml:icon('Settings',17),
    contenuSidebarAvantNavHtml:'<div class="find">'+icon('Search',15)+'<input type="search" id="find" aria-label="Chercher un agent" placeholder="Rechercher" autocomplete="off" data-tip="Rechercher un agent par nom, groupe, projet ou poste. Pour les messages, ouvrez Conversations.">'+button('scope','Layers','','Filtrer par projet.','scope','projects','aria-haspopup="true"')+button('scope','Monitor','','Filtrer par poste.','scope','posts','aria-haspopup="true"')+'</div>'+button('search','Search','','Chercher un agent.','railFind'),
    filArianeHtml:'<div id="heading"></div>',boutonThemeHtml:'<div class="line" id="tools"></div>',
    contenuPrincipalHtml:'<div class="chat"><div class="feed" tabindex="0" aria-label="Messages"></div><div class="foot"></div></div>'+
      divider('termResize','Hauteur du terminal',true)+'<section id="terminal" aria-label="Terminal du projet"></section>',
    voletDroitHtml:divider('rightResize','Largeur du volet droit')+
      '<section id="right" aria-label="Volet de travail"><div id="tabs"></div><div id="page"></div></section>'
  })
  $('.as-workspace-split').insertAdjacentHTML('afterend',
    '<main id="overview" tabindex="-1" hidden aria-labelledby="heading"></main>')
  $('.as-nav-stack').before(Object.assign(document.createElement('div'),{id:'links',className:'navStart'}))
  const settings=$('#btnSettings')
  settings.dataset.act='settings'
  settings.dataset.tip='Paramètres du bureau et du projet. ⌘ ,'
  settings.classList.remove('as-tip-side','rm-tip-side')
  settings.before(Object.assign(document.createElement('div'),{id:'usageLink'}))
  $('#sidebarResizer').tabIndex=0
  $('#sidebarResizer').dataset.tip='Largeur de la colonne des agents. Faites glisser ou utilisez les flèches.'
  s.rail=window.AppShellKit.creerControleurNavrail({racineCoque:$('#appShell'),poigneeRedimension:$('#sidebarResizer'),
    boutonMobile:$('#mobileMenuBtn'),voileMobile:$('#mobileNavBackdrop'),largeurDefautPx:innerWidth<960?260:280,
    stockage:storage('nav'),surChangement:fit})
  theme.abonner(()=>{doAction('header');document.dispatchEvent(new CustomEvent('appearance'));fit()})
  register({theme:()=>theme.basculerClairSombre(),
    menu:()=>{if(innerWidth<=760&&document.body.classList.contains('browser')){s.rail.basculerMobile(false);return}if(s.compact&&!s.rail.etat().railCompact)doAction('closePanel');else s.rail.basculerRail();fit()},
    resetLayout:()=>{delete s.view.bottom;delete s.view.right;s.rail.basculerRail(false);s.rail.definirLargeur(280);fit();return saveView()}})
  resize()
  fit()
}
