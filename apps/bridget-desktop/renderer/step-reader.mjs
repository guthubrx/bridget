// Ce module n'est chargé qu'à la première ouverture. Pas de cache de sortie.
const generations=new WeakMap()
const titles={input:'Commande',output:'Sortie',diff:'Modifications',diffStr:'Modifications',exitCode:'Code de retour',notice:'État'}
export async function readStep(details,host,read,labels=titles){
  const token={}
  generations.set(host,token)
  const valid=()=>details.open&&host.isConnected&&generations.get(host)===token
  if(!valid()){delete details.dataset.stepLoaded;return}
  const action=(name,run)=>{
    const b=document.createElement('button')
    b.type='button'
    b.className='bt outlined small'
    b.textContent=name
    b.onclick=run
    return b
  }
  const fields=new Map()
  host.replaceChildren()
  async function load(offset){
    if(!valid())return
    const status=document.createElement('p')
    status.className='note'
    status.textContent='Lecture…'
    status.setAttribute('role','status')
    host.append(status)
    try{
      const {next,expired,...result}=await read(offset)
      if(!valid())return
      if(expired){host.textContent='Résultat expiré.';return}
      if(next!=null&&(!Number.isSafeInteger(next)||next<=offset))throw Error()
      status.remove()
      for(const [key,text] of Object.entries(result)){
        if(typeof text!=='string'||!text)continue
        let box=fields.get(key)
        if(!box){
          const heading=document.createElement('strong')
          heading.textContent=labels[key]||titles[key]||'Détail'
          box=document.createElement('pre')
          fields.set(key,box)
          host.append(heading)
          if(key==='input')host.append(action('Copier',async e=>{
            const button=e.currentTarget
            try{await navigator.clipboard.writeText(box.textContent);button.textContent='Copié'}
            catch{button.textContent='Copie indisponible'}
          }))
          host.append(box)
        }
        if(key==='diff'||key==='diffStr'){
          const frag=document.createDocumentFragment()
          for(const line of text.split(/(?<=\n)/)){
            const node=document.createElement('span')
            node.textContent=line
            if(line[0]==='+'||line[0]==='-')node.className=line[0]==='+'?'diffAdd':'diffRemove'
            frag.append(node)
          }
          box.append(frag)
        }else box.append(text)
      }
      if(next!=null)host.append(action('Lire la suite',e=>{e.currentTarget.remove();load(next)}))
      else if(!fields.size)host.textContent='Aucun détail publié.'
    }catch{
      if(valid()){
        host.textContent='Détail indisponible. '
        host.append(action('Réessayer',()=>readStep(details,host,read,labels)))
      }
    }
  }
  await load(0)
}

export async function compareImages(stage,item,src,load,valid,back){
  const before=await load(item.before).catch(()=>null)
  if(!valid())return
  const pair=document.createElement('div')
  pair.className='imagePair'
  for(const name of ['click','touchstart','touchend'])pair.addEventListener(name,e=>e.stopPropagation())
  const slider=document.createElement('input')
  slider.type='range'
  slider.value='50'
  slider.setAttribute('aria-label','Séparation avant et après')
  const exit=document.createElement('button')
  exit.type='button'
  exit.className='bt outlined small'
  exit.textContent='Retour à l’image'
  exit.onclick=back
  if(before&&src){
    const original=new Image(),after=new Image()
    original.alt='Avant'
    after.alt='Après'
    original.src=before
    after.src=src
    const update=()=>{original.style.clipPath='inset(0 '+(100-Number(slider.value))+'% 0 0)'}
    slider.oninput=update
    update()
    const label=document.createElement('div')
    label.textContent='Avant / Après'
    pair.append(after,original,label,slider)
  }else pair.textContent='Version indisponible.'
  pair.append(exit)
  stage.classList.remove('zoomed')
  stage.replaceChildren(pair)
  ;(before&&src?slider:exit).focus()
}
