import { $,all,api,state as s,esc,icon,go,fail,toast,fold,note } from './ui.mjs'
import { current,stations,readOnStation } from './client.mjs'
import { glyphs,tones,resolveMark,ancestry } from './identity.mjs'

const glyphNames=['Calques','Dossier','Personne','Boussole','Carte','Cube','Voiture','Train','Immeuble','Relief','Route','Usine','Réseau','Serveur','Écran','Clé','Marteau','Plume','Document','Journal','Micro','Musique','Casque','Livre','Graphique','Sciences','Protection','Accès','Recherche','Photo','Étoile','Drapeau']
const colours=['Automatique','Bleu','Violet','Vert','Orange','Rose','Turquoise','Gris']
const legacy=(post,key)=>JSON.stringify(['bridget.icones',stations?.outboxOwner,post?.id,key])
function chosen(tree,post,type,id,label,skip=false){
  return resolveMark(tree,type,id,label,key=>{
    try{return localStorage.getItem(legacy(post,key))}catch{return null}
  },skip)
}
const pictures=new Map()
export function resetPictures(){
  pictures.clear()
  observer?.disconnect()
}
const observer=typeof IntersectionObserver==='undefined'?null:new IntersectionObserver(entries=>{
  for(const entry of entries){
    if(!entry.isIntersecting)continue
    const node=entry.target
    observer.unobserve(node)
    const {logo,post,revision}=node.dataset
    const token=JSON.stringify([post,logo,revision])
    if(!pictures.has(token)){
      if(pictures.size>=100)pictures.delete(pictures.keys().next().value)
      const args={key:logo,revision:Number(revision)}
      pictures.set(token,post&&post!==current?.id?readOnStation(post,'markPicture',args):api.markPicture(args))
    }
    const task=pictures.get(token)
    task.then(value=>{
      if(!node.isConnected||pictures.get(token)!==task||node.dataset.logo!==logo||
        node.dataset.revision!==revision||!/^data:image\/png;base64,[\w+/=]{1,57980}$/.test(value))return
      const image=document.createElement('img')
      image.alt=''
      image.src=value
      node.replaceChildren(image)
    }).catch(()=>pictures.delete(token))
  }
})
export function loadMarks(container){
  for(const el of container.querySelectorAll('[data-logo]'))if(!el.firstElementChild?.matches('img'))observer?.observe(el)
}
function face(choice,post,fallback){
  const tone=choice?.tone||'auto'
  const logo=choice?.kind==='logo'?' data-logo="'+esc(choice.key)+'" data-post="'+esc(post?.id||'')+'" data-revision="'+Number(choice.revision)+'"':''
  const body=['mono','emoji'].includes(choice?.kind)?esc(choice.value):icon(choice?.kind==='glyph'?choice.value:fallback,15)
  return '<span class="identityMark mark-'+esc(tone)+'" aria-hidden="true"'+logo+'>'+body+'</span>'
}
export function emblem(tree,post,type,id,fallback,label){
  return face(chosen(tree,post,type,id,label),post,fallback)
}

async function thumbnail(file){
  if(!['image/svg+xml','image/png','image/webp'].includes(file.type)||file.size>2*1024*1024)throw Error('Choisissez un fichier SVG, PNG ou WebP de moins de 2 Mo.')
  const url=URL.createObjectURL(file)
  try{
    // Décoder dans une image, jamais dans le document. Seuls les pixels sont conservés.
    const picture=new Image()
    picture.src=url
    await picture.decode()
    if(!picture.naturalWidth||!picture.naturalHeight)throw Error('Image vide.')
    const canvas=document.createElement('canvas')
    canvas.width=canvas.height=96
    const ratio=96/Math.max(picture.naturalWidth,picture.naturalHeight)
    const w=picture.naturalWidth*ratio,h=picture.naturalHeight*ratio
    canvas.getContext('2d').drawImage(picture,(96-w)/2,(96-h)/2,w,h)
    return canvas.toDataURL('image/png')
  }finally{URL.revokeObjectURL(url)}
}

const kinds={bp:'Projet',project:'Répertoire',group:'Groupe',label:'Libellé',agent:'Agent'}
const fallback={bp:'Layers',project:'Folder',group:'Folder',label:'Tag',agent:'UserRound'}
const rowId=(type,id)=>type+':'+id
function nodes(){
  const rows=new Map(),children=new Map()
  function add(type,row,parent){
    const key=rowId(type,row.id)
    rows.set(key,{type,id:row.id,name:row.name,key,parent})
    if(!children.has(parent))children.set(parent,[])
    children.get(parent).push(key)
  }
  for(const bp of s.businessProjects)add('bp',bp,'')
  for(const p of s.projects)add('project',p,p.business_project?rowId('bp',p.business_project):'')
  for(const g of s.groups)add('group',g,g.parent?rowId('group',g.parent):rowId('project',g.project))
  for(const l of s.labels)add('label',l,l.parent?rowId('label',l.parent):'')
  for(const a of s.agents)add('agent',a,a.groupId?rowId('group',a.groupId):rowId('project',a.project))
  const seen=new Set(),out=[]
  function visit(key,depth){
    if(seen.has(key))return
    seen.add(key)
    out.push({...rows.get(key),depth})
    for(const child of children.get(key)||[])visit(child,depth+1)
  }
  for(const k of children.get('')||[])visit(k,0)
  for(const k of rows.keys())visit(k,0)
  return out
}
export function projectsPane(host,ctx,target,renderFolder){
  const rows=nodes()
  if(!rows.length){host.innerHTML=note('Ajoutez un répertoire pour organiser vos projets.');return}
  let folder,targetLabel
  const get=key=>rows.find(r=>r.key===key)
  const pick=key=>{
    const row=get(key)
    if(!row)return
    const {type,id,name}=row
    const chain=ancestry(s,type,id,targetLabel)
    const path=chain.find(item=>item.key.startsWith('project:'))
    const p=s.projects.find(p=>path?.key===rowId('project',p.id))
    const projectId=p?.id||s.projects.find(p=>row.key==='bp:'+p.business_project)?.id
    const selected=chosen(s,current,type,id,targetLabel)
    const saved=s.marks?.[key]
    const own=selected?.key===key
    const inherited=chosen(s,current,type,id,targetLabel,true)
    const sub=own?'Personnalisé':selected?'Hérité de '+selected.name:'Par défaut'
    const panel=$('.markSheet',host)
    let tone=selected?.tone||'auto',busy=false
    const revision=saved?.revision||0
    const version=Symbol()
    panel.activeMark=version
    panel.innerHTML='<div class="markHead">'+face(selected,current,fallback[type])+'<div><strong>'+esc(name)+'</strong><small>'+esc(kinds[type]+' · '+sub)+'</small></div></div>'+
      '<div class="markTones">'+tones.map((t,i)=>'<button type="button" class="mark-'+t+'" data-tone="'+t+'" aria-label="'+colours[i]+'" title="'+colours[i]+'" aria-pressed="'+(tone===t)+'"></button>').join('')+'</div>'+
      '<div class="glyphGrid">'+glyphs.map((g,i)=>'<button class="bt" type="button" aria-pressed="'+(own&&selected.value===g)+'" aria-label="'+glyphNames[i]+'" title="'+glyphNames[i]+'" data-glyph="'+g+'">'+icon(g)+'</button>').join('')+'</div>'+
      '<div class="markCustom"><input aria-label="Initiales ou emoji" placeholder="AB ou emoji" maxlength="36" value="'+esc(own&&['mono','emoji'].includes(selected?.kind)?selected.value:'')+'"><button class="bt outlined applyText" type="button">Appliquer</button>'+
      '<label class="bt outlined fileMark">'+icon('Image')+'Logo<input type="file" aria-label="Importer un logo" accept="image/png,image/webp,image/svg+xml"></label></div>'+
      (own?'<button type="button" class="bt clearMark">'+icon('Undo2')+esc(inherited?'Hériter de '+inherited.name:'Rétablir l’icône par défaut')+'</button>':'')+
      '<div role="status" class="markInfo"></div>'
    for(const b of all('[data-node]',host))b.setAttribute('aria-pressed',String(b.dataset.node===key))
    $('input:not([type=file])',panel).onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$('.applyText',panel).click()}}
    async function apply(choice){
      if(busy||panel.activeMark!==version||!panel.isConnected)return
      busy=true
      panel.inert=true
      try{
        const mark=choice?{...choice,tone}:null
        const entry=await api.markUpdate({key,revision,mark})
        if(!entry)throw Error('Choix non enregistré.')
        s.marks??={}
        s.marks[key]=entry
        try{localStorage.removeItem(legacy(current,key))}catch{/* Révision du service prioritaire. */}
        await go('refresh')
        if(panel.activeMark===version&&panel.isConnected){
          selector(ancestry(s,type,id,targetLabel).find(r=>groups.some(g=>g.key===r.key))?.key||'')
          paint()
          pick(key)
          $('.markInfo',panel).textContent=mark?'Marque enregistrée.':'Héritage rétabli.'
        }
      }catch(e){
        if(panel.activeMark===version&&panel.isConnected){
          $('.markInfo',panel).textContent=e.message
          await go('refresh').catch(fail)
          if(s.marks?.[key]?.revision!==revision){
            const load=document.createElement('button')
            load.type='button';load.className='bt outlined';load.textContent='Relire le choix'
            load.onclick=()=>{paint();pick(key)}
            $('.markInfo',panel).append(load)
          }
        }else toast(e.message)
      }finally{busy=false;panel.inert=false}
    }
    if(own) $('.clearMark',panel).onclick=()=>apply(null)
    for(const b of all('[data-tone]',panel))b.onclick=()=>{
      tone=b.dataset.tone
      for(const x of all('[data-tone]',panel))x.setAttribute('aria-pressed',String(x===b))
      if(own&&selected.kind!=='logo')apply({kind:selected.kind,value:selected.value})
    }
    for(const b of all('[data-glyph]',panel))b.onclick=()=>apply({kind:'glyph',value:b.dataset.glyph})
    $('.applyText',panel).onclick=()=>{
      const v=$('.markCustom input',panel).value.trim()
      apply({kind:/[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(v)?'emoji':'mono',value:v})
    }
    $('.fileMark input',panel).onchange=async e=>{
      const file=e.target.files[0]
      if(!file)return
      try{await apply({kind:'logo',value:await thumbnail(file)})}
      catch{if(panel.activeMark===version)$('.markInfo',panel).textContent='Logo illisible. Choisissez un fichier SVG, PNG ou WebP de moins de 2 Mo.'}
    }
    loadMarks(panel)
    if(folder!==projectId||!folder){
      folder=projectId
      const detail=$('.folderSettings',host)
      detail.replaceChildren()
      const repo=s.projects.find(r=>r.id===folder)
      if(repo){
        const heading=document.createElement('h3')
        heading.textContent='Réglages de '+repo.name
        const block=document.createElement('div')
        detail.append(heading,block)
        renderFolder(block,ctx,repo).catch(fail)
      }
    }
  }
  const [kind,ident,fromLabel]=(target||'').split(':')
  targetLabel=fromLabel
  const initial=get(rowId(kind,ident))||get(rowId('project',s.p?.id))||rows[0]
  host.replaceChildren()
  const kit=document.createElement('div')
  host.append(kit)
  const groups=rows.filter(r=>r.type==='bp'||r.type==='project'||r.type==='label')
  const rootKey=ancestry(s,initial.type,initial.id,targetLabel).find(r=>groups.some(g=>g.key===r.key))?.key||''
  const settings=window.SettingsKit.creerReglagesProjets({
    espace:()=>current?.id||'bureau',
    projets:()=>groups.map(r=>({id:r.key,nom:r.name,detail:kinds[r.type]})),
    choisir:id=>{if(id){targetLabel=null;pick(id)};selector(id)},ouvrir:pick,actualiser:()=>go('refresh')
  })
  function selector(key){
    settings.monter(kit,key)
    // Seul le sélecteur commun est utile. La marque partagée remplace la fiche locale.
    $('.sk-fiche-projet',kit)?.remove()
    const lines=all('.sk-liste-projets button',kit).slice(-groups.length)
    for(const [i,b] of lines.entries()){
      const row=groups[i]
      if(row&&b.firstElementChild)b.firstElementChild.outerHTML=emblem(s,current,row.type,row.id,fallback[row.type])
    }
    loadMarks(kit)
  }
  selector(rootKey)
  host.insertAdjacentHTML('beforeend','<div class="markPanel"><div class="markList"><input type="search" aria-label="Filtrer les groupes et agents" placeholder="Groupe ou agent"><div class="markTree"></div></div><div class="markSheet"></div></div><div class="folderSettings"></div>')
  const query=$('.markList input',host)
  const tree=$('.markTree',host)
  function paint(){
    const filter=fold(query.value)
    const top=tree.scrollTop
    tree.innerHTML=rows.filter(row=>!filter||fold(row.name).includes(filter)).map(row=>{
      const selected=chosen(s,current,row.type,row.id)
      return '<button type="button" data-node="'+esc(row.key)+'" style="--level:'+Math.min(row.depth,5)+'" title="'+esc(kinds[row.type]+' · '+row.name)+'">'+
        emblem(s,current,row.type,row.id,fallback[row.type])+'<span>'+esc(row.name)+'</span>'+(selected?.key===row.key?icon('PencilLine',12):'')+'</button>'
    }).join('')||note('Aucun résultat.')
    tree.scrollTop=top
    loadMarks(tree)
  }
  query.oninput=paint
  tree.onclick=e=>{
    const row=get(e.target.closest('[data-node]')?.dataset.node)
    if(!row)return
    targetLabel=null
    selector(ancestry(s,row.type,row.id).find(r=>groups.some(g=>g.key===r.key))?.key||'')
    pick(row.key)
  }
  paint()
  pick(initial.key)
  tree.querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest'})
}
