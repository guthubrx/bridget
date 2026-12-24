import { $,all,api,state as s,esc,icon,note,actForm,toast,fail,waiting,errorHtml,fold } from './ui.mjs'

// Un seul essai à la fois : le suivant coupe le précédent.
let playing=null
export async function listen(spoken,voice){
  playing?.pause()
  const sound=await api.sayWord({spoken,...(voice?{voice}:{})})
  const url=URL.createObjectURL(new Blob([Uint8Array.from(atob(sound.audio),c=>c.charCodeAt(0))],{type:'audio/wav'}))
  playing=new Audio(url)
  playing.onended=playing.onpause=()=>URL.revokeObjectURL(url)
  playing.playbackRate=sound.speedApplied===false?Math.min(1.5,Math.max(0.7,(Number(s.prefs.speed)||175)/175)):1
  await playing.play()
}
export async function busy(control,action){
  control.disabled=true
  try{return await action()}catch(error){fail(error)}finally{control.disabled=false}
}

export function pronunciationList(host,voice){
  host.innerHTML='<div class="prefBlock"><h3>Prononciation</h3>'+
      note('Écrivez le mot, puis ce que la voix doit dire, comme ça se prononce. Le texte affiché ne change pas.')+'</div>'+
    '<form class="sayForm"><label class="field"><span>Mot écrit</span><input name="word" maxlength="80" required placeholder="FFmpeg" autocomplete="off" spellcheck="false"></label>'+
      '<label class="field"><span>Ce que la voix dit</span><input name="spoken" maxlength="120" required placeholder="èf-èf-ème-pègue" autocomplete="off" spellcheck="false"></label>'+
      '<div class="line sayActions"><button type="button" class="bt outlined" data-try>'+icon('Volume2',15)+'<span>Écouter</span></button>'+
      '<button type="submit" class="bt outlined">'+icon('Check',15)+'<span>Ajouter au dictionnaire</span></button></div></form>'+
    '<div data-reason></div>'+
    '<label class="field sayFilter" hidden><span>Chercher un mot</span><input type="search" autocomplete="off" placeholder="Mot ou prononciation"></label>'+
    '<div class="sayRows" aria-live="polite">'+waiting('Lecture du dictionnaire')+'</div>'
  const form=$('form',host),rows=$('.sayRows',host),filter=$('.sayFilter',host)
  let entries=[]
  const label=()=>{
    const known=entries.some(row=>fold(row.word)===fold(form.elements.word.value.trim()))
    $('[type=submit] span',form).textContent=known?'Remplacer la prononciation':'Ajouter au dictionnaire'
  }
  form.elements.word.oninput=label
  function draw(){
    const wanted=fold($('input',filter).value.trim())
    const shown=entries.filter(row=>!wanted||fold(row.word+' '+row.spoken).includes(wanted))
    filter.hidden=entries.length<9
    rows.innerHTML=shown.map(row=>{
      const index=entries.indexOf(row)
      return '<div class="sayRow"><div class="sayText"><strong>'+esc(row.word)+'</strong><span>'+esc(row.spoken)+'</span></div>'+
        '<small>'+(row.source==='manual'?'Votre choix':row.source==='auto'?'Proposé automatiquement':'Fourni')+'</small>'+
        '<div class="line"><button type="button" class="bt ico" data-listen="'+index+'" aria-label="Écouter '+esc(row.word)+'" data-tip="Écouter">'+icon('Volume2',15)+'</button>'+
        '<button type="button" class="bt ico" data-edit="'+index+'" aria-label="Modifier '+esc(row.word)+'" data-tip="Modifier">'+icon('Pencil',15)+'</button>'+
        (row.source==='builtin'?'<span class="bt ico" aria-hidden="true"></span>':
          '<button type="button" class="bt ico" data-remove="'+index+'" aria-label="Retirer '+esc(row.word)+'" data-tip="Retirer du dictionnaire">'+icon('Trash2',15)+'</button>')+'</div></div>'
    }).join('')||note(entries.length?'Aucun mot ne correspond.':'Aucun mot pour l’instant.')
    for(const b of all('[data-listen]',rows))b.onclick=()=>busy(b,()=>listen(entries[b.dataset.listen].spoken,voice()))
    for(const b of all('[data-edit]',rows))b.onclick=()=>{
      const row=entries[b.dataset.edit]
      form.elements.word.value=row.word
      form.elements.spoken.value=row.spoken
      label()
      form.scrollIntoView({block:'nearest'})
      form.elements.spoken.focus()
    }
    for(const b of all('[data-remove]',rows))b.onclick=()=>busy(b,async()=>{
      const {word}=entries[b.dataset.remove]
      await api.unpronounce({word})
      await load()
      toast('« '+word+' » retiré du dictionnaire.')
    })
  }
  async function load(){
    const data=await api.pronunciations()
    if(!host.isConnected)return
    const own=new Set(data.entries.map(row=>fold(row.word)))
    entries=[...data.entries,...data.builtin.filter(row=>!own.has(fold(row.word))).map(row=>({...row,source:'builtin'}))]
      .sort((a,b)=>(a.source==='builtin')-(b.source==='builtin')||a.word.localeCompare(b.word,'fr'))
    $('[data-reason]',host).innerHTML=data.reason?note(data.reason):''
    label()
    draw()
  }
  $('input',filter).oninput=draw
  $('[data-try]',form).onclick=event=>{
    if(form.elements.spoken.reportValidity())busy(event.currentTarget,()=>listen(form.elements.spoken.value,voice()))
  }
  actForm(form,async({word,spoken})=>{
    const saved=await api.pronounce({word,spoken})
    form.reset()
    await load()
    toast('« '+saved.word+' » sera lu « '+saved.spoken+' ».')
  })
  return load().catch(error=>{if(host.isConnected)rows.innerHTML=errorHtml(error)})
}
