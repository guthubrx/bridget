import {characters,quoteLimit} from './text-size.mjs'
import {heldCaption} from './message-state.mjs'
import {logoPath} from './mark.mjs'
// Gestes sur les messages : répondre, citer, bifurquer, lire d'ici, question
// annexe et messages en attente. Aucun de ces gestes ne lance un travail seul.
import { $,state as s,api,agent,esc,icon,button,register,go,toast,stamp,note,fail,done,askDialog,dialog } from './ui.mjs'
import {atBottom} from './feed.mjs'
import {activeTurn} from './turn-states.mjs'
import { prose,userProse } from './prose.mjs'

let bar=null,selection=null

export function refChips(refs,removable=false){
  if(!refs?.length)return ''
  const count=removable&&refs.length>3?'<div class="refCount">'+refs.length+' références</div>':''
  return count+'<div class="refChips">'+refs.map((r,i)=>'<span class="refChip">'+
    '<button type="button" class="refOpen" data-act="openRef" data-id="'+esc(r.message)+'" data-tip="'+esc((r.quote?'Passage cité':'Message visé')+' · '+r.name+' · '+stamp(r.time)+'. Ouvrir dans la conversation.')+'">'+
    icon(r.quote?'Quote':'Reply',13)+'<span>'+(r.shortened?'Début uniquement · ':'')+esc(r.excerpt)+'</span></button>'+
    (removable?'<button type="button" class="refDrop" data-act="dropRef" data-id="'+i+'" aria-label="Retirer cette référence">'+icon('X',12)+'</button>':'')+'</span>').join('')+'</div>'
}
export function forkMark(f){
  const from=f.forkedFrom
  if(!from)return ''
  const known=agent(agent(f.agent)?.parent)
  return '<div class="forkMark">'+icon(from.side?'MessageCircleQuestion':'GitFork',13)+'<span>'+(from.mission?'Mission confiée par':from.side?'Question annexe à':'Bifurqué depuis')+'</span>'+
    (known?'<button type="button" class="textlink" data-act="openSource" data-tip="Ouvrir la réponse d’origine. Ce fil garde sa propre copie.">'+esc(from.name||from.title)+'</button>':'<span>'+esc(from.name||from.title)+'</span>')+
    '<time>'+esc(stamp(from.time))+'</time>'+
    (known&&!from.side&&!from.mission&&!s.offline?'<button class="textlink" type="button" data-act="migrationPreview" data-tip="Comparer les deux fils sans changer leurs droits.">Comparer les fils</button>':'')+'</div>'
}
// Aucun contenu de message ni justificatif privé ne figure dans cette vue.
function migrationSummary({simulation,authorized,history:h,source,destination}){
  if(simulation!==true||authorized!==false)throw Error('Comparaison indisponible. Gardez le fil d’origine.')
  const describe=a=>[
    a.archived&&'Fil archivé',a.active&&'Travail en cours',a.queued&&'Message en attente',a.draft&&'Brouillon',
    a.following&&'Suivi en cours',a.followed&&'Source externe',a.localGrants&&'Rappel local',
    a.mandate&&'Consignes propres',a.pilot&&'Pilote',a.references&&'Références',a.handoff&&'Passation',
    a.children&&'Profils liés',a.otherThreads&&'Autres fils',a.directContact&&'Contact direct',
    !a.uniqueRecipient&&'Destinataire à vérifier',
    ({pending:'Adresse en attente',cached:'Adresse enregistrée',archived:'Adresse archivée'})[a.addressState]||'Adresse à vérifier'
  ].filter(Boolean).join(' · ')
  const counts=[[h.excluded,'message exclu','messages exclus'],[h.after,'message ultérieur','messages ultérieurs'],
    [h.missing,'pièce manquante','pièces manquantes'],[h.citations,'citation','citations']]
    .filter(([n])=>n>0).map(([n,one,many])=>n+' '+(n===1?one:many)).join(' · ')
  return '<div class="stack"><strong>'+
    (h.match?'Les messages copiés correspondent au point de bifurcation.':'La copie présente un écart. Vérifiez les deux historiques.')+
    '</strong>'+(counts?note(counts):'')+'<section><strong>Fil d’origine</strong>'+note(describe(source))+
    '</section><section><strong>Ce fil</strong>'+note(describe(destination))+'</section>'+
    note('Gardez le fil d’origine. Les rôles, la mémoire privée, les rappels externes et les contacts restent à vérifier. Aucune responsabilité transférée.')+'</div>'
}

const finished=m=>m.role==='assistant'&&!m.agentMail&&!m.meta?.partial&&!activeTurn(m.meta?.status)
export function messageGestures(m){
  if(s.f?.archived||s.offline)return ''
  return button('replyTo','Reply','','Répondre à ce message. L’agent saura exactement lequel vous visez.','small',m.id)+
    (finished(m)?button('fork','GitFork','','Bifurquer d’ici. Un nouveau fil s’ouvre avec l’historique jusqu’à cette réponse.','small',m.id):'')
}

// Barre flottante : uniquement pour un passage d'une seule réponse.
function pickSelection(){
  const sel=getSelection()
  if(!sel||sel.isCollapsed||!sel.rangeCount)return null
  const range=sel.getRangeAt(0)
  const text=sel.toString().trim()
  const at=node=>(node.nodeType===1?node:node.parentElement)?.closest('.responseText')
  const host=at(range.startContainer)
  if(!text||!host||host!==at(range.endContainer))return null
  const id=Number(host.closest('[data-message]')?.dataset.message)
  if(!id||!host.closest('.feed'))return null
  const before=document.createRange()
  before.selectNodeContents(host)
  before.setEnd(range.startContainer,range.startOffset)
  return {id,text,prefix:before.toString().length,box:range.getBoundingClientRect()}
}
function hideBar(){bar?.remove();bar=null;selection=null}
function showBar(){
  const found=pickSelection()
  if(!found||s.offline||s.f?.archived){hideBar();return}
  hideBar()
  selection=found
  const long=characters(found.text)>quoteLimit
  bar=document.createElement('div')
  bar.className='selectionBar'
  bar.setAttribute('role','toolbar')
  bar.setAttribute('aria-label','Actions sur la sélection')
  bar.innerHTML=button('citeSelection','Quote','Citer',long?'Sélection trop longue. Raccourcissez-la pour la citer.':'Ajouter ce passage à votre message.','small','',long?'disabled':'')+
    (s.f?.forkedFrom?.side?'':button('askAside','MessageCircleQuestion','Question annexe',long?'Sélection trop longue. Raccourcissez-la.':'Poser une question à côté, sans toucher à cette conversation.','small','',long?'disabled':''))+
    button('readFrom','Volume2','Lire d’ici','Lire cette réponse à voix haute à partir d’ici.','small')
  $('#desktop').append(bar)
  const b=found.box,width=bar.offsetWidth,height=bar.offsetHeight
  const top=b.top-height-8
  bar.style.left=Math.max(8,Math.min(innerWidth-width-8,b.left+b.width/2-width/2))+'px'
  bar.style.top=(top<56?Math.min(innerHeight-height-8,b.bottom+8):top)+'px'
}
function taken(){
  if(!selection)throw Error('Sélectionnez un passage dans une réponse.')
  const value=selection
  hideBar()
  getSelection()?.removeAllRanges()
  return value
}

function heldNote(row,control){
  const caption=heldCaption(row,control)
  if(!caption)return ''
  const blocked=row.state==='unknown'||row.note
  return '<small class="heldNote'+(blocked?' warn':'')+'">'+
    (blocked?icon('CircleAlert',13):icon('Clock3',13))+esc(caption)+'</small>'
}
function heldPiece(f){
  if(!f.id||f.missing)return '<span class="heldNote warn">'+icon('CircleAlert',14)+esc(f.name)+' indisponible</span>'
  const image=f.mime?.startsWith('image/')
  const pdf=f.mime==='application/pdf'||/\.pdf$/i.test(f.name)
  const name=esc(f.name),id=esc(f.id)
  const attrs=image?' data-held-image="'+id+'" data-img-file="'+id+'" data-img-name="'+name+'"':' data-tip="'+name+'"'
  const drawing=image?'<span class="thumbFallback">'+icon('Image',16)+'</span>':
    pdf?icon('File',23)+'<span class="pdfMark">PDF</span>':icon('Paperclip',17)
  return '<button type="button" class="bt ico heldPiece'+(pdf?' heldPdf':'')+'" data-act="heldPiece" data-id="'+id+'" aria-label="Ouvrir '+name+'"'+attrs+'>'+drawing+'</button>'
}
export function mailSender(row){
  const mail=row.agentMail
  if(!mail)return ''
  const label=mail.name||'Agent Bridget'
  const info=row.role==='assistant'
  const symbol=mail.urgent?'ArrowUp':info?'Info':'Clock3'
  const tip=mail.urgent?'Urgent · Signalé par l’expéditeur':
    mail.copy?'Copie d’une demande de réponse':
    !info?(row.role?'Demande de réponse':'Demande de réponse · En file'):
    mail.confirmed?'Information · Déjà transmise à la session':
    mail.pending?'Information · En attente de transmission':'Information · Sans réponse attendue'
  return '<div class="mailSender"><img src="'+logoPath+'" alt="Bridget" width="20" height="20">'+
    (mail.copy?'Copie du message de ':'')+'<bdi>'+esc(label)+'</bdi>'+
    '<span class="mailKind'+(mail.urgent?' urgent':'')+'" role="img" aria-label="'+tip+'" data-tip="'+tip+'">'+icon(symbol,15)+'</span>'+
    (mail.confirmed?'<span data-tip="Remise confirmée à la session" role="img" aria-label="Remise confirmée à la session">'+icon('CheckCheck',14)+'</span>':'')+'</div>'
}
// Le préambule de transport existe uniquement sur les demandes mises en file.
// Une information adressée au profil commence directement par le message.
export const requestBody=(row,text)=>row.agentMail&&row.role!=='assistant'?text.slice(text.indexOf('\n')+1):text
function heldText(row){
  const text=mailSender(row)+(row.text?'<p dir="auto">'+esc(requestBody(row,row.text))+'</p>':'')
  return row.files.length?'<div class="heldContent"><div class="heldFiles">'+row.files.map(heldPiece).join('')+'</div>'+text+'</div>':text
}
export function queuePages(page,action){
  if(!page||page.total<=page.size)return ''
  const {offset,size,total}=page
  const title=action==='heldPage'?'En attente':'Sur cet appareil'
  return '<div class="line end pager" role="group" aria-label="'+title+'">'+
    button(action,'ChevronLeft','','Messages précédents.','small',offset-size,offset?'':'disabled')+
    '<span role="status">'+title+' · '+(offset+1)+' à '+Math.min(offset+size,total)+' sur '+total+'</span>'+
    button(action,'ChevronRight','','Messages suivants.','small',offset+size,offset+size<total?'':'disabled')+
    '</div>'
}
export async function confirmTreeSend(f){
  const id=f.control.id
  const yes=await askDialog('Interrompre les sous-agents ?',
    'L’envoi immédiat arrêtera les sous-agents. Avec un envoi normal, votre message attendra la fin de leur travail.',
    'Interrompre et envoyer',true)
  return yes&&s.f?.id===f.id&&s.f.generation===f.generation&&s.f.control?.id===id&&!s.f.control.requested
}
function sendHeldButton(f,row){
  const c=f.control
  if(row.state!=='held'||row.next_choice?.mail||c?.requested)return ''
  if(c&&(row.note||row.target!==f.target||f.waiting.some(w=>w.state!=='held')))return ''
  const mission=c?.mission&&!row.wait_turn&&!row.next_choice?.wake&&!row.next_choice?.retryOf&&
    (c.modelChange?row.next_choice?.after===c.id:!row.next_choice?.after)
  if(c&&!mission&&!(c.followed&&row.wait_turn||c.local&&!row.wait_turn))return ''
  return button('heldNow','ChevronUp','',c?'Interrompre et envoyer ce message.':'Envoyer maintenant','small',row.id,
    mission?'data-stop-mission="'+esc(c.id)+'"':'')
}
export function heldList(f){
  const rows=f?.waiting||[]
  if(!rows.length)return ''
  const page=f.waitingPage
  const nav=queuePages(page,'heldPage')
  return nav+'<section class="heldBox" aria-label="Messages en attente">'+
    rows.map((r,i)=>'<div class="heldRow" data-held="'+esc(r.id)+'"><div class="heldText">'+refChips(r.refs)+heldText(r)+heldNote(r,f.control)+'</div>'+
      '<div class="heldActions">'+
      (r.state==='held'&&!r.next_choice?.mail?(i||page?.offset?button('heldFirst','ArrowUpToLine','','Faire passer ce message en premier.','small',r.id):'')+
        button('heldEdit','Pencil','','Modifier le message','small',r.id):'')+
      button('heldRemove','X','','Retirer le message','small',r.id)+sendHeldButton(f,r)+'</div></div>').join('')+'</section>'
}
async function held(id,operation,more={}){
  const result=await api.held({id,operation,generation:s.f?.generation,...more}).finally(()=>go('reload'))
  return result
}
async function editHeld(id){
  const f=s.f,row=f?.waiting?.find(r=>r.id===id)
  if(!row||$('.heldForm'))return
  const expected={thread:f.id,target:f.target,text:row.text}
  await held(id,'beginEdit',{expected})
  const host=$('[data-held="'+id+'"]')
  if(!host||s.f?.id!==f.id||s.f.generation!==f.generation)return
  host.innerHTML='<form class="heldForm"><textarea dir="auto" aria-label="Modifier le message en attente" rows="3">'+esc(row.text)+'</textarea><div class="line end">'+
    '<button type="button" class="bt small" data-cancel>Annuler</button><button type="submit" class="bt small primary">Enregistrer</button></div></form>'
  const form=$('form',host),field=$('textarea',form)
  field.focus()
  field.setSelectionRange(field.value.length,field.value.length)
  const close=()=>go('refreshHeld')
  const finish=async operation=>{
    if(field.disabled||s.f?.id!==f.id||s.f.generation!==f.generation)return
    field.disabled=true
    try{
      await held(id,operation,{text:field.value,expected})
      if(form.isConnected)close()
    }catch(error){field.disabled=false;fail(error)}
  }
  $('[data-cancel]',form).onclick=()=>finish('cancelEdit')
  field.onkeydown=e=>{
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();finish('cancelEdit')}
    if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();form.requestSubmit()}
  }
  form.onsubmit=e=>{e.preventDefault();finish('edit')}
}

// Le volet droit a sa propre conversation. Le fil principal ne reçoit rien.
let aside=null
const working=f=>f.jobs.findLast(j=>['local','mission'].includes(j.kind)&&!done(j))
function asideBody(f){
  const start=f.messages.findIndex(m=>m.id===f.forkedFrom?.last)
  const own=f.messages.slice(start+1)
  const active=working(f),problem=f.jobs.findLast(j=>['failed','refused','unknown'].includes(j.phase))
  const refs=f.draft.refs||[],later=(f.waiting||[]).map(r=>'<div class="mine isWaiting">'+mailSender(r)+'<div class="mineText">'+userProse(requestBody(r,r.text),r.files)+'</div><small>'+esc(r.note||'En attente')+'</small></div>').join('')
  return '<div class="asideFeed">'+(own.length?'':'<div class="asideIntro">'+(refs.some(r=>r.quote)?refChips(refs.filter(r=>r.quote)):'')+
      note('Posez votre question. L’agent connaît la conversation et peut lire les fichiers, sans les modifier.')+'</div>')+
    own.map(m=>m.role==='user'||m.agentMail?'<div class="mine">'+mailSender(m)+refChips(m.meta?.refs?.filter(r=>r.quote))+'<div class="mineText">'+userProse(requestBody(m,m.body),m.files)+'</div></div>':
      m.role==='assistant'?'<div class="answer"><div class="responseText gk-prose" data-gk-prose="true">'+prose(m.body)+'</div></div>':'').join('')+
    (active?'<div class="asideWork" role="status">'+(active.phase==='decision'?icon('MessageCircleQuestion',14)+'Une décision est attendue. ':'<i class="spinning">'+icon('LoaderCircle',14)+'</i>L’agent prépare sa réponse. ')+
      (active.phase==='decision'?button('open','ArrowRight','Ouvrir','Ouvrir cette question comme une conversation.','small outlined',f.id):'')+'</div>':
    problem&&f.jobs.at(-1)===problem?'<div class="problem" role="alert">'+icon('CircleAlert')+'<span>'+esc(problem.details.reason||'La question n’a pas abouti.')+'</span></div>':'')+later+
    (f.waitingPage?button('open','ArrowRight','Voir les '+f.waitingPage.total+' messages en attente','Ouvrir cette conversation.','small',f.id):'')+'</div>'
}
async function paintAside({t,host}){
  const f=await api.thread({id:t.id})
  aside={id:t.id,host,f}
  host.innerHTML='<div class="asideHead">'+icon('MessageCircleQuestion',14)+'<span>À côté de « '+esc(f.forkedFrom?.name||f.title)+' »</span><span class="gap"></span>'+
    button('open','SquareArrowOutUpRight','','Ouvrir cette question comme une conversation.','small',f.id)+'</div><div class="asideBody">'+asideBody(f)+'</div>'+
    '<form class="asideForm composer"><textarea aria-label="Votre question" rows="2" maxlength="20000" placeholder="Votre question…"></textarea>'+
    '<div class="line end"><button type="submit" class="bt send" aria-label="Envoyer la question">'+icon('ArrowUp')+'</button></div></form>'
  const form=$('form',host),field=$('textarea',form)
  field.value=f.draft.text
  field.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();form.requestSubmit()}}
  form.onsubmit=e=>{e.preventDefault();ask(form,field).catch(fail)}
  field.focus()
}
async function ask(form,field){
  const text=field.value.trim(),view=aside
  if(!text||form.dataset.busy)return
  form.dataset.busy='1'
  field.readOnly=true
  try{
    const f=await api.thread({id:view.id})
    const {version}=await api.draft({id:f.id,version:f.version,generation:f.generation,text,files:f.draft.files,refs:f.draft.refs})
    await api.send({key:crypto.randomUUID(),thread:f.id,target:f.target,generation:f.generation,version,text})
    field.value=''
    await refreshAside()
  }finally{delete form.dataset.busy;field.readOnly=false;field.focus()}
}
export async function refreshAside(){
  const view=aside
  if(!view?.host.isConnected||s.panel?.type!=='side')return
  const f=await api.thread({id:view.id}).catch(()=>null)
  if(!f||aside!==view||!view.host.isConnected)return
  const body=$('.asideBody',view.host),page=$('#page')
  const near=atBottom(page)
  const html=asideBody(f)
  if(view.html!==html)body.innerHTML=html
  view.html=html
  view.f=f
  if(near)page.scrollTop=page.scrollHeight
}

async function branch(id,options={}){
  const f=s.f
  if(!f)return
  await go('save')
  return api.fork({thread:f.id,message:Number(id),generation:f.generation,...options})
}
export function startBranches(){
  document.addEventListener('selectionchange',()=>{if(bar&&getSelection()?.isCollapsed)hideBar()})
  document.addEventListener('pointerup',e=>{if(e.button!==2&&!e.target.closest?.('.selectionBar'))setTimeout(showBar,0)})
  document.addEventListener('keyup',e=>{if(e.shiftKey&&e.key.startsWith('Arrow'))showBar()})
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&bar){e.stopImmediatePropagation();hideBar()}},true)
  document.addEventListener('scroll',hideBar,true)
  // Le clic droit ouvre le menu de lecture et de prononciation du même passage.
  document.addEventListener('contextmenu',hideBar,true)
  register({
    replyTo:id=>go('addRef',{message:Number(id)}),
    citeSelection(){const v=taken();return go('addRef',{message:v.id,quote:v.text})},
    async readFrom(){const v=taken();return go('listenFrom',v)},
    async fork(id,el){
      if(el)el.disabled=true
      try{
        const next=await branch(id)
        await go('refresh')
        await go('open',next.id)
      }finally{if(el?.isConnected)el.disabled=false}
    },
    async askAside(){
      const v=taken()
      const next=await branch(v.id,{side:true,quote:v.text})
      await go('refresh')
      await go('panel',{type:'side',id:next.id,label:v.text.replace(/\s+/g,' ').slice(0,38)})
    },
    openSide:id=>go('panel',{type:'side',id,label:'Question annexe'}),
    'paint-side':paintAside,
    async openRef(id){
      const found=$('.feed [data-message="'+Number(id)+'"]')
      if(!found){
        while(!$('.feed [data-message="'+Number(id)+'"]')&&s.f?.hasOlder)await go('earlier')
      }
      if(!$('.feed [data-message="'+Number(id)+'"]'))return toast('Ce message ne se trouve pas dans ce fil.',true)
      return go('showPassage',id)
    },
    async migrationPreview(_,el){
      const f=s.f
      if(!f?.forkedFrom||f.forkedFrom.side||el.disabled)return
      el.disabled=true
      try{
        const report=await api.migrationPreview({thread:f.id,generation:f.generation})
        if(!el.isConnected||s.f?.id!==f.id||s.f.agent!==f.agent||s.f.generation!==f.generation)return
        dialog('Comparer les fils',migrationSummary(report))
      }finally{if(el.isConnected)el.disabled=false}
    },
    async openSource(){
      const from=s.f?.forkedFrom
      if(!from)return
      await go('open',from.thread)
      await go('openRef',from.message)
    },
    async heldNow(id,el){
      const f=s.f,row=f?.waiting?.find(r=>r.id===id)
      if(!row||el?.disabled)return
      if(el)el.disabled=true
      try{
        const expected={thread:f.id,target:f.target,control:f.control?.id??null,text:row.text,recipient:f.offlineRecipient,note:row.note}
        if(el?.dataset.stopMission){
          if(!f.control?.mission||el.dataset.stopMission!==f.control.id)throw Error('La mission a changé. Vérifiez le fil.')
          if(f.control.waiting){
            if(!await confirmTreeSend(f))return
            expected.stopTree=true
          }
          expected.stopMission=true
        }
        if(row.target!==f.target&&!await askDialog('Confirmer le nouveau destinataire ?',
          'Ce message était destiné à '+(agent(row.target)?.name||'un autre agent')+'. Il sera transmis à '+(agent(f.target)?.name||'l’agent actuel')+', avec ses éventuelles pièces jointes.','Envoyer'))return
        if(s.f?.id!==f.id||s.f?.generation!==f.generation)return
        const r=await held(id,f.control?'interrupt':'now',{expected})
        if(r===null)return
        if(r?.requested)return toast('Arrêt demandé. Envoi dès l’arrêt effectif.')
        if(r?.alreadyReceived)return
        if(r?.paused)return toast('Copie refusée. Le texte reste en pause, sans renvoi automatique.')
        if(r?.waitingForSession||r?.waitingForReceipt||r?.later||r?.waiting&&r.sent!==false)return
        toast(r?.sent?'Transmission demandée. La lecture reste à confirmer.':'Remise à vérifier. Rien n’est renvoyé.',r?.sent===false)
      }finally{if(el?.isConnected)el.disabled=false}
    },
    async heldPage(offset,el){
      if(el?.disabled||!s.f?.waitingPage||$('.heldForm'))return
      await go('reload',{waitingOffset:Number(offset)})
    },
    heldFirst:id=>held(id,'move',{before:s.f.waitingPage?.first||s.f.waiting[0].id}),
    heldEdit:editHeld,
    async heldRemove(id){
      const row=s.f?.waiting?.find(r=>r.id===id),field=$('#msg')
      await held(id,'remove')
      if(row?.text&&!row.next_choice?.mail&&field&&field===$('#msg')&&!field.value.trim())await go('insert',row.text)
    }
  })
}
