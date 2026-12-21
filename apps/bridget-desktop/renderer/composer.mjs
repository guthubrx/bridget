import { $,api,state as s,agent,target,enabled,defaults,runtime,icon,esc,button,go,doAction,register,toast,
  area,actForm,submit,dialog,closeDialog,note,check,fail,clamp } from './ui.mjs'
import { fit } from './layout.mjs'
import { engineName,effortName,provider } from './picker.mjs'

let editor=null
export function clearEditor(){
  editor?.resize?.disconnect()
  editor?.controller.detruire()
  editor=null
}
function size(){
  const m=$('#msg')
  if(!m)return
  m.style.height='0'
  m.style.height=clamp(m.scrollHeight,54,Math.max(80,innerHeight*.3))+'px'
}
function label(){
  const f=s.f,a=target(),opts=runtime()
  if(a.kind==='local')return [a.id===f.agent?'':a.name,opts.localModel||'Choisir un modèle local'].filter(Boolean).join(' · ')
  if(a.kind==='contact')return a.id===f.agent?'Changer d’agent':a.name
  return [a.id===f.agent?'':a.name,opts.engine?engineName(opts.engine):'',opts.model,effortName(opts.effort),
    opts.machine,opts.account?'Compte demandé':'',opts.access==='edit'?'Modification':'',!opts.engine&&!opts.model?'Automatique':''].filter(Boolean).join(' · ')
}
function route(){
  const a=target()
  const opts=runtime()
  const help=a.kind==='local'?'Choisir le modèle installé ou passer la suite à un autre agent.':
    a.kind==='contact'?'Cet agent utilise sa session. Choisir un autre destinataire ou transmettre le contexte à un profil géré par Bridget.':
    'Choisir le moteur, le modèle, l’effort, la machine, l’abonnement et les autorisations du prochain envoi. Un choix automatique revient à Bridget.'
  return '<button class="bt route" type="button" aria-haspopup="true" data-act="picker" data-popup="true" data-tip="'+esc(help)+'" aria-label="Choisir le destinataire et le modèle">'+
    provider(a.kind==='local'?'ollama':a.kind==='contact'?'contact':opts.engine,16)+'<span>'+esc(label())+'</span>'+icon('ChevronDown',13)+'</button>'
}
function attachment(f){
  return '<div class="line chip">'+button('attachment','File',f.name,'Voir la copie locale jointe au prochain message.','small',f.id)+button('detach','X','','Retirer '+f.name+' du brouillon. Le fichier d’origine est conservé.','small',f.id)+'</div>'
}
function updateButtons(){
  if(!editor)return
  const {f}=s
  const disabled=s.sending||(!$('#msg').value.trim()&&!editor.files.length)
  $('#send').disabled=disabled
  $('#msg').readOnly=!!s.sending
  for(const el of document.querySelectorAll('.foot [data-act]:not(#send)'))el.disabled=!!s.sending
  $('.composer').classList.toggle('writing',Boolean($('#msg').value||editor.files.length))
  const a=agent(f.agent)
  a.hasDraft=$('#msg').value.length>0||editor.files.length>0
}
export function controls(){
  if(!editor||editor.id!==s.f?.id)return
  const f=s.f
  $('.routebox').innerHTML=route()
  const delegate=$('#delegate')
  delegate.hidden=!enabled('bridget')
  $('.attachments').innerHTML=editor.files.map(attachment).join('')
  const change=f.handoff!=null||f.target!==f.agent||Object.keys(f.options).length>0
  $('.handoff').innerHTML=change?'<div class="line wrap">'+button('reviewHandoff','ArrowRightLeft',f.handoff?'Contexte à transmettre':'Prochain envoi',
    'Revoir le destinataire, les réglages et le texte partagé avant de transmettre.','small',f.id)+
    (f.history.length?button('backTarget','Undo2','Revenir','Rétablir les choix précédents sans envoyer ni annuler un travail.','small'):'')+'</div>':''
  const disconnected=target().kind!=='local'&&!enabled('bridget')
  $('.connectionNote').innerHTML=disconnected?button('settings','Unplug','Bridget désactivé · Régler la liaison','Votre texte reste sur ce Mac. Activez Bridget ou choisissez un agent local.','textlink','project'):''
  updateButtons()
  fit()
}
function changed(){
  const ed=editor
  ed.count++
  ed.controller.notifierChangement({text:$('#msg').value,files:[...ed.files],count:ed.count})
  updateButtons()
  size()
}
async function save(){
  const ed=editor
  if(!ed||ed.saved===ed.count)return
  // Une écriture antérieure peut être en cours. On attend aussi celle de la
  // dernière frappe avant toute navigation, fermeture ou émission.
  while(ed===editor&&ed.saved!==ed.count){
    const previous=ed.saved
    await ed.controller.forcerEnregistrement()
    await ed.writing
    if(ed.error)throw ed.error
    if(previous===ed.saved&&ed.saved!==ed.count)throw Error('Le brouillon est toujours en cours d’enregistrement.')
  }
}
export function mountComposer(){
  clearEditor()
  const f=s.f,host=$('.foot')
  if(f.archived){
    host.innerHTML='<div class="closed">'+icon('Archive')+'Ce fil est archivé.'+button('archive','ArchiveRestore','Rouvrir','Réactiver cet échange. Le brouillon et les pièces sont conservés.','outlined',f.id)+'</div>'
    return
  }
  host.innerHTML='<div class="connectionNote"></div><div class="handoff"></div><div class="composer"><div class="attachments"></div>'+
    '<textarea id="msg" rows="2" placeholder="Écrire un message..." aria-label="Écrire un message" maxlength="150000" data-tip="Votre message reste dans le brouillon de ce fil jusqu’à l’envoi. Entrée pour envoyer, Maj + Entrée pour une nouvelle ligne."></textarea>'+
    '<div class="line footbar">'+button('attach','Paperclip','','Joindre une copie locale d’un fichier. Les messages Bridget acceptent du texte. Les images nécessitent un modèle local compatible.')+
    button('delegate','Workflow','Déléguer','Donner un travail distinct à un sous-agent via Bridget. Le brouillon du fil n’est pas inclus.').replace('<button','<button id="delegate"')+
    '<span id="draftLamp" aria-live="polite"></span><div class="routebox"></div>'+
    button('send','ArrowUp','','Envoyer le message et les pièces au destinataire choisi. Entrée.','send').replace('<button','<button id="send"')+'</div></div>'
  const field=$('#msg')
  field.value=f.draft.text
  const ed={id:f.id,files:f.draft.files.slice(),version:f.version,saved:0,count:0,writing:Promise.resolve()}
  const lamp=window.DraftKit.creerIndicateurBrouillon(document)
  $('#draftLamp').append(lamp.element)
  ed.controller=window.DraftKit.creerControleurSauvegardeAuto({delaiMs:240,
    enregistrer(v){
      if(ed.saved>=v.count)return
      ed.writing=api.draft({id:f.id,version:ed.version,text:v.text,files:v.files}).then(({version})=>{
        ed.version=version
        if(s.f?.id===ed.id){s.f.version=version;s.f.draft={text:v.text,files:v.files}}
        ed.saved=v.count
        ed.error=null
      }).catch(e=>{ed.error=e;throw e})
      return ed.writing
    },
    surEtat:(value,detail)=>{
      lamp.definirEtat(value,detail)
      if(value==='erreur'||value==='conflit')toast(detail||'Le brouillon reste dans la saisie.',true)
    }})
  editor=ed
  let width
  ed.resize=new ResizeObserver(([entry])=>{
    if(ed===editor&&width!==entry.contentRect.width){
      width=entry.contentRect.width
      if(width)size()
    }
  })
  ed.resize.observe(field)
  field.oninput=changed
  field.onkeydown=e=>{
    if(e.key==='Enter'&&!e.isComposing&&!e.shiftKey&&!e.altKey&&!e.ctrlKey){
      e.preventDefault()
      if(!e.repeat&&!$('#send').disabled)doAction('send')
    }
  }
  controls()
  size()
}
async function addFiles(files,ed=editor){
  if(!ed||ed!==editor||s.sending)throw Error('Ouvrez un fil actif avant de joindre les pièces.')
  const added=files.filter(f=>!ed.files.some(old=>old.id===f.id))
  if(added.length+ed.files.length>12)throw Error('Vous pouvez joindre au plus douze pièces.')
  ed.files.push(...added)
  changed()
  controls()
  await save()
  $('#msg').focus()
}
async function send(){
  if(!editor||s.sending||$('#send').disabled)return
  const ed=editor,f=s.f
  s.sending=true
  updateButtons()
  try{
    await save()
    if(s.f?.id!==ed.id)throw Error('La conversation a changé avant l’envoi.')
    const key=crypto.randomUUID()
    await api.send({key,thread:f.id,target:f.target,version:ed.version,text:$('#msg').value})
    if(s.f?.id===f.id){
      await go('reload',{resetDraft:true,end:true})
    }
  }finally{
    s.sending=false
    updateButtons()
    $('#msg')?.focus()
  }
}
async function delegate(){
  if(!s.f||s.f.archived)throw Error('Ouvrez une conversation pour déléguer.')
  if(!enabled('bridget'))return go('settings','project')
  const f=s.f,p=s.p
  const link=f.kairn?.share&&enabled('kairn',p)?f.kairn:null
  let opts={}
  const d=dialog('Déléguer une mission','<form class="stack">'+area('task','Travail à confier au sous-agent','','required maxlength="64000" placeholder="Décrivez le résultat attendu et les vérifications à faire."')+
    check('share','Joindre un extrait de cette conversation',false,'Prévisualiser et modifier les derniers échanges avant l’envoi. Aucune pièce du brouillon ne sera jointe.')+
    '<div id="excerpt" hidden>'+area('context','Extrait transmis','','maxlength="10000"')+'</div>'+
    (link?check('taskLink','Joindre la référence Kairn · '+link.title,true,
      'Partager la référence '+link.project+' / '+link.item+' choisie dans ce fil. Décocher pour cette mission uniquement. Les pièces ne sont pas jointes.'):'')+
    '<div class="stack" id="delegationDefaults"></div>'+
    note('Votre brouillon et ses pièces restent ici.')+
    '<div class="line end formEnd">'+button('dismissDialog','','Annuler','Fermer sans confier de travail.','outlined')+submit('Déléguer')+'</div></form>','wide')
  const form=$('form',d)
  const update=()=>go('defaultsEditor',{host:$('#delegationDefaults'),project:p,options:opts,base:defaults(null,p),
    onChange:next=>{opts=next;update().catch(fail)}})
  form.elements.share.onchange=async e=>{
    $('#excerpt',form).hidden=!e.target.checked
    if(e.target.checked&&!form.elements.context.value)form.elements.context.value=await api.context({id:f.id})
  }
  form.elements.task.focus()
  await update()
  const key=crypto.randomUUID()
  actForm(form,async v=>{
    await save()
    if(f.id!==s.f?.id)throw Error('La conversation a changé.')
    const reference=link&&v.taskLink?{project_id:link.project,item_id:link.item}:null
    await api.send({key,thread:f.id,target:f.target,version:editor.version,text:v.task,options:opts,delegate:true,reference,context:v.share?v.context:''})
    closeDialog()
    await go('reload',{end:true})
  })
}

export function startComposer(){
  window.addEventListener('resize',size)
  register({
    save,send,delegate,
    async attach(){
      if(!editor)throw Error('Ouvrez une conversation pour joindre une pièce.')
      const ed=editor,files=await api.openFiles({id:s.p.id})
      if(files.length)await addFiles(files,ed)
    },
    addFiles,
    detach(id){editor.files=editor.files.filter(f=>f.id!==id);changed();controls();return save()},
    async insert(text){
      const f=$('#msg')
      if(!f||s.sending)throw Error('Ouvrez une conversation pour ajouter du texte au brouillon.')
      const content=(f.value&&!f.value.endsWith('\n')?'\n':'')+String(text)
      if(f.value.length+content.length>f.maxLength)throw Error('Ce texte est trop long pour le brouillon.')
      f.value+=content
      changed()
      f.focus()
      await save()
      toast('Ajouté au brouillon.')
    }
  })
}
