// Commandes communes. Les contenus reçus sont toujours rendus comme du texte.
export {client as api} from './client.mjs'
import { interruptedRead,viewEpoch } from './client.mjs'
export const $=(selector,parent=document)=>parent.querySelector(selector)
export const all=(selector,parent=document)=>[...parent.querySelectorAll(selector)]
import { esc } from './escape.mjs'
export { esc }
export const fold=v=>String(v||'').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
export const clamp=(n,min,max)=>Math.max(min,Math.min(max,n))
export const unique=items=>Array.from(new Set(items.filter(Boolean)))
const clock={hour:'2-digit',minute:'2-digit'}
const calendar={day:'numeric',month:'short',year:'numeric'}
const minute=new Intl.DateTimeFormat('fr-FR',clock)
const second=new Intl.DateTimeFormat('fr-FR',{...clock,second:'2-digit'})
const dateTime=new Intl.DateTimeFormat('fr-FR',{...calendar,...clock})
const exactTime=new Intl.DateTimeFormat('fr-FR',{...calendar,...clock,second:'2-digit'})
export const time=(ts,seconds=false)=>(seconds?second:minute).format(new Date(ts))
export const stamp=ts=>ts?dateTime.format(new Date(ts)):''
export function messageTime(ts){
  if(!Number.isFinite(ts)||ts<=0||!Number.isFinite(new Date(ts).getTime()))return ''
  const exact=exactTime.format(ts)
  return '<time class="msgTime" datetime="'+new Date(ts).toISOString()+'" data-tip="'+esc(exact)+'">'+time(ts)+'</time>'
}
export function duration(ms){
  const sec=Math.max(0,Math.floor(ms/1000))
  if(!sec)return 'moins d’une seconde'
  return [sec>=3600?Math.floor(sec/3600)+' h':'',sec>=60?Math.floor(sec%3600/60)+' min':'',sec%60?sec%60+' s':''].filter(Boolean).join(' ')
}
// Un envoi appartient au fil du clic, même après démontage de sa zone.
export const pendingSends=new Map()
export async function finishSubmissions(){
  while(pendingSends.size)await Promise.all([...pendingSends.values()].map(item=>item.done))
}
export const state={get sending(){return pendingSends.get(this.f?.id)?.done},projects:[],businessProjects:[],agents:[],groups:[],labels:[],agentLabels:[],jobs:[],recent:[],alerts:[],prefs:{},view:{},silenio:null,p:null,f:null,rail:null,
  trail:[],index:-1,panel:null,tabs:[],terminal:false,termFull:false,wide:false,compact:false,settings:null,
  children:new Map(),advisors:null,streams:new Map(),online:new Map()}
export const project=id=>state.projects.find(p=>p.id===id)
export const businessProject=id=>state.businessProjects.find(b=>b.id===id)
export const agent=id=>state.agents.find(a=>a.id===id)
export const group=id=>state.groups.find(g=>g.id===id)
export const label=id=>state.labels.find(l=>l.id===id)
export const target=()=>agent(state.f?.target)
export const enabled=(kind,p=state.p)=>Boolean(p&&(p.settings[kind]??state.prefs[kind]??false))
export const defaults=(a=target(),p=state.p)=>({...state.prefs.runtime,...p?.settings.runtime,...a?.options})
export const runtime=()=>({...defaults(),...state.f?.options,...(state.p?.settings.readOnly?{access:'read'}:{})})
export const done=j=>['finished','failed','refused','cancelled'].includes(j.phase)
export const storage=k=>({lire:()=>{try{return JSON.parse(localStorage.getItem('bureau.'+k))}catch{return null}},
  ecrire:v=>localStorage.setItem('bureau.'+k,JSON.stringify(v))})
export const theme=window.ThemeKit.creerControleurThemes({stockage:storage('theme'),
  defaut:{mode:'dark',themeClair:'obsidienne-pure',themeSombre:'obsidienne-pure',styleIcones:'equilibre'}})
export const empty=(title,desc='')=>window.GrammaireKit.creerEtatVideGuide(document,{titre:title,etapes:desc?[desc]:[]}).outerHTML
const iconCache=new Map()
export function icon(name,size=16){
  if(!name)return ''
  const key=name+size
  if(!iconCache.has(key)){
    const drawing=window.lucide.icons[name]
    if(!drawing)throw Error('Icône manquante ('+name+').')
    const el=window.lucide.createElement(drawing,{width:size,height:size,'aria-hidden':'true','stroke-width':1.8})
    iconCache.set(key,el.outerHTML)
  }
  return iconCache.get(key)
}
export function avatar(a){
  const text=(a?.name||'Bridget').trim().split(/\s+/).filter(w=>w.length>2||/\d/.test(w)).map(w=>w[0]).join('').slice(0,2).toUpperCase()
  const tone=a?.pilot?0:1+(a?.name||'').split('').reduce((n,c)=>n+c.charCodeAt(0),0)%5
  return '<span class="ava tone'+tone+'" aria-hidden="true">'+esc(text||(a?.name||'B').slice(0,1).toUpperCase())+'</span>'
}
export function button(action,symbol,label,tip,cls='',id='',attrs='',ariaLabel=label||tip.split('.')[0]){
  return '<button type="button" class="bt '+(label?'':'ico ')+cls+'" data-act="'+esc(action)+'" data-id="'+esc(id)+'" '+
    'aria-label="'+esc(ariaLabel)+'" data-tip="'+esc(tip||label)+'" '+attrs+'>'+icon(symbol)+
    (label?'<span>'+esc(label)+'</span>':'')+'</button>'
}
export const input=(key,label,value='',attrs='')=>'<label class="field"><span>'+esc(label)+'</span><input name="'+key+'" value="'+esc(value)+'" '+attrs+'></label>'
export const area=(key,label,value='',attrs='')=>'<label class="field"><span>'+esc(label)+'</span><textarea rows="4" name="'+key+'" '+attrs+'>'+esc(value)+'</textarea></label>'
export const options=(rows,value)=>rows.map(row=>{
  const [v,t,disabled]=Array.isArray(row)?row:[row,row]
  return '<option value="'+esc(v)+'"'+((value??'')===v?' selected':'')+(disabled?' disabled':'')+'>'+esc(t)+'</option>'
}).join('')
export const select=(key,label,rows,value,attrs='')=>'<label class="field"><span>'+esc(label)+'</span><select name="'+key+'" '+attrs+'>'+options(rows,value)+'</select></label>'
export const check=(key,label,checked,tip='')=>'<label class="check" data-tip="'+esc(tip||label)+'"><input type="checkbox" name="'+key+'"'+(checked?' checked':'')+'><span>'+esc(label)+'</span></label>'
export const submit=text=>'<button type="submit" class="bt primary">'+esc(text)+'</button>'
export const note=text=>'<p class="note">'+esc(text)+'</p>'
export const row=(name,value)=>value||value===0?'<div class="detail"><span>'+esc(name)+'</span><strong>'+esc(value)+'</strong></div>':''
function readableError(error){
  const message=String(error?.message||error)
  return /^(?:TypeError: )?(?:Failed to fetch|fetch failed|Load failed|NetworkError when attempting to fetch resource\.?)$/i.test(message.trim())?
    'Réponse de Bridget indisponible. Vérifiez la connexion et actualisez la vue pour contrôler le résultat avant de répéter une action.':message
}
export const errorHtml=error=>'<div class="problem" role="alert">'+icon('CircleAlert')+'<span>'+esc(readableError(error))+'</span></div>'
export const waiting=label=>'<div class="waiting">'+icon('LoaderCircle')+esc(label)+'</div>'
let timer,readErrorShown=false
export function toast(text,error=false){
  const host=$('#toast')
  const container=$('#modal')||$('#desktop')
  container.append(host)
  host.textContent=error?readableError(text):text
  host.classList.toggle('bad',!!error)
  host.hidden=false
  readErrorShown=false
  clearTimeout(timer)
  timer=setTimeout(()=>{host.hidden=true},error?9000:3400)
}
export function fail(error){
  if(!error)return
  const readError=error.code===interruptedRead
  if(readError&&state.offline)return
  toast(error.message||String(error),true)
  readErrorShown=readError
}
export function dismissInterruptedRead(){
  if(!readErrorShown)return
  clearTimeout(timer)
  $('#toast').hidden=true
  readErrorShown=false
}
const commands=new Map()
const lazyMarker=Symbol('lazy')
export function registerLazy(loader,names){
  for(const name of names){
    if(commands.has(name))throw Error('Commande déjà définie ('+name+').')
    const stub=async(...args)=>{
      await loader()
      const real=commands.get(name)
      if(!real||real[lazyMarker])throw Error('Commande différée non enregistrée ('+name+').')
      return real(...args)
    }
    stub[lazyMarker]=true
    commands.set(name,stub)
  }
}
export function register(o){
  for(const [name,fn] of Object.entries(o)){
    const existing=commands.get(name)
    if(existing&&!existing[lazyMarker])throw Error('Commande déjà définie ('+name+').')
    commands.set(name,fn)
  }
}
export async function go(action,id='',el,event){
  const fn=commands.get(action)
  if(!fn)throw Error('Commande indisponible ('+action+').')
  return fn(id,el,event)
}
// Attendre uniquement la capture du destinataire et du brouillon. Une fois la
// requête partie, le champ vide ne doit jamais écraser le texte en transit.
export async function saveForView(ticket){
  const id=state.f?.id
  const active=pendingSends.get(id)
  if(active)return active.ready
  if(ticket!==viewEpoch)return
  await go('save')
  await pendingSends.get(id)?.ready
}
export function doAction(...args){go(...args).catch(fail)}
function busy(form,fn){
  if(form.dataset.busy)return
  form.dataset.busy='1'
  const controls=all('[type=submit]',form)
  controls.forEach(b=>b.disabled=true)
  return Promise.resolve().then(fn).catch(fail).finally(()=>{
    delete form.dataset.busy
    controls.forEach(b=>b.disabled=false)
  })
}
export const actForm=(form,fn)=>{
  form.onsubmit=e=>{
    e.preventDefault()
    const values=Object.fromEntries(new FormData(form))
    busy(form,()=>fn(values,form))
  }
  return form
}
export function webVisibility(){
  document.dispatchEvent(new CustomEvent('bounds'))
}
export function dismiss(){
  const m=$('#popup')
  if(!m)return
  $('.route')?.setAttribute('aria-expanded','false')
  if(m.trigger?.hasAttribute('aria-expanded'))m.trigger.setAttribute('aria-expanded','false')
  m.remove()
  hideHint()
  webVisibility()
}
export function closeDialog(){
  const d=$('#modal')
  if(!d)return
  dismiss()
  hideHint()
  $('#desktop').append($('#hint'),$('#toast'))
  d.close()
  d.remove()
  webVisibility()
}
export function dialog(title,content,cls='',onDismiss){
  closeDialog()
  dismiss()
  const d=document.createElement('dialog')
  d.className='desktopModal '+cls
  d.id='modal'
  d.setAttribute('aria-labelledby','modalTitle')
  d.innerHTML='<header class="bar"><h2 id="modalTitle">'+esc(title)+'</h2>'+button('dismissDialog','X','','Fermer la fenêtre. Rien ne sera envoyé.')+'</header><div class="modalBody">'+content+'</div>'
  $('#desktop').append(d)
  d.addEventListener('cancel',e=>{e.preventDefault();closeDialog()})
  d.addEventListener('close',()=>onDismiss?.(),{once:true})
  d.showModal()
  webVisibility()
  return d
}
export function formDialog(title,content,primary,fn,cls=''){
  const d=dialog(title,'<form class="stack">'+content+'<div class="line end formEnd">'+button('dismissDialog','','Annuler','Fermer sans appliquer les modifications.','outlined')+submit(primary)+'</div></form>',cls)
  const form=actForm($('form',d),async(values,form)=>{
    const result=await fn(values,form)
    if(d.isConnected&&result!==false)closeDialog()
  })
  $('input:not([type=hidden]),textarea,select',form)?.focus()
  return form
}
// Une question avant un geste qui arrête, autorise ou lance quelque chose.
export function askDialog(title,text,label,cancelFirst=false){
  return new Promise(resolve=>{
    let yes=false
    const d=dialog(title,'<div class="stack"><p>'+esc(text)+'</p><div class="line end formEnd"><button type="button" class="bt outlined" data-no>Annuler</button><button type="button" class="bt primary" data-yes>'+esc(label)+'</button></div></div>','',()=>resolve(yes))
    $('[data-no]',d).onclick=()=>closeDialog()
    $('[data-yes]',d).onclick=()=>{yes=true;closeDialog()}
    $(cancelFirst?'[data-no]':'[data-yes]',d).focus()
  })
}
export function popup(el,html,cls='',pos){
  dismiss()
  const m=document.createElement('div')
  m.id='popup'
  m.trigger=el
  m.className='menu '+cls
  m.innerHTML=html
  ;($('#modal')||$('#desktop')).append(m)
  const r=el?.getBoundingClientRect()||{x:0,bottom:0}
  const x=pos?.x??r.x,y=pos?.y??r.bottom+4
  m.style.left=clamp(x,8,Math.max(8,innerWidth-m.offsetWidth-8))+'px'
  m.style.top=clamp(y,8,Math.max(8,innerHeight-m.offsetHeight-8))+'px'
  webVisibility()
  return m
}
export const menuAction=(action,symbol,label,tip,id)=>button(action,symbol,label,tip,'fill',id)

let hintTimeout,hintFor
export function hideHint(){
  clearTimeout(hintTimeout)
  hintFor=null
  const hint=$('#hint')
  if(!hint.hidden)hint.hidden=true
}
function showHint(el){
  hideHint()
  if(!el?.dataset.tip||state.prefs.hints===false)return
  hintFor=el
  hintTimeout=setTimeout(()=>{
    if(!el.isConnected||hintFor!==el)return
    const hint=$('#hint')
    const host=el.closest('#modal')||$('#desktop')
    host.append(hint)
    hint.textContent=el.dataset.tip
    hint.hidden=false
    const r=el.getBoundingClientRect()
    const above=r.top-10-hint.offsetHeight
    const below=r.bottom+8
    hint.style.left=clamp(r.left+r.width/2-hint.offsetWidth/2,10,innerWidth-hint.offsetWidth-10)+'px'
    hint.style.top=(el.closest('.heldActions')||below+hint.offsetHeight>innerHeight-8?Math.max(8,above):below)+'px'
  },480)
}
export function events(){
  register({dismissDialog:closeDialog,dismiss})
  document.addEventListener('focusin',e=>{
    if(e.target.matches('.heldActions [data-tip]:focus-visible'))showHint(e.target)
  })
  document.addEventListener('focusout',e=>{if(e.target===hintFor)hideHint()})
  document.addEventListener('pointerover',e=>{
    if(e.pointerType==='touch'||matchMedia('(hover: none)').matches)return
    const help=e.target.closest('[data-tip]')
    if(help!==hintFor)showHint(help)
  })
  document.addEventListener('pointerout',e=>{if(!hintFor?.contains(e.relatedTarget))hideHint()})
  document.addEventListener('scroll',hideHint,true)
  document.addEventListener('pointerdown',e=>{
    hideHint()
    if(!e.target.closest('#popup,[data-popup]'))dismiss()
  },true)
  document.addEventListener('click',e=>{
    const el=e.target.closest('[data-act]')
    if(!el||el.disabled)return
    e.preventDefault()
    if(el.closest('#popup:not(.picker)'))dismiss()
    doAction(el.dataset.act,el.dataset.id||'',el,e)
  })
  // Le menu du modèle est au-dessus de la modale. Consommer Échap avant
  // que la modale des paramètres ne reçoive le même événement.
  window.addEventListener('keydown',e=>{
    hideHint()
    const menu=$('#popup')
    if(e.key==='Escape'&&menu){
      e.stopImmediatePropagation()
      e.preventDefault()
      const origin=menu.trigger
      dismiss()
      if(origin?.isConnected)origin.focus({preventScroll:true})
      else $('#msg')?.focus()
    }else if(e.key==='Escape'&&$('#modal')&&state.settingsOpen){
      // La fenêtre de décision a priorité sur les paramètres, qui écoutent
      // également en capture. Garder l'événement clavier réel pour la décision.
      e.stopImmediatePropagation()
      const d=$('#modal')
      if(d.onkeydown)d.onkeydown(e)
      if(!e.defaultPrevented){e.preventDefault();closeDialog()}
    }
  },true)
  window.addEventListener('resize',()=>{
    hideHint()
    const menu=$('#popup')
    if(menu?.reposition&&menu.trigger?.isConnected)menu.reposition()
    else dismiss()
    webVisibility()
  })
  window.addEventListener('blur',hideHint)
  window.addEventListener('unhandledrejection',event=>fail(event.reason))
}
