import { $,pendingSends,state as s,esc,icon,agent,fail,doAction } from './ui.mjs'
import { keyboardAction } from './shortcuts.mjs'
import { scanSecrets } from './secret-text.mjs'
import { outboxDraft,holdPaneDraft } from './outbox.mjs'
import { beginView,viewEpoch } from './client.mjs'

// Les champs appartiennent au volet, jamais à la disposition enregistrée.
// Les commandes passent par le compositeur complet du destinataire vérifié.
const controls=new WeakMap()
function tool(action,symbol,label,classes=''){
  return '<button type="button" class="bt ico '+classes+'" data-pane-tool="'+action+'" aria-label="'+esc(label)+'" data-tip="'+esc(label)+'">'+icon(symbol)+'</button>'
}
export function showPaneDraft(host,row,label,local){
  const tile=host?.parentElement
  if(!tile)return
  let box=$('.paneDraft',tile)
  if(!row||row.archived||row.offline||row.custody!=='active'||!row.draft){box?.remove();return}
  const draft=row.draft,files=draft.files||[],refs=draft.refs||[]
  const pending=local&&pendingSends.has(row.id)
  const value=pending?'':(local?outboxDraft(row.id)?.text:null)??draft.text
  const signature=JSON.stringify([row.target,row.version,row.generation,pending,value,files.map(x=>x.id),row.waiting,label])
  if(box&&(controls.get(box)?.signature===signature||box.matches(':focus-within')))return
  if(!box){
    box=document.createElement('div')
    box.className='paneDraft'
    host.after(box)
  }
  const name=local&&agent(row.target)?.name||label
  const queued=(row.waiting||[]).map(w=>'<div class="panePending">'+icon('Clock3',13)+'<span>'+esc(w.text||w.files?.[0]?.name||'Message en attente')+'</span></div>').join('')
  const pieces=files.map(f=>'<span class="tileAttachment">'+icon('Paperclip',14)+esc(f.name)+'</span>').join('')
  const attachments=pieces+(refs.length?'<span class="tileAttachment">'+icon('Quote',14)+refs.length+'</span>':'')
  const canSend=value.trim()||files.length||refs.length
  box.innerHTML=(queued?'<div class="paneQueue">'+queued+'</div>':'')+
    '<div class="paneBox">'+(attachments?'<div class="panePieces">'+attachments+'</div>':'')+
    '<textarea rows="2" enterkeyhint="send" placeholder="Écrire un message… ($ compétence, @ fichier)" aria-label="Écrire à '+esc(name)+'"></textarea>'+
    '<div class="line footbar">'+(local?tool('attach','Paperclip','Joindre un fichier à ce message'):'')+
    '<span class="gap"></span>'+(local?tool('send','ArrowUp','Envoyer à '+name,'send'):'')+'</div></div>'
  const field=$('textarea',box)
  field.value=value
  field.readOnly=!local||pending
  if(local)$('.send',box).disabled=pending||!canSend
  controls.set(box,{row,signature,local,field,value})
}

export function startPaneDraft(root,activate){
  let switching
  function start(box,action){
    const item=controls.get(box)
    if(!item||item.pending)return
    const {row,field,local}=item
    const index=Number(box.closest('.tile').dataset.cell)
    item.pending=true
    const ready=()=>{
      if(switching===item)switching=null
      const current=s.f,msg=$('#msg')
      if(!msg||msg.readOnly||current?.id!==row.id||current.target!==row.target||
        current.generation!==row.generation||current.version!==row.version||msg.value!==field.value)return
      if(!action)msg.setSelectionRange(field.selectionStart,field.selectionEnd)
      if(action==='attach')doAction('attach')
      else if(action==='send'||action==='sendNow')doAction(action)
    }
    // Pendant la sauvegarde du volet précédent, retenir aussi la première
    // frappe et le raccourci. Ne jamais les rejouer sur une autre cible.
    field.oninput=()=>{
      if(!local)return
      const {text}=scanSecrets(field.value)
      if(field.value!==text)field.value=text
      try{holdPaneDraft(row,text)}
      catch(error){beginView();fail(error)}
    }
    field.onkeydown=e=>{
      const key=keyboardAction(e,s.prefs?.shortcuts)
      if(!key)return
      e.preventDefault()
      if(!e.repeat&&!action)action=key
    }
    const opening=activate(index,local?ready:null)
    item.ticket=viewEpoch
    switching=item
    opening.catch(error=>{
      field.blur()
      fail(error)
    }).finally(()=>{
      if(switching===item)switching=null
      item.pending=false
    })
  }
  root.addEventListener('focusin',e=>{
    // Un retour au champ précédent pendant sa sauvegarde annule le passage.
    if(e.target.id==='msg'&&switching?.field.isConnected&&switching.ticket===viewEpoch){
      beginView()
      switching=null
    }
    if(e.target.matches('.paneDraft textarea'))start(e.target.closest('.paneDraft'))
  })
  root.addEventListener('click',e=>{
    const box=e.target.closest('.paneDraft')
    if(!box||e.target.matches('textarea'))return
    const tool=e.target.closest('[data-pane-tool]')
    if(tool)start(box,tool.dataset.paneTool)
    else $('textarea',box)?.focus({preventScroll:true})
  })
}
