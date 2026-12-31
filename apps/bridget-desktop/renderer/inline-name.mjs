// Le double clic renomme sans ouvrir de fil. Si le fil est déjà affiché
// dans une autre tuile, le premier clic peut lui donner le focus aussitôt.
export function inlineNames(host,{find,save,open,fail}){
  let pending
  const clear=()=>{clearTimeout(pending);pending=null}
  host.addEventListener('dragstart',clear)
  host.addEventListener('contextmenu',clear)
  host.addEventListener('click',event=>{
    clear()
    const button=event.target.closest('.person[data-act=agent]:has(.nm)')
    if(!button||!event.target.closest('.agentFirst')||!event.detail||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return
    const a=find(button.dataset.id)
    if(!a)return
    event.preventDefault()
    event.stopPropagation()
    if(event.detail===1&&a.inTile)return open(a.id,button)
    if(event.detail===1)pending=setTimeout(()=>{
      // Une mise à jour des statuts peut remplacer toute la branche pendant le double clic.
      const current=find(a.id)
      if(!current||current.station!==a.station||current.view!==a.view)return
      const row=button.isConnected?button:host.querySelector('.person[data-act=agent][data-id="'+CSS.escape(a.id)+'"]')
      if(row)open(a.id,row)
    },320)
  })
  host.addEventListener('dblclick',event=>{
    const label=event.target.closest('.person[data-act=agent] .agentFirst')
    if(!label||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return
    clear()
    const row=label.closest('.aRow'),button=label.closest('button'),a=find(button.dataset.id)
    if(!a||row.querySelector('.inlineName'))return
    event.preventDefault()
    event.stopPropagation()
    const field=document.createElement('input')
    field.className='inlineName'
    field.setAttribute('aria-label','Nom du fil et de l’agent Bridget')
    field.dir='auto'
    field.maxLength=80
    field.value=a.name
    const draggable=row.draggable
    row.draggable=false
    row.append(field)
    let done=false
    const finish=async commit=>{
      if(done)return
      done=true
      const value=field.value.trim()
      field.readOnly=true
      try{
        if(commit&&value&&value!==a.name)await save(a,value)
      }catch(error){fail(error)}
      finally{
        field.remove()
        row.draggable=draggable
        if(row.isConnected&&document.activeElement===document.body)button.focus({preventScroll:true})
      }
    }
    field.onkeydown=e=>{
      e.stopPropagation()
      if(!e.isComposing&&['Escape','Enter'].includes(e.key)){
        e.preventDefault()
        finish(e.key==='Enter')
      }
    }
    field.onblur=()=>finish(true)
    field.oncontextmenu=e=>e.stopPropagation()
    field.focus()
    field.select()
  })
}
