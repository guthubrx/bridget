import {$,all,dialog,formDialog,input,check,select,icon,esc,fold} from './ui.mjs'
import {projectAt} from './client.mjs'

const sources=[
  ['Nouveau projet','FolderPlus','Créer un dossier, avec ou sans Git','Créer'],
  ['Dossier existant','FolderOpen','Ouvrir un dossier sur ce poste','Ouvrir'],
  ['Dépôt Git','GitFork','Cloner depuis une URL ou depuis GitHub','Cloner']
]
const slash=path=>path.endsWith('/')?path:path+'/'
const leaf=path=>path.split('/').filter(Boolean).pop()||''
export function projectDialog(posts,station,submit,source){
  const stations=()=>select('station','Poste',posts.map(p=>[p.id||'',p.label]),station)
  function choices(){
    const d=dialog('Ajouter un projet',stations()+'<div class="sources">'+sources.map(([name,glyph,hint])=>
      '<button class="bt" type="button">'+icon(glyph,22)+'<span class="grow">'+name+'<small>'+hint+'</small></span>'+icon('ChevronRight')+'</button>').join('')+
      '</div><div class="projectKeys"><kbd>↑</kbd> <kbd>↓</kbd> Choisir　<kbd>Entrée</kbd> Ouvrir　<kbd>Échap</kbd> Fermer</div>','projectDialog')
    $('select',d).onchange=e=>{station=e.target.value}
    const buttons=all('.sources button',d)
    buttons.forEach((b,i)=>{
      b.onclick=()=>editor(i)
      b.onkeydown=e=>{
        if(!['ArrowDown','ArrowUp'].includes(e.key))return
        e.preventDefault()
        buttons[(i+(e.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length].focus()
      }
    })
    buttons[0].focus()
  }
  function editor(k){
    const [title,,,action]=sources[k],opening=k===1,clone=k===2
    let here=null,existing=false,token=0,timer,selected=0,items=[],autoName='',home='',pending=false,complete=false
    const form=formDialog(title,stations()+
      (clone?input('repo','URL Git ou dépôt GitHub','','required placeholder="organisation/dépôt" autocomplete="off" spellcheck="false" maxlength="2048"'):'')+
      (opening?'':input('name','Nom du projet','','required maxlength="180" autocomplete="off"'))+
      '<div class="field"><label for="projectPath">'+(opening?'Dossier du projet':clone?'Cloner dans':'Dossier parent')+'</label>'+
        '<div class="line"><button class="bt ico" type="button" data-up aria-label="Dossier parent">'+icon('ArrowUp')+'</button>'+
        '<input id="projectPath" class="projectParent" required role="combobox" aria-controls="folderOptions" aria-autocomplete="list" aria-expanded="false" autocomplete="off" spellcheck="false" disabled>'+
        '<button type="button" class="bt outlined finder" hidden>'+icon('FolderOpen')+'Finder</button></div>'+
        '<div id="folderOptions" role="listbox" aria-label="Sous-dossiers"></div>'+
        '<div class="projectKeys"><kbd>Tab</kbd> Compléter　<kbd>↑</kbd> <kbd>↓</kbd> Choisir　<kbd>Entrée</kbd> Valider</div></div>'+
      (k===0?check('initGit','Initialiser un dépôt Git',false):'')+
      '<p class="note projectNotice" role="status" hidden></p>',action,async values=>{
        if(!here||pending||!valid())return false
        const args=opening?{directory:here.path}:{parent:here.path,name:values.name,openExisting:existing,
          initGit:!existing&&!!values.initGit,...(clone&&!existing?{clone:values.repo.trim()}:{})}
        const controls=all('input,select,button:not([type=submit])',form).filter(el=>!el.disabled)
        controls.forEach(el=>el.disabled=true)
        const revision=++token
        try{
          if(clone&&!existing)notify('Clonage en cours sur '+postName()+'…')
          const result=await submit(form,values.station,args)
          if(!form.isConnected||revision!==token)return false
          if(result?.exists){
            existing=true
            notify('Ce dossier existe déjà. Vous pouvez l’ouvrir sans modifier son contenu.')
            primary.textContent='Ouvrir'
            return false
          }
          return result
        }catch(error){notify(error.message);return false}
        finally{controls.forEach(el=>el.disabled=false)}
      },'projectDialog')
    const modal=form.closest('dialog'),path=$('#projectPath',form),options=$('#folderOptions',form)
    const stationEl=form.elements.station,name=form.elements.namedItem('name'),repo=form.elements.repo
    const finder=$('.finder',form),up=$('[data-up]',form),notice=$('.projectNotice',form),primary=$('[type=submit]',form)
    const postName=()=>stationEl.selectedOptions[0].textContent
    const back=document.createElement('button')
    back.className='bt ico'
    back.ariaLabel='Retour aux sources'
    back.innerHTML=icon('ArrowLeft')
    back.onclick=()=>{if(!form.dataset.busy)choices()}
    $('header',modal).prepend(back)
    modal.addEventListener('close',()=>{clearTimeout(timer);token++},{once:true})
    function notify(text=''){
      notice.textContent=text
      notice.hidden=!text
    }
    function valid(){
      return here&&slash(path.value)===slash(here.path)&&(opening||name.value.trim())&&(!clone||repo.value.trim())
    }
    function update(){
      existing=false
      primary.textContent=action
      primary.disabled=pending||!valid()
      up.disabled=pending||!here?.parent
      if(!pending&&here)notify()
    }
    function highlight(){
      all('[role=option]',options).forEach((el,i)=>el.setAttribute('aria-selected',i===selected))
      const current=options.children[selected]
      path.setAttribute('aria-expanded',!!current)
      if(!current){path.removeAttribute('aria-activedescendant');return}
      path.setAttribute('aria-activedescendant',current.id)
      current.scrollIntoView({block:'nearest'})
    }
    function suggestions(rows){
      selected=0
      items=rows
      options.innerHTML=items.map((entry,i)=>'<button type="button" role="option" tabindex="-1" class="bt" id="folderOption'+i+'">'+
        icon('Folder')+'<span class="grow">'+esc(entry.name)+'</span><kbd>Tab</kbd></button>').join('')
      all('button',options).forEach((el,i)=>el.onclick=()=>browse(items[i].path,true))
      highlight()
    }
    function matching(prefix){
      const needle=fold(prefix)
      const rows=here.entries.filter(row=>fold(row.name).startsWith(needle))
      if(!prefix&&!here.parent)for(const path of here.roots)if(path!==here.path)rows.push({path,name:path})
      suggestions(rows)
      update()
      if(prefix&&!items.length)notify('Aucun sous-dossier correspondant.')
    }
    function position(){
      path.focus()
      path.setSelectionRange(path.value.length,path.value.length)
      path.scrollLeft=path.scrollWidth
    }
    async function browse(value,focus=false,choose=false,prefix=''){
      const seq=++token,post=stationEl.value
      if(!prefix)complete=false
      if(focus&&!choose&&value){
        path.value=slash(value)
        position()
      }
      clearTimeout(timer)
      pending=true
      update()
      suggestions([])
      notify(choose?'Choisissez un dossier dans le Finder sur '+postName()+'.':'')
      finder.disabled=true
      try{
        const data=await projectAt(post,{path:value,finder:choose})
        if(!form.isConnected||seq!==token)return
        if(data.cancelled){if(here)matching(leafPrefix());return}
        if(!data.projectSources)throw Error('Mettez à jour le Bureau sur '+postName()+' pour choisir un projet.')
        here=data
        if(!value)home=data.path
        finder.hidden=!data.finder
        finder.title='Ouvrir le Finder sur '+postName()
        path.value=slash(data.path)+prefix
        path.title=data.path
        notify()
        path.disabled=false
        matching(prefix)
        if(focus)position()
        if(complete&&items.length)await browse(items[0].path,true)
      }catch(error){
        if(!form.isConnected||seq!==token)return
        if(!choose)here=null
        path.disabled=false
        notify(error.message)
      }finally{
        if(seq===token){
          pending=false
          finder.disabled=false
          primary.disabled=!valid()
          up.disabled=!here?.parent
          if(choose&&notice.textContent.startsWith('Choisissez un dossier'))notify()
        }
      }
    }
    function leafPrefix(){return path.value.slice(path.value.lastIndexOf('/')+1)}
    path.onfocus=()=>path.setSelectionRange(path.value.length,path.value.length)
    path.oninput=()=>{
      ++token
      complete=false
      clearTimeout(timer)
      pending=false
      finder.disabled=false
      if(path.value&&!path.value.startsWith('/'))path.value=slash(home)+path.value
      const value=path.value,prefix=leafPrefix(),base=value.slice(0,value.length-prefix.length)
      if(here&&base===slash(here.path)){matching(prefix);return}
      if(!value){suggestions([]);update();return}
      pending=true
      update()
      suggestions([])
      timer=setTimeout(()=>browse(base,false,false,prefix),90)
    }
    path.onpaste=e=>{
      const text=e.clipboardData?.getData('text/plain').trim()
      if(text?.startsWith('/')){
        e.preventDefault()
        browse(text,true)
      }
    }
    path.onkeydown=e=>{
      if(e.isComposing||e.metaKey||e.ctrlKey||e.altKey||e.shiftKey)return
      if(pending&&e.key==='Tab'&&leafPrefix()&&!path.disabled){
        e.preventDefault()
        complete=true
        return
      }
      if(items.length&&['ArrowDown','ArrowUp'].includes(e.key)){
        e.preventDefault()
        selected=(selected+(e.key==='ArrowDown'?1:-1)+items.length)%items.length
        highlight()
      }else if(items.length&&(e.key==='Tab'||e.key==='Enter'&&leafPrefix())){
        e.preventDefault()
        browse(items[selected].path,true)
      }else if(e.key==='Escape'&&items.length){
        e.preventDefault()
        suggestions([])
      }
    }
    up.onclick=()=>browse(here.parent,true)
    finder.onclick=()=>browse(here?.path||home,true,true)
    if(name)name.oninput=update
    if(repo)repo.oninput=()=>{
      if(!name.value||name.value===autoName)name.value=autoName=leaf(repo.value.trim()).replace(/\.git$/i,'')
      update()
    }
    if(form.elements.initGit)form.elements.initGit.onchange=update
    stationEl.onchange=()=>{
      station=stationEl.value
      here=null
      home=path.value=''
      path.disabled=finder.hidden=true
      browse('',opening)
    }
    ;(repo||name)?.focus()
    browse('',opening)
  }
  if(source===undefined)choices()
  else editor(source)
}
