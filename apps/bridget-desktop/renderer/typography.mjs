import { storage,esc,icon,options,toast } from './ui.mjs'

// Les polices sont propres à l'écran qui lit le fil, même lorsque celui-ci
// est conservé sur un autre poste. Aucun nom de police ne sort de l'appareil.
const preferences=storage('polices')
const sections={
  ui:{title:'Interface et réponses',size:115,unit:'%',steps:[90,95,100,105,110,115,120,125,130,140,150],
    sample:'Le contrôle est terminé. Il reste deux points à vérifier.'},
  prompt:{title:'Saisie des messages',size:17,sample:'Écrire un message…'},
  code:{title:'Code et fichiers',size:14,mono:true,sample:'const hauteur = 2'},
  terminal:{title:'Terminal',size:14,mono:true,sample:'projet % git status'}
}
const sizes=Array.from({length:15},(_,i)=>10+i)
const regular='InterLocal, system-ui, sans-serif',fixed='ui-monospace, Menlo, Consolas, monospace'
const common=['Arial','Avenir Next','Georgia','Helvetica Neue','Lucida Grande','Segoe UI','Verdana']
const monospaced=['Menlo','Monaco','Consolas','Courier New','DejaVu Sans Mono']
const valid=name=>typeof name==='string'&&/^[\p{L}\p{M}\p{N} ._+-]{1,80}$/u.test(name)&&name===name.trim()
const family=(key,name)=>{
  const fallback=sections[key].mono?fixed:regular
  return name==='system-ui'&&!sections[key].mono?'system-ui, sans-serif':
    name==='Inter'?regular:name?'"'+name+'", '+fallback:fallback
}
function load(){
  const saved=preferences.lire()
  return Object.fromEntries(Object.entries(sections).map(([key,row])=>{
    const value=saved?.[key]
    return [key,{name:valid(value?.name)?value.name:'',size:(row.steps||sizes).includes(value?.size)?value.size:row.size}]
  }))
}
let fonts=load()
export const terminalFonts=()=>({fontFamily:family('terminal',fonts.terminal.name),fontSize:fonts.terminal.size})
function apply(){
  const style=document.documentElement.style
  style.fontSize=fonts.ui.size+'%'
  for(const [key,{name,size}] of Object.entries(fonts)){
    const face=key==='prompt'&&!name?family('ui',fonts.ui.name):family(key,name)
    style.setProperty('--'+key+'-face',face)
    if(key!=='ui')style.setProperty('--'+key+'-size',size+'px')
  }
  document.dispatchEvent(new Event('typography'))
}
export function startTypography(){
  apply()
  window.addEventListener('storage',e=>{
    if(e.key==='bureau.polices'){fonts=load();apply()}
  })
}
async function available(name){
  try{await new FontFace('ChoixLocal','local("'+name+'")').load();return true}catch{return false}
}
export function fontSettings(host){
  host.innerHTML='<p class="note">Ces réglages s’appliquent aux fils ouverts sur cet appareil.</p>'
  for(const [key,row] of Object.entries(sections)){
    const {title,mono,unit='px',steps=sizes}=row
    const box=document.createElement('section')
    box.className='fontChoice'
    box.dataset.font=key
    box.innerHTML='<div class="bar"><h3>'+title+'</h3><button type="button" class="bt ico" data-reset aria-label="Rétablir '+title.toLowerCase()+'" data-tip="Rétablir la police et la taille d’origine.">'+icon('RotateCcw',15)+'</button></div>'+
      '<div class="fontSelect"><select aria-label="Police · '+title+'"></select>'+
      '<select aria-label="Taille · '+title+'" data-size>'+options(steps.map(n=>[n,n+' '+unit]),fonts[key].size)+'</select></div>'+
      '<form hidden><input aria-label="Nom de la police · '+title+'" maxlength="80" placeholder="Nom de la police installée" required>'+
      '<button class="bt outlined" type="submit">Appliquer</button></form>'+
      '<div class="fontSample">'+esc(row.sample)+'</div>'
    host.append(box)
    const [names,size]=box.querySelectorAll('select')
    const form=box.querySelector('form'),input=box.querySelector('input')
    const choices=mono?[['','Monospace du système']]:[
      ['',key==='prompt'?'Comme l’interface':'Inter'],[key==='prompt'?'Inter':'system-ui',key==='prompt'?'Inter':'Police du système']]
    const update=()=>{
      const current=fonts[key].name,rows=choices.slice()
      if(!rows.some(([v])=>v===current))rows.push([current,current])
      names.innerHTML=options([...rows,['custom','Autre police…']],current)
      size.value=String(fonts[key].size)
      form.hidden=true
      input.setCustomValidity('')
    }
    function change(next){
      fonts[key]={...fonts[key],...next}
      apply()
      try{preferences.ecrire(fonts)}
      catch{toast('Le réglage de lecture sera perdu à la fermeture de cette fenêtre.',true)}
      update()
    }
    names.onchange=()=>{
      if(names.value!=='custom')return change({name:names.value})
      form.hidden=false;input.value='';input.focus()
    }
    size.onchange=()=>change({size:Number(size.value)})
    box.querySelector('[data-reset]').onclick=()=>change({name:'',size:row.size})
    input.oninput=()=>input.setCustomValidity('')
    form.onsubmit=async e=>{
      e.preventDefault()
      const name=input.value.trim()
      const ok=valid(name)&&await available(name)
      if(!box.isConnected||form.hidden||input.value.trim()!==name)return
      if(ok)change({name})
      else{input.setCustomValidity('Police introuvable sur cet appareil. Vérifiez le nom.');input.reportValidity()}
    }
    update()
    const list=mono?monospaced:common
    Promise.all(list.map(available)).then(found=>{
      if(!box.isConnected)return
      list.forEach((v,i)=>{if(found[i])choices.push([v,v])})
      if(form.hidden&&document.activeElement!==names)update()
    })
  }
}
