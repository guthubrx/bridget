import { $,all,esc,icon,options,askDialog,go,fail } from './ui.mjs'
import { applicationPosts,browserAction } from './client.mjs'
import { cleanReport } from './browser-info.mjs'
import { linkTo } from './browser-link.mjs'
import { directPage } from './browser-direct.mjs'
import { sharedScreen } from './browser-remote.mjs'
import { recipient,checkRecipient,instruction,crop } from './browser-capture.mjs'

const action=(id,symbol,label,help,extra='')=>'<button type="button" class="bt '+(label?'':'ico')+'" data-browse="'+id+
  '" data-tip="'+esc(help)+'" aria-label="'+esc(label||help)+'" '+extra+'>'+icon(symbol)+(label?'<span>'+esc(label)+'</span>':'')+'</button>'
const defaultPath='/'
const refresh=11000
const issueText=error=>error.message||'La page est inaccessible sur ce poste.'
const focusTip='Vous aurez la main. Le passage à l’agent demande une confirmation.'
const explanation='Les ressources du projet passent par Bridget. La page s’exécute ici, sans le profil de votre navigateur.'
function asLocal(value){
  const found=/^([0-9]{1,5})(\/[^?#\\]*)$/.exec(value||'')
  return found?{port:Number(found[1]),path:found[2]}:null
}

export function createBrowser(entry){
  const {node,ref}=entry
  const posts=applicationPosts().sort((a,b)=>Number(b.id===ref.post)-Number(a.id===ref.post))
  let mode='direct',closed=false,visible=true,active=null,refreshId,discovery=0,suggestion,listing=[]
  let status,matchCount=0
  const activePost=ref.post||'local'
  const find=id=>$('[data-browse="'+id+'"]',node)
  const notice=value=>{const el=$('.browserNotice',node);if(el)el.textContent=value}
  node.classList.add('appBrowser')
  function leave(){
    discovery++
    clearTimeout(refreshId)
    const previous=active
    active=null
    if(previous){
      previous.view?.destroy()
      previous.link.close()
    }
  }
  function home(error){
    leave()
    if(closed)return
    node.innerHTML='<div class="browserHome"><div class="browserTitle"><h3>Applications</h3>'+
      action('refresh','RefreshCw','','Rechercher les serveurs de développement sur les postes associés.')+'</div>'+
      '<div class="browserModes" role="group" aria-label="Affichage">'+action('direct','Monitor','Direct',explanation)+
      action('shared','Users','Partagé','Ouvrir un navigateur sur le poste du projet. '+focusTip)+'</div>'+
      '<div class="browserNotice" role="status"></div><div class="appSuggestion"></div>'+
      '<div class="browserList" aria-live="polite"></div>'+
      '<form class="siteForm"><h3>Site web</h3><div class="siteRow">'+
      '<input type="url" required autocomplete="off" spellcheck="false" aria-label="Adresse publique HTTPS" placeholder="https://…">'+
      '<select aria-label="Ouvrir sur le poste">'+options(posts.map(p=>[p.id,p.label]),activePost)+'</select>'+
      '<button class="bt outlined" type="submit" data-tip="Ouvrir dans un navigateur partagé neuf, isolé de votre profil personnel.">Ouvrir</button></div></form></div>'
    notice(error||'')
    $('.siteForm',node).onsubmit=e=>{
      e.preventDefault()
      const v=$('input',e.currentTarget).value.trim()
      let u
      try{u=new URL(v)}catch{}
      if(!u||u.protocol!=='https:'||u.port||u.username||u.password||u.hash||u.search)
        return notice('Saisissez une adresse HTTPS publique, sans identifiant, paramètre ni fragment.')
      const post=posts.find(p=>p.id===$('select',e.currentTarget).value)
      launch({post,url:u.href,label:u.hostname},'shared')
    }
    updateMode()
    showSuggestion()
    listing=posts.map(post=>({post}))
    status=null
    draw()
    scan()
  }
  function updateMode(){
    for(const id of ['direct','shared'])find(id).setAttribute('aria-pressed',String(mode===id))
  }
  function showSuggestion(){
    const el=$('.appSuggestion',node)
    if(!el)return
    el.replaceChildren()
    if(!suggestion)return
    const hint=document.createElement('span')
    hint.innerText='Choisissez le poste qui exécute l’application sur le port '+suggestion.port+'.'
    el.append(hint)
    el.insertAdjacentHTML('beforeend',action('reset','X','','Voir tous les ports.'))
  }
  function draw(){
    const area=$('.browserList',node)
    if(!area)return
    let matches=0
    const html=listing.map(({post,apps,error})=>{
      const list=(apps||[]).filter(row=>!suggestion||suggestion.port===row.port)
      matches+=list.length
      return '<section><h4>'+icon('Laptop',15)+esc(post.label)+'</h4>'+
        (error?'<p>'+esc(error)+'</p>':apps?list.length?list.map(row=>
          '<button class="appEntry" data-browse="open" data-host="'+esc(post.id)+'" data-application="'+esc(row.id)+'" data-tip="'+esc(row.label)+'. Ouvrir sur '+
          esc(post.label)+'. '+(mode==='shared'?focusTip:explanation)+'">'+icon('AppWindow',17)+
          '<span>'+esc(row.label)+'</span><code>:'+row.port+'</code>'+icon('ArrowUpRight',15)+'</button>').join(''):
          '<p>'+(suggestion?'Aucune application sur ce port.':'Aucune application détectée')+'</p>':'<p>Recherche en cours…</p>')+'</section>'
    }).join('')
    matchCount=matches
    if(status===html)return
    const old=document.activeElement
    const focused=area.contains(old)?old.dataset:null
    area.innerHTML=html;status=html
    if(focused)all('[data-application]',area).find(b=>b.dataset.application===focused.application&&b.dataset.host===focused.host)?.focus({preventScroll:true})
  }
  function scan(){
    clearTimeout(refreshId)
    if(closed||active||!visible)return
    const generation=++discovery
    find('refresh').disabled=true
    const rows=listing.map(async row=>{
      try{
        const result=await linkTo(row.post.id,browserAction).list()
        if(generation!==discovery)return
        row.apps=result;row.error=null
      }catch{
        if(generation!==discovery)return
        row.error='Poste inaccessible. Vérifiez la liaison.'
        row.apps=null
      }
      draw()
    })
    Promise.all(rows).then(()=>{
      if(generation!==discovery)return
      find('refresh').disabled=false
      refreshId=setTimeout(scan,document.hidden?60000:refresh)
    }).catch(fail)
  }
  function issues(lines){
    const area=$('.appIssues',node)
    const expanded=$('details',area)?.open
    const cleaned=Array.isArray(lines)?lines.slice(-12).map(v=>cleanReport(v)).filter(Boolean):[]
    if(!cleaned.length){area.replaceChildren();return}
    const count=cleaned.length
    area.innerHTML='<details'+(expanded?' open':'')+'><summary>'+icon('TriangleAlert',15)+count+
      (count>1?' erreurs':' erreur')+'</summary><div>'+cleaned.map(line=>
        '<button type="button" class="issueEntry" draggable="true" data-excerpt data-browse="cite" data-tip="'+esc(line)+'. Ajouter au brouillon actif ou glisser sur le fil voulu. Vérifiez le texte avant l’envoi.">'+
        '<span>'+esc(line)+'</span>'+icon('MessageSquarePlus',16)+'</button>').join('')+'</div></details>'
  }
  const eligible=ref=>ref.address&&ref.post&&ref.id
  function controls(tab,{agent,site,busy}){
    if(tab!==active)return
    tab.agent=agent
    tab.busy=busy
    if(site)$('.openSite',node).textContent=site
    const hand=find('hand')
    const who=recipient()
    const label=agent?'Reprendre la main':eligible(who)?'Confier à '+who.name:'Vous avez la main'
    const help=agent?'Interrompre le pilotage et reprendre la saisie ici.':
      eligible(who)?'Autoriser cet agent à cliquer et préparer la commande dans son brouillon.':
      'Ouvrez un fil avec un agent Bridget identifié pour pouvoir lui confier cette page.'
    const disabled=busy||!agent&&!eligible(who)
    if(hand.getAttribute('aria-label')!==label||hand.dataset.tip!==help){
      hand.innerHTML=icon(agent?'Hand':'MousePointer2',15)+'<span>'+esc(label)+'</span>'
      hand.setAttribute('aria-label',label)
      hand.dataset.tip=help
    }
    hand.disabled=disabled
    for(const id of ['back','forward','reload','type'])find(id).disabled=busy||agent
    if(agent)$('.screenInput',node).hidden=true
  }
  function drawPage(tab,item){
    const shared=tab.mode==='shared'
    node.innerHTML='<div class="browserBar">'+action('home','LayoutGrid','','Fermer la page et retrouver les applications.')+
      (shared?action('back','ArrowLeft','','Page précédente.')+action('forward','ArrowRight','','Page suivante.'):'')+
      action('reload','RotateCw','','Actualiser la page.')+'<span class="openSite">'+esc(item.label)+'</span>'+
      action('crop','Scan','','Capturer une zone de la page pour le brouillon.','disabled')+'</div>'+
      '<div class="browserSub"><span>'+esc(item.post.label)+'</span><span class="browserMode">'+(shared?'Partagé':'Direct')+'</span>'+
      (shared?action('type','Keyboard','','Afficher le clavier pour écrire dans la page.')+
      action('hand','Hand','Vous avez la main','Passer la main à l’agent.','disabled'):'')+'</div>'+
      '<div class="browserNotice" role="status">Ouverture…</div>'+
      '<div class="browserViewport '+(shared?'remotePage':'directPage')+'"></div>'+
      (shared?'<form class="screenInput" hidden><input type="password" aria-label="Texte pour la page distante" placeholder="Écrire sur la page" autocomplete="off">'+
        '<button type="submit" class="bt">Saisir</button>'+action('enter','CornerDownLeft','','Appuyer sur Entrée dans la page.')+'</form>':'')+
      '<div class="appIssues"></div>'
    if(shared){
      for(const id of ['back','forward','reload','type'])find(id).disabled=true
      $('.screenInput',node).onsubmit=e=>{
        e.preventDefault()
        const input=$('input',e.currentTarget)
        if(input.value&&input.value.length<=2000)tab.view.enqueue({kind:'text',text:input.value})
        input.value=''
      }
    }else find('reload').disabled=true
  }
  async function launch(item,choice){
    if(closed||!item?.post)return
    leave()
    const link=linkTo(item.post.id,browserAction)
    const tab=active={link,item,mode:choice}
    drawPage(tab,item)
    const current=()=>tab===active&&!closed
    const problem=error=>{if(current())home(issueText(error))}
    const ready=()=>{
      if(!current())return
      notice('')
      find('crop').disabled=false
      if(choice==='direct')find('reload').disabled=false
    }
    try{
      const path=item.path||defaultPath
      const root=$('.browserViewport',node)
      const viewport=choice==='shared'?{width:root.clientWidth,height:root.clientHeight}:undefined
      const first=await link.open({mode:choice,app:item.id,url:item.url,path,viewport})
      if(!current())return
      if(item.id&&first.port!==item.port)throw Error('L’application a changé de port. Vérifiez la nouvelle liste.')
      const show={root,link,first,current,issues,notice,ready,problem}
      if(choice==='direct'){
        const navigate=next=>{
          if(current())launch({...item,path:next},choice)
        }
        tab.reload=()=>navigate(path)
        tab.view=directPage({...show,path,navigate})
      }else tab.view=sharedScreen({...show,controls:values=>controls(tab,values)})
    }catch(error){problem(error)}
  }
  async function hand(tab){
    if(tab.agent){
      await tab.view.hand(null)
      if(active===tab)notice('Vous avez repris la main.')
      return
    }
    const recipientAtClick=recipient()
    checkRecipient(recipientAtClick)
    if(!eligible(recipientAtClick)||!await askDialog('Confier la page à '+recipientAtClick.name+' ?',
      'Cet agent pourra lire les commandes de la page, cliquer et saisir du texte sur '+tab.item.post.label+
      '. Vos instructions seront ajoutées au brouillon. Reprenez la main avant de vous identifier.','Confier la page'))return
    if(active!==tab)return
    checkRecipient(recipientAtClick)
    try{
      const command=await tab.view.hand(recipientAtClick.address)
      checkRecipient(recipientAtClick)
      if(active!==tab||!visible||document.hidden)throw Error('La page n’est plus visible.')
      await go('citeHere',instruction(tab.link.post,command,'read'))
      if(active!==tab||!visible||document.hidden)throw Error('La page n’est plus visible.')
      notice('Commande prête dans le brouillon de '+recipientAtClick.name+'.')
    }catch(error){
      await tab.view.hand(null).catch(()=>tab.link.close())
      throw error
    }
  }
  entry.quote=element=>element.closest('.issueEntry')?.innerText.trim()
  const run=async button=>{
    const action=button.dataset.browse
    if(['direct','shared'].includes(action)){mode=action;updateMode();draw();return}
    if(action==='home')return home()
    if(action==='reset'){suggestion=null;showSuggestion();draw();return}
    if(action==='refresh')return scan()
    if(action==='open'){
      const row=listing.find(r=>r.post.id===button.dataset.host)
      const app=row?.apps?.find(a=>a.id===button.dataset.application)
      if(!app)return notice('Ce serveur n’est plus disponible. Actualisez la liste.')
      return launch({post:row.post,...app,label:app.label+' · '+app.port,path:suggestion?.path},mode)
    }
    const tab=active
    if(!tab?.view)return
    if(action==='cite')return go('citeHere',entry.quote(button))
    if(action==='crop')return crop({...tab,current:()=>active===tab})
    if(action==='hand')return hand(tab)
    if(action==='reload'&&tab.mode==='direct')return tab.reload()
    if(action==='type'){
      const form=$('.screenInput',node)
      form.hidden=!form.hidden
      if(!form.hidden)$('input',form).focus()
      else $('input',form).value=''
    }
    if(['back','forward','reload','enter'].includes(action))
      tab.view.enqueue(action==='enter'?{kind:'key',key:'Enter'}:{kind:action})
  }
  node.onclick=e=>{
    const button=e.target.closest('[data-browse]')
    if(button&&!button.disabled){e.preventDefault();run(button).catch(fail)}
  }
  entry.visit=value=>{
    const url=new URL(value)
    const post=posts.find(p=>p.id===activePost)
    if(!post||url.protocol!=='https:'||url.port||url.username||url.password)
      throw Error('Cette adresse nécessite le navigateur système. Utilisez le clic droit sur le lien.')
    return launch({post,url:url.href,label:url.hostname},'shared')
  }
  entry.suggest=value=>{
    const proposal=asLocal(value)
    if(!proposal)return
    if(active){
      notice('Fermez la page avec le bouton Applications pour retrouver le port '+proposal.port+'.')
      suggestion=proposal
    }else{
      suggestion=proposal
      showSuggestion();draw()
      if(!matchCount)scan()
    }
  }
  entry.close=()=>{closed=true;leave()}
  entry.suspend=()=>{
    visible=false
    clearTimeout(refreshId)
    active?.view?.visible?.(false)
  }
  entry.resume=()=>{
    if(!visible){
      visible=true
      if(active)active.view?.visible?.(true)
      else scan()
    }
    if(active?.mode==='shared'&&active.view)controls(active,active)
  }
  home()
}
