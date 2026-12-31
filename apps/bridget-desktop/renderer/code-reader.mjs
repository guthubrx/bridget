import { $,api,esc,icon,button,toast,askDialog,dialog,select,fail,go,state as s } from './ui.mjs'
import { readOnStation, documentAction } from './client.mjs'
import { excerpt,quoteText,language } from './code-text.mjs'
import { highlightCode } from './prose.mjs'

const pageSize=300
const WORKER_HIGHLIGHT_LINE_THRESHOLD=120
const WORKER_HIGHLIGHT_CHAR_THRESHOLD=12000
const action=(id,symbol,label,tip,more='')=>button('codeAction',symbol,label,tip,'small',id,more)
const inRange=(n,lo,hi)=>Math.max(lo,Math.min(n,hi))
const title=(a,b)=>a===b?'Ligne '+a:'Lignes '+Math.min(a,b)+' à '+Math.max(a,b)
const lineRef=(p,a,b)=>{
  const lo=Math.min(a,b),hi=Math.max(a,b)
  return lo===hi?p+':L'+lo:p+':L'+lo+'-L'+hi
}
let diffWorker=null,diffWorkerBroken=false,diffWorkerSeq=0
const diffWorkerPending=new Map()
function getDiffWorker(){
  if(diffWorkerBroken||typeof Worker==='undefined')return null
  if(diffWorker)return diffWorker
  try{
    const base=typeof document!=='undefined'&&document.baseURI?document.baseURI:import.meta.url
    const worker=new Worker(new URL('diff-worker.mjs',base),{type:'module',credentials:'same-origin'})
    worker.onmessage=ev=>{
      const msg=ev?.data
      const waiter=msg&&diffWorkerPending.get(msg.id)
      if(!waiter)return
      diffWorkerPending.delete(msg.id)
      clearTimeout(waiter.timer)
      if(msg.ok)waiter.resolve(msg)
      else waiter.reject(Error(msg.error||'Erreur de calcul diff.'))
    }
    worker.onerror=()=>{
      diffWorkerBroken=true
      for(const [,w] of diffWorkerPending){clearTimeout(w.timer);w.reject(Error('Worker indisponible.'))}
      diffWorkerPending.clear()
      try{worker.terminate()}catch{}
      diffWorker=null
    }
    diffWorker=worker
    return worker
  }catch{
    diffWorkerBroken=true
    return null
  }
}
function runDiffWorker(payload,timeoutMs=4000){
  const worker=getDiffWorker()
  if(!worker)return Promise.reject(Error('Worker indisponible.'))
  const id=++diffWorkerSeq
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{
      diffWorkerPending.delete(id)
      reject(Error('Calcul diff expiré.'))
    },timeoutMs)
    diffWorkerPending.set(id,{resolve,reject,timer})
    try{worker.postMessage({...payload,id})}
    catch(e){
      diffWorkerPending.delete(id)
      clearTimeout(timer)
      reject(e)
    }
  })
}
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
  let view,lines,editor,candidate,other,reading=false,first=1,last=1,page=0,comparison=false,error='',attempt,renderSeq=0,diffSeq=0,annotating=false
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
    const annotRef=$('.codeAnnotRef',node)
    if(annotRef)annotRef.textContent=lineRef(diff?'diff-git':path,first,last)
  }
  async function checkpointsDialog(){
    const panel=dialog('Points de reprise Git','<div class="stack"><strong>'+esc(view?.project||station)+' · '+esc(station)+'</strong>'+
      '<p class="note" data-cp-status>Lecture des points de reprise…</p>'+
      '<div class="cpList" data-cp-list></div>'+
      '<pre class="codeSnapshot gk-prose" data-cp-diff tabindex="0" hidden></pre>'+
      '<div class="line end" data-cp-actions hidden>'+
      '<button type="button" class="bt outlined" data-cp-restore>'+icon('RotateCcw')+'Restaurer avant ce tour</button></div></div>')
    const statusEl=$('[data-cp-status]',panel),listEl=$('[data-cp-list]',panel),diffEl=$('[data-cp-diff]',panel),actionsEl=$('[data-cp-actions]',panel),restoreBtn=$('[data-cp-restore]',panel)
    let selected=null
    try{
      const data=await readOnStation(r.post,'gitCheckpoints',{id:r.id,thread:r.thread||'',action:'list'})
      if(!panel.isConnected)return
      const items=Array.isArray(data?.items)?data.items:[]
      if(!items.length){
        statusEl.textContent=data?.eligible===false?'Ce projet n’est pas un dépôt Git suivi pour les reprises.':'Aucun point de reprise enregistré pour ce fil.'
        return
      }
      statusEl.textContent=items.length+' point'+(items.length>1?'s':'')+' de reprise disponible'+(items.length>1?'s':'')+'. Cliquez sur un tour pour voir ses changements.'
      const itemLabel=(item,idx)=>item.turn.startsWith('restore-backup-')?'Sauvegarde avant restauration':'Tour #'+(items.length-idx)
      listEl.innerHTML=items.map((item,idx)=>{
        const when=item.updatedAt?new Date(item.updatedAt).toLocaleString('fr-FR'):''
        const badge=item.hasChanges?'Modifié':'Inchangé'
        return '<button type="button" class="cpItem" data-cp-idx="'+idx+'"><span><strong>'+esc(itemLabel(item,idx))+'</strong><small>'+esc(when)+'</small></span><span class="cpBadge'+(item.hasChanges?' changed':'')+'">'+badge+'</span></button>'
      }).join('')
      const inspectTurn=async item=>{
        selected=item
        for(const b of listEl.querySelectorAll('.cpItem'))b.classList.toggle('isActive',items[Number(b.dataset.cpIdx)]===item)
        diffEl.hidden=false
        actionsEl.hidden=!item.before
        diffEl.textContent='Calcul du diff du tour…'
        try{
          const d=await readOnStation(r.post,'gitCheckpoints',{id:r.id,thread:item.thread,turn:item.turn,action:'diff'})
          if(!panel.isConnected||selected!==item)return
          const raw=(d?.stat?d.stat+'\n\n':'')+(d?.text||'Aucune différence sur les fichiers suivis.')
          diffEl.innerHTML=highlightCode(raw,'diff')
        }catch(e){
          if(panel.isConnected&&selected===item)diffEl.textContent=e.message
        }
      }
      listEl.addEventListener('click',ev=>{
        const btn=ev.target.closest('.cpItem')
        if(!btn)return
        const item=items[Number(btn.dataset.cpIdx)]
        if(item)inspectTurn(item)
      })
      restoreBtn.onclick=async()=>{
        if(!selected?.before)return
        const when=selected.updatedAt?new Date(selected.updatedAt).toLocaleString('fr-FR'):'point de reprise sélectionné'
        const ok=await askDialog('Restaurer les fichiers avant ce tour ?',
          'Les fichiers suivis du projet reviendront à leur état d’avant ce tour ('+when+'). Une sauvegarde automatique est créée juste avant la restauration.','Restaurer')
        if(!ok)return
        restoreBtn.disabled=true
        try{
          await documentAction(r.post,'gitCheckpoints',{id:r.id,thread:selected.thread,turn:selected.turn,phase:'before',action:'restore',confirmed:true})
          toast('Fichiers restaurés (sauvegarde automatique conservée).')
          if(panel.isConnected)panel.close()
          perform('reload')
        }catch(e){
          restoreBtn.disabled=false
          fail(e)
        }
      }
      inspectTurn(items[0])
    }catch(e){
      if(panel.isConnected)statusEl.textContent=e.message
    }
  }
  function openAnnotation(){
    annotating=true
    let bar=$('.codeAnnotBar',node)
    if(!bar){
      bar=document.createElement('form')
      bar.className='codeAnnotBar'
      const foot=$('.codeFoot',node)
      if(foot)node.insertBefore(bar,foot)
      else node.append(bar)
    }
    const targetLabel=lineRef(diff?'diff-git':path,first,last)
    bar.innerHTML='<span class="codeAnnotRef">'+esc(targetLabel)+'</span>'+
      '<input type="text" name="note" placeholder="Ajouter un commentaire sur ces lignes…" autocomplete="off" aria-label="Commentaire sur les lignes sélectionnées">'+
      '<button type="submit" class="bt small primary">'+icon('Send',13)+'Envoyer au brouillon</button>'+
      '<button type="button" class="bt small" data-annot-cancel>Annuler</button>'
    const input=$('input[name=note]',bar)
    const close=()=>{annotating=false;bar.remove()}
    $('[data-annot-cancel]',bar).onclick=close
    input.addEventListener('keydown',ev=>{if(ev.key==='Escape'){ev.stopPropagation();close()}})
    bar.onsubmit=async ev=>{
      ev.preventDefault()
      const note=input.value.trim()
      const refTag=lineRef(diff?'diff-git':path,first,last)
      const header=note?'Commentaire sur `'+refTag+'` : '+note:'À revoir sur `'+refTag+'` :'
      try{
        await go('citeHere',header+'\n'+entry.quote())
        close()
      }catch(e){fail(e)}
    }
    input.focus()
  }
  function show(line){
    if(!view||editor)return
    if(line){
      first=last=inRange(line,1,lines.length)
      page=Math.floor((last-1)/pageSize)
    }
    const start=page*pageSize,end=Math.min(start+pageSize,lines.length)
    const slice=lines.slice(start,end)
    const lang=diff?'diff':language(path)
    const charCount=slice.reduce((acc,s)=>acc+s.length,0)
    const useWorker=slice.length>=WORKER_HIGHLIGHT_LINE_THRESHOLD||charCount>=WORKER_HIGHLIGHT_CHAR_THRESHOLD
    const body=useWorker
      ? slice.map((text,index)=>{
          const num=index+1+start
          return '<div class="codeRow" data-num="'+num+'"><button type="button" aria-label="Sélectionner la ligne '+num+
            '" data-tip="Sélectionner cette ligne. Maj + clic pour étendre la sélection.">'+num+'</button><code>'+esc(text)+'</code></div>'
        }).join('')
      : slice.map((text,index)=>{
          const num=index+1+start
          return '<div class="codeRow" data-num="'+num+'"><button type="button" aria-label="Sélectionner la ligne '+num+
            '" data-tip="Sélectionner cette ligne. Maj + clic pour étendre la sélection.">'+num+'</button><code>'+highlightCode(text,lang)+'</code></div>'
        }).join('')
    const location=[view.project,!diff&&path.includes('/')&&path.slice(0,path.lastIndexOf('/'))].filter(Boolean).join(' / ')
    node.innerHTML='<header class="codeHeader"><div><strong>'+esc(location||station)+'</strong>'+(location?'<small>'+esc(station)+'</small>':'')+'</div>'+
      (diff?action('checkpoints','History','Reprises','Consulter, comparer ou restaurer les points de reprise Git par tour.'):view.writable?action('edit','Pencil','Modifier','Modifier le fichier sur '+station+'.'):button('codeAction','Lock','Lecture seule','Vérifier les droits du Bureau et du projet.','small','rights'))+
      recover()+action('reload','RefreshCw','','Relire la version du poste.')+action('copy','Copy','','Copier le texte complet.')+'</header>'+
      (error?'<p class="codeWarn">'+esc(error)+'</p>':'')+
      '<div class="codeList gk-prose" tabindex="0" role="region" aria-label="Contenu du document">'+body+'</div>'+
      '<footer class="codeFoot">'+(lines.length>pageSize?'<div class="codePages">'+
        action('prev','ChevronLeft','','Lignes précédentes.',page?'':'disabled')+'<span>'+(start+1)+' à '+end+' sur '+lines.length+'</span>'+
        action('next','ChevronRight','','Lignes suivantes.',end<lines.length?'':'disabled')+'</div>':'')+
      '<span class="codeRange"></span>'+action('part','Copy','','Copier les lignes sélectionnées.')+
      action('annotate','MessageSquarePlus','Commenter','Annoter ces lignes et envoyer le commentaire dans le brouillon actif.')+
      action('cite','GripVertical','Citer','Glisser ces lignes vers un autre fil ou cliquer pour les ajouter au brouillon ouvert.','draggable="true" data-excerpt')+'</footer>'
    mark()
    if(annotating)openAnnotation()
    if(line)scroll(first)
    if(useWorker){
      const seq=++renderSeq
      runDiffWorker({type:'highlightLines',lines:slice,start,lang}).then(res=>{
        if(seq!==renderSeq||editor||!node.isConnected)return
        const listEl=$('.codeList',node)
        if(!listEl||typeof res?.html!=='string')return
        const prevTop=listEl.scrollTop
        listEl.innerHTML=res.html
        listEl.dataset.workerRendered='true'
        mark()
        listEl.scrollTop=prevTop
      }).catch(()=>{
        if(seq!==renderSeq||editor||!node.isConnected)return
        const listEl=$('.codeList',node)
        if(!listEl)return
        const prevTop=listEl.scrollTop
        listEl.innerHTML=slice.map((text,index)=>{
          const num=index+1+start
          return '<div class="codeRow" data-num="'+num+'"><button type="button" aria-label="Sélectionner la ligne '+num+
            '" data-tip="Sélectionner cette ligne. Maj + clic pour étendre la sélection.">'+num+'</button><code>'+highlightCode(text,lang)+'</code></div>'
        }).join('')
        mark()
        listEl.scrollTop=prevTop
      })
    }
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
      const seq=++diffSeq
      const baseText=(other||view).text
      const nextText=input.value
      area.innerHTML='<p class="note">Comparaison en cours…</p>'
      runDiffWorker({type:'unifiedDiff',oldText:baseText,newText:nextText,oldLabel:'Fichier du poste',newLabel:'Ma version',context:3}).then(res=>{
        if(seq!==diffSeq||!comparison||editor!==input||!area.isConnected)return
        if(res.identical||!res.patch){
          area.innerHTML='<p class="note">Aucune différence.</p>'
        }else{
          area.innerHTML='<pre class="codeChanges gk-prose" data-worker-diff="true">'+res.html+'</pre>'
        }
      }).catch(()=>{
        if(seq!==diffSeq||!comparison||editor!==input||!area.isConnected)return
        const renderFallback=()=>{
          const patch=window.Diff.createTwoFilesPatch('Fichier du poste','Ma version',baseText,nextText,'','',{timeout:140,context:3})
          area.innerHTML=patch&&patch.includes('@@')?'<pre class="codeChanges gk-prose">'+highlightCode(patch.replace(/^=+\n/,''),'diff')+'</pre>':
            '<p class="note">'+(patch?'Aucune différence.':'Fichier trop complexe pour une comparaison rapide. Copiez votre version.')+'</p>'
          if(!patch&&other)$('[data-id=rebase]',node).disabled=true
        }
        if(window.Diff)renderFallback()
        else ensureDiff().then(()=>{if(seq===diffSeq&&comparison&&editor===input)renderFallback()}).catch(e=>{
          if(seq===diffSeq&&comparison&&editor===input)area.innerHTML='<p class="codeWarn" role="alert">'+esc(e.message)+'</p>'
        })
      })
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
    if(id==='checkpoints')return checkpointsDialog()
    if(id==='annotate')return openAnnotation()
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
