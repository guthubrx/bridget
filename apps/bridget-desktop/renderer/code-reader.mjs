import { $,api,esc,icon,button,toast,askDialog,dialog,select,fail,go,state as s } from './ui.mjs'
import { readOnStation, documentAction } from './client.mjs'
import { excerpt,quoteText,language } from './code-text.mjs'
import { highlightCode } from './prose.mjs'

const pageSize=300
const action=(id,symbol,label,tip,more='')=>button('codeAction',symbol,label,tip,'small',id,more)
const inRange=(n,lo,hi)=>Math.max(lo,Math.min(n,hi))
const title=(a,b)=>a===b?'Ligne '+a:'Lignes '+Math.min(a,b)+' à '+Math.max(a,b)
let diffLoader=null
function ensureDiff(){
  if(window.Diff)return Promise.resolve(window.Diff)
  if(!diffLoader){
    diffLoader=new Promise((resolve,reject)=>{
      const s=document.createElement('script')
      s.src='vendor/diff.js'
      s.onload=()=>window.Diff?resolve(window.Diff):reject(Error('Outil de comparaison indisponible.'))
      s.onerror=()=>{diffLoader=null;reject(Error('Impossible de charger l’outil de comparaison.'))}
      document.head.append(s)
    })
  }
  return diffLoader
}
export function createReader(entry,changed){
  const {ref:r,node,station}=entry
  const diff=r.kind==='diff'
  const path=diff?'Changements Git':r.path
  let view,lines,editor,candidate,other,reading=false,first=1,last=1,page=0,comparison=false,error='',attempt
  const updated=()=>{entry.dirty=!!editor&&(!!attempt||editor.value!==view.text);changed()}
  const read=async variant=>{
    if(diff){
      const data=await readOnStation(r.post,'diff',{id:r.id})
      return {text:data.text||data.status||'Aucune différence',project:data.project||s.projects?.find(p=>p.id===r.id)?.name}
    }
    const result=await readOnStation(r.post,'readCode',{id:r.id,path,thread:r.thread,variant})
    if(result?.id!==r.id||result.path!==path||typeof result.text!=='string'||!result.revision)
      throw Error('Le poste ne confirme pas ce fichier.')
    return result
  }
  const copies=()=>Array.isArray((other||view)?.variants)?(other||view).variants.slice(0,32).filter(v=>v&&
    typeof v.name==='string'&&/^\.bridget-[0-9a-f]{20}-[0-9a-f]{32}$/.test(v.name)&&Number.isFinite(v.modified)):[]
  const recover=()=>copies().length?action('recovery','History','Copies','Lire les copies conservées après un conflit ou une interruption.'):''
  function recovery(){
    const rows=copies()
    if(!rows.length)return
    const labels=rows.map(({modified},index)=>[index,'Copie '+(index+1)+' · '+new Date(modified).toLocaleString('fr-FR')])
    const panel=dialog('Copies conservées','<div class="stack"><strong>'+esc(path)+' · '+esc(station)+'</strong>'+
      select('version','Dernière modification',labels,0)+'<pre class="codeSnapshot" tabindex="0" aria-live="polite"></pre>'+
      '<div class="line end"><button type="button" class="bt outlined" disabled>'+icon('Copy')+'Copier le texte</button></div></div>')
    const list=$('select',panel),out=$('pre',panel),copy=$('.outlined',panel)
    let seq=0
    const load=async()=>{
      const i=++seq
      copy.disabled=true
      out.textContent='Lecture…'
      try{
        const data=await read(rows[Number(list.value)].name)
        if(seq!==i||!panel.isConnected)return
        out.textContent=data.text
        copy.disabled=false
      }catch(e){if(i===seq)out.textContent=e.message}
    }
    copy.onclick=()=>api.copy({text:out.textContent}).then(()=>toast('Texte copié.')).catch(fail)
    list.onchange=load
    load()
  }
  const doc=()=>({post:station,project:view.project,path,revision:view.revision})
  entry.quote=()=>quoteText(doc(),lines,first,last)
  const scroll=line=>requestAnimationFrame(()=>{
    const list=$('.codeList',node),target=$('[data-num="'+line+'"]',node)
    if(list&&target)list.scrollTop=target.offsetTop-list.offsetTop-list.clientHeight*.3
  })
  function mark(){
    for(const row of node.querySelectorAll('[data-num]')){
      const n=Number(row.dataset.num)
      row.classList.toggle('picked',n>=Math.min(first,last)&&n<=Math.max(first,last))
    }
    const out=$('.codeRange',node)
    if(out)out.textContent=title(first,last)
  }
  function show(line){
    if(!view||editor)return
    if(line){
      first=last=inRange(line,1,lines.length)
      page=Math.floor((last-1)/pageSize)
    }
    const start=page*pageSize,end=Math.min(start+pageSize,lines.length)
    const lang=diff?'diff':language(path)
    const body=lines.slice(start,end).map((text,index)=>{
      const num=index+1+start
      return '<div class="codeRow" data-num="'+num+'"><button type="button" aria-label="Sélectionner la ligne '+num+
        '" data-tip="Sélectionner cette ligne. Maj + clic pour étendre la sélection.">'+num+'</button><code>'+highlightCode(text,lang)+'</code></div>'
    }).join('')
    const location=[view.project,!diff&&path.includes('/')&&path.slice(0,path.lastIndexOf('/'))].filter(Boolean).join(' / ')
    node.innerHTML='<header class="codeHeader"><div><strong>'+esc(location||station)+'</strong>'+(location?'<small>'+esc(station)+'</small>':'')+'</div>'+
      (diff?'':view.writable?action('edit','Pencil','Modifier','Modifier le fichier sur '+station+'.'):button('codeAction','Lock','Lecture seule','Vérifier les droits du Bureau et du projet.','small','rights'))+
      recover()+action('reload','RefreshCw','','Relire la version du poste.')+action('copy','Copy','','Copier le texte complet.')+'</header>'+
      (error?'<p class="codeWarn">'+esc(error)+'</p>':'')+
      '<div class="codeList gk-prose" tabindex="0" role="region" aria-label="Contenu du document">'+body+'</div>'+
      '<footer class="codeFoot">'+(lines.length>pageSize?'<div class="codePages">'+
        action('prev','ChevronLeft','','Lignes précédentes.',page?'':'disabled')+'<span>'+(start+1)+' à '+end+' sur '+lines.length+'</span>'+
        action('next','ChevronRight','','Lignes suivantes.',end<lines.length?'':'disabled')+'</div>':'')+
      '<span class="codeRange"></span>'+action('part','Copy','','Copier les lignes sélectionnées.')+
      action('cite','GripVertical','Citer','Glisser ces lignes vers un autre fil ou cliquer pour les ajouter au brouillon ouvert.','draggable="true" data-excerpt')+'</footer>'
    mark()
    if(line)scroll(first)
  }
  function paintEditor(){
    const initial=!editor
    const input=editor||document.createElement('textarea')
    if(initial){
      input.spellcheck=false
      input.autocapitalize='off'
      input.autocomplete='off'
      input.value=view.text
      input.setAttribute('aria-label','Modifier '+path)
      input.addEventListener('input',()=>{
        updated()
        const save=$('[data-id=save]',node)
        if(save)save.disabled=!entry.dirty||!!other||entry.saving
      })
    }
    editor=input
    input.readOnly=!!entry.saving
    const label=other?'Comparer au fichier actuel':'Comparer les modifications'
    const tab=action('compare',comparison?'Pencil':'GitCompare',comparison?'Éditer':'Comparer',comparison?'Revenir au texte.':label)
    node.innerHTML='<header class="codeHeader"><div><strong>'+esc(view.project||station)+'</strong><small>'+esc(station)+' · Édition</small></div>'+tab+
      recover()+action('copy','Copy','','Copier ma version du fichier.')+'</header>'+
      (error?'<p class="codeWarn" role="alert">'+esc(error)+'</p>':'')+
      '<div class="codeWork"></div><footer class="codeFoot"><small>Modifications dans cette fenêtre. Enregistrez avant de quitter.</small>'+
      action('discard','X',other?'Relire':'Annuler',other?'Revenir au fichier du poste.':'Quitter l’édition sans publier.')+
      (other?action('rebase','GitCompare','Reprendre','Reprendre votre texte sur la nouvelle version, après comparaison.',comparison?'':'disabled'):
        attempt&&!entry.saving?action('receipt','RefreshCw','Vérifier','Relire le reçu sans renvoyer le fichier.'):
        action('save','Check',entry.saving?'Enregistrement…':'Enregistrer','Enregistrer sur '+station+'. Si le fichier est ouvert dans un autre éditeur, rouvrez-le ensuite.',entry.dirty&&!entry.saving?'':'disabled'))+'</footer>'
    const area=$('.codeWork',node)
    if(comparison){
      if(!window.Diff){
        area.innerHTML='<p class="note">Chargement de la comparaison…</p>'
        ensureDiff().then(()=>{if(comparison&&editor===input)paintEditor()}).catch(e=>{
          if(comparison&&editor===input)area.innerHTML='<p class="codeWarn" role="alert">'+esc(e.message)+'</p>'
        })
      }else{
        const patch=window.Diff.createTwoFilesPatch('Fichier du poste','Ma version',(other||view).text,input.value,'','',{timeout:140,context:3})
        area.innerHTML=patch&&patch.includes('@@')?'<pre class="codeChanges gk-prose">'+highlightCode(patch.replace(/^=+\n/,''),'diff')+'</pre>':
          '<p class="note">'+(patch?'Aucune différence.':'Fichier trop complexe pour une comparaison rapide. Copiez votre version.')+'</p>'
        if(!patch&&other)$('[data-id=rebase]',node).disabled=true
      }
    }else{
      area.append(input)
      if(initial){
        const index=lines.slice(0,first-1).reduce((total,str)=>total+str.length+1,0)
        input.setSelectionRange(index,index+lines[first-1].length)
        input.scrollTop=Math.max(0,(first-4)*parseFloat(getComputedStyle(input).lineHeight))
      }
      input.focus()
    }
    updated()
  }
  function loaded(data,line){
    view=data;editor=null;comparison=false;attempt=null;other=null;error=''
    lines=view.text.split('\n')
    updated()
    show(line)
  }
  function confirm(data){
    if(editor.value===candidate)loaded(data,first)
    else{
      view=data
      lines=data.text.split('\n')
      attempt=null;other=null;comparison=false
      error='La version précédente est enregistrée. Vos dernières modifications restent à enregistrer.'
    }
    toast('Fichier enregistré sur '+station+'.')
  }
  async function verify(){
    const receipt=await readOnStation(r.post,'codeReceipt',{id:r.id,path,request:attempt})
    if(receipt?.request===attempt&&receipt.id===r.id&&receipt.path===path&&receipt.state==='pending'){
      error='Enregistrement en cours sur le poste. Vérifiez le reçu dans un instant.'
      return
    }
    const data=await read()
    view.variants=data.variants
    if(receipt?.request===attempt&&receipt.id===r.id&&receipt.path===path&&receipt.state==='saved'&&
        data.revision===receipt.revision&&data.text===candidate){
      confirm(data)
      return
    }
    const detail=receipt?.id===r.id&&receipt.path===path&&receipt.request===attempt&&receipt.detail
    if(data.revision!==view.revision){
      other=data;comparison=true
      error=detail||'Le fichier du poste a changé. Votre texte est conservé. Comparez les deux versions.'
    }else if(detail){
      attempt=null
      error=detail
    }else error='Enregistrement non confirmé. Votre texte reste dans cette fenêtre.'
  }
  async function publish(recheck){
    if(entry.saving||!editor)return
    entry.saving=true
    if(!recheck){attempt=crypto.randomUUID();candidate=editor.value}
    paintEditor()
    try{
      if(!recheck){
        const receipt=await documentAction(r.post,'writeCode',{id:r.id,path,thread:r.thread,generation:view.generation,text:candidate,revision:view.revision,request:attempt})
        if(receipt?.id===r.id&&receipt.path===path&&receipt.request===attempt&&receipt.state==='saved'&&receipt.revision){
          confirm({...view,revision:receipt.revision,text:candidate})
          return
        }
      }
      await verify()
    }catch(e){
      try{
        await verify()
        if(editor&&!other&&attempt&&error.startsWith('Enregistrement non confirmé'))error=e.message
      }catch{error='Enregistrement non confirmé. Vérifiez la liaison puis le reçu. Votre texte reste ici.'}
    }finally{
      entry.saving=false
      if(editor)paintEditor()
      updated()
    }
  }
  async function perform(id){
    if(entry.saving||reading||!view)return
    if(id==='recovery')return recovery()
    if(id==='rights')return toast('Écriture indisponible. Vérifiez les droits du poste, du projet et du fichier.')
    if(id==='copy'||id==='part'){
      const text=id==='part'?excerpt(lines,first,last):editor?.value??view.text
      if(text.length>1000000)throw Error('Copiez une plage plus courte.')
      await api.copy({text});return toast(id==='copy'?'Texte copié.':'Sélection copiée.')
    }
    if(id==='cite')return go('citeHere',entry.quote())
    if(id==='save'||id==='receipt')return publish(id==='receipt')
    if(id==='edit')return paintEditor()
    if(id==='compare'){comparison=!comparison;return paintEditor()}
    if(id==='rebase'){
      if(!other||!comparison||!await askDialog('Reprendre votre version ?', 'Votre texte remplacera celui du poste au prochain enregistrement. Vous pouvez encore le modifier.','Reprendre'))return
      view=other;lines=view.text.split('\n');other=null;attempt=null;error='';comparison=false
      updated();return paintEditor()
    }
    if(id==='discard'){
      if(entry.dirty&&!await askDialog('Abandonner vos modifications ?',path+' restera dans sa version enregistrée sur '+station+'.','Abandonner'))return
    }
    if(id==='reload'||id==='discard'){
      // Ne pas effacer des frappes arrivées pendant la relecture.
      reading=true
      if(editor)editor.readOnly=true
      try{loaded(await read(),first)}
      finally{reading=false;if(editor)editor.readOnly=false}
      return
    }
    if(id==='prev'||id==='next'){page+=id==='prev'?-1:1;show()}
  }
  entry.action=perform
  entry.reveal=line=>show(line)
  let dragging=false
  node.addEventListener('pointerdown',e=>{
    const row=e.target.closest('[data-num]')
    if(!row||e.button!==0||!e.target.closest('button'))return
    first=e.shiftKey?first:Number(row.dataset.num)
    last=Number(row.dataset.num)
    dragging=e.pointerType==='mouse'
    mark()
  })
  node.addEventListener('pointerover',e=>{
    if(!e.buttons)dragging=false
    const row=e.target.closest('[data-num]')
    if(row&&dragging){last=Number(row.dataset.num);mark()}
  })
  node.addEventListener('pointerup',()=>{dragging=false})
  node.addEventListener('click',e=>{
    const row=e.target.closest('[data-num]')
    if(row&&!e.detail){last=Number(row.dataset.num);if(!e.shiftKey)first=last;mark()}
  })
  read().then(data=>loaded(data,r.line||1)).catch(e=>{
    node.innerHTML='<div class="tileEmpty">'+icon('FileWarning',24)+'<strong>Document indisponible</strong><small>'+esc(e.message)+'</small>'+
      action('again','RefreshCw','Réessayer','Relire ce fichier sur le poste d’origine.')+'</div>'
    entry.action=()=>read().then(data=>{entry.action=perform;loaded(data,r.line||1)}).catch(fail)
  })
}
