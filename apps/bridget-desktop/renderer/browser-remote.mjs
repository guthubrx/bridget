// Une seule image à la fois. Après une réponse perdue, relire la page avant
// d'accepter un nouveau geste. Les clics et les frappes ne sont jamais rejoués.
export function sharedScreen({root,link,first,current,issues,ready,problem,controls,notice}){
  if(!Number.isInteger(first.width)||!Number.isInteger(first.height)||first.width<320||first.width>1280||
    first.height<240||first.height>800)throw Error('Dimensions de la page non confirmées. Rouvrez l’application.')
  const image=document.createElement('img')
  image.style.setProperty('--proportion',String(first.width/first.height))
  image.alt='Page du navigateur partagé'
  image.tabIndex=0
  image.draggable=false
  image.className='browserScreen'
  image.setAttribute('role','application')
  image.setAttribute('aria-label','Page partagée. Cliquez pour écrire. Échap avec Majuscule pour quitter la saisie.')
  root.replaceChildren(image)
  let frame=0,epoch=0,serial=0,agent=false,transition=false,requesting=false,unknown=false
  let destroyed=false,timer,step,pending=[],report='',visible=true,refreshing=false
  let lastMove=0,lastErrors='',failures=0,incident=0,blocked=false
  const live=()=>!destroyed&&current()
  const observing=()=>live()&&visible&&!document.hidden
  const enabled=()=>observing()&&!agent&&!transition&&!requesting&&!unknown
  const update=site=>{
    image.tabIndex=enabled()?0:-1
    image.classList.toggle('viewOnly',!enabled())
    controls({agent,site,busy:transition||requesting||unknown&&!agent})
  }
  function apply(value,confirmed){
    const {epoch:e,serial:n,image:i}=value
    if(!live()||!Number.isSafeInteger(e)||!Number.isSafeInteger(n)||e<epoch||e===epoch&&n<serial)return
    if(e>epoch)pending=[]
    epoch=e;serial=n
    const previous=agent
    agent=value.agent;transition=value.transition
    if(confirmed===incident&&!step&&!requesting&&!value.moving&&!transition)unknown=false
    if(!blocked&&agent&&value.blocked)notice('Saisie privée. Reprenez la main pour continuer.')
    blocked=agent&&!!value.blocked
    if(previous&&!agent&&!requesting&&!transition)notice('Vous avez repris la main. L’agent n’a plus accès à la page.')
    if(i>frame&&value.frame&&value.frame.length<=2500000){
      image.src='data:image/jpeg;base64,'+value.frame
      frame=i
    }
    const lines=value.errors||[]
    if(lastErrors!==JSON.stringify(lines)){lastErrors=JSON.stringify(lines);issues(lines)}
    if(value.site!==report){report=value.site;update(report)}
    update()
  }
  function uncertain(){
    pending=[]
    unknown=true
    incident++
    notice('Action non confirmée. Vérifiez la page avant de continuer. Aucun geste répété.')
    update()
  }
  function next(delay=170){
    clearTimeout(timer)
    if(live())timer=setTimeout(refresh,visible&&!document.hidden?delay:4500)
  }
  async function refresh(){
    if(!live()||refreshing)return
    refreshing=true
    const before=incident
    try{
      const data=await link.call('state',{since:frame,observing:observing()})
      if(!live())return
      failures=0
      apply(data,before)
    }catch(error){
      if(!live())return
      if(++failures>=3){problem(error);return}
      uncertain()
    }finally{
      refreshing=false
      next(failures?1500:170)
    }
  }
  const enqueue=action=>{
    if(!enabled())return
    const tail=pending.at(-1)
    if(tail?.kind==='move')pending.pop()
    if(tail?.kind==='text'&&action.kind==='text'&&tail.text.length+action.text.length<1800)tail.text+=action.text
    else if(pending.length>=80){uncertain();return}
    else pending.push(action)
    drain()
  }
  async function drain(){
    if(!enabled()||step||!pending.length)return
    const action=pending.shift(),generation=epoch
    try{
      step=link.call('step',{...action,epoch,serial:serial+1,since:frame})
      apply(await step)
    }catch{
      if(live()&&generation===epoch&&!requesting)uncertain()
    }finally{
      step=null
      if(enabled()&&pending.length)drain()
      if(unknown)next(1)
    }
  }
  async function hand(agentId){
    if(!live()||requesting||transition||agentId&&(!observing()||unknown||step||pending.length))throw Error('Attendez la confirmation du dernier geste.')
    requesting=true
    pending=[];update()
    try{
      const reply=await link.call('control',{epoch,agent:agentId})
      apply(reply)
      if(!live()||reply.epoch!==epoch||agent!==!!agentId||agentId&&!observing()||reply.moving||reply.transition)throw Error()
      unknown=false
      return reply.command
    }catch{
      if(live())uncertain()
      throw Error('Passage de la main non confirmé. Regardez qui a la main sur la page.')
    }finally{requesting=false;if(live())update()}
  }
  function pointer(e){
    const rect=image.getBoundingClientRect()
    const pos=(n,len,max)=>Math.min(max-1,Math.max(0,Math.floor(n*max/len)))
    return {x:pos(e.clientX-rect.left,rect.width,first.width),y:pos(e.clientY-rect.top,rect.height,first.height)}
  }
  image.oncontextmenu=e=>{e.preventDefault();enqueue({kind:'click',button:'right',...pointer(e)})}
  image.onclick=e=>{
    if(!enabled())return
    image.focus({preventScroll:true})
    enqueue({kind:'click',...pointer(e)})
  }
  image.onpointermove=e=>{
    if(e.pointerType!=='mouse'||step||pending.length||performance.now()-lastMove<95)return
    lastMove=performance.now()
    enqueue({kind:'move',...pointer(e)})
  }
  image.addEventListener('wheel',e=>{
    if(!enabled()||e.ctrlKey)return
    e.preventDefault()
    const delta=n=>Math.min(1900,Math.max(-1900,Math.round(n*(e.deltaMode===1?32:1))))
    enqueue({kind:'wheel',...pointer(e),dx:delta(e.deltaX),dy:delta(e.deltaY)})
  },{passive:false})
  image.onkeydown=e=>{
    e.stopPropagation()
    if(e.key==='Escape'&&e.shiftKey){image.blur();return}
    if(e.isComposing||e.metaKey||e.ctrlKey||e.altKey)return
    e.preventDefault()
    if(e.key.length===1)enqueue({kind:'text',text:e.key})
    else if(/^(?:Arrow(?:Up|Right|Down|Left)|PageUp|PageDown|Home|End|Backspace|Tab|Enter|Escape|Delete|Insert)$/.test(e.key))
      enqueue({kind:'key',key:(e.shiftKey?'Shift+':'')+e.key})
  }
  image.onpaste=e=>{
    e.preventDefault();e.stopPropagation()
    const text=e.clipboardData.getData('text/plain')
    if(text&&text.length<=2000)enqueue({kind:'text',text})
    else notice('Collez un texte de 2 000 caractères maximum.')
  }
  const visibility=()=>{
    if(!observing())pending=[]
    update()
    if(!observing()&&agent&&!requesting&&!transition)hand(null).catch(()=>link.close())
    else if(observing())next(1)
  }
  document.addEventListener('visibilitychange',visibility)
  apply(first);ready();next()
  return {
    hand,enqueue,
    picture:()=>image.src,
    visible(active){visible=active;visibility()},
    destroy(){
      destroyed=true;clearTimeout(timer);pending=[]
      document.removeEventListener('visibilitychange',visibility)
      image.removeAttribute('src');image.remove()
    }
  }
}
