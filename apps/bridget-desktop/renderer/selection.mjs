import { $,state as s,api,agent,icon,menuAction,register,popup,formDialog,input,toast,fold } from './ui.mjs'
import { listen,busy } from './pronunciation.mjs'

let picked=null
const words=text=>text.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu,'')
// Un mot ou un nom court. Une phrase entière n'a pas sa place dans le dictionnaire.
const pronounceable=text=>text.length<=80&&!/\n/.test(text)&&/[\p{L}\p{N}]/u.test(text)&&text.split(/\s+/).length<=4

function read(event){
  const selection=window.getSelection()
  const feed=$('.feed')
  const text=selection.toString().trim()
  if(!text||!selection.rangeCount||!feed?.contains(event.target))return null
  const range=selection.getRangeAt(0)
  const start=range.startContainer
  if(!feed.contains(start)||!feed.contains(range.endContainer))return null
  // Un clic droit ailleurs que sur le passage garde le menu habituel.
  const line=[...range.getClientRects()].find(r=>event.clientX>=r.left-4&&event.clientX<=r.right+4&&event.clientY>=r.top-4&&event.clientY<=r.bottom+4)
  if(!line)return null
  const host=(start.nodeType===1?start:start.parentElement).closest('[data-message]')
  return {text,word:words(text),message:host?.dataset.message||'',bottom:line.bottom}
}

async function correct(word,voice){
  const known=await api.pronunciations().then(data=>[...data.entries,...data.builtin].find(row=>fold(row.word)===fold(word))).catch(()=>null)
  const form=formDialog('Prononciation',
    input('word','Mot écrit',word,'required maxlength="80" autocomplete="off" spellcheck="false"')+
    input('spoken','Ce que la voix dit',known?.spoken||'','required maxlength="120" autocomplete="off" spellcheck="false" placeholder="Comme ça se prononce : èf-èf-ème-pègue"')+
    '<div class="line"><button type="button" class="bt outlined" data-try>'+icon('Volume2',15)+'<span>Écouter</span></button></div>',
    'Enregistrer',async values=>{
      const saved=await api.pronounce({word:values.word,spoken:values.spoken})
      toast('« '+saved.word+' » sera lu « '+saved.spoken+' ».')
    })
  $('[data-try]',form).onclick=event=>{
    if(form.elements.spoken.reportValidity())busy(event.currentTarget,()=>listen(form.elements.spoken.value,voice))
  }
  form.elements.spoken.focus()
  form.elements.spoken.select()
}

export function startSelection(speak){
  document.addEventListener('contextmenu',event=>{
    // Au doigt, l'appui long sert à régler la sélection : garder le menu du téléphone.
    if(event.defaultPrevented||event.pointerType==='touch')return
    picked=read(event)
    if(!picked)return
    event.preventDefault()
    const short=picked.word.length>28?picked.word.slice(0,27)+'…':picked.word
    popup(null,(picked.message?menuAction('readSelection','Volume2','Lire la sélection','Lire à voix haute le passage surligné.'):'')+
      (pronounceable(picked.word)?menuAction('pronounceSelection','AudioLines','Prononciation de « '+short+' »','Écrire comment la voix doit dire ce mot.'):'')+
      menuAction('copySelection','Copy','Copier','Copier le passage surligné.'),'',{x:event.clientX,y:picked.bottom+6})
    $('#popup .bt')?.focus({preventScroll:true})
  })
  register({
    readSelection:()=>speak(picked.message,{selection:picked.text}),
    pronounceSelection:()=>correct(picked.word,agent(s.f?.agent)?.voice||s.p?.settings?.voice||s.prefs.voice||''),
    async copySelection(){await api.copy({text:picked.text});toast('Texte copié.')}
  })
}
