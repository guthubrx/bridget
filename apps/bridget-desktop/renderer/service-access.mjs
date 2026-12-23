// Même composant de gestion depuis l'entrée SSO. L'appareil n'est pas associé.
// Aucun client du Bureau, accès aux fils ou envoi du code de l'appareil.
const open=document.querySelector('#manageOnly')
if(open)open.onclick=async()=>{
  open.disabled=true
  try{
    const css=document.createElement('link')
    css.rel='stylesheet'
    css.href='./vendor/service-styles.css'
    document.head.append(css)
    const {mount}=await import('./vendor/service-controls.mjs')
    const views={fleet:'Machines',activity:'Journal',actions:'Vérifications',energy:'Prévisions et marges',incidents:'Support',settings:'Réglages'}
    const params=new URLSearchParams(document.querySelector('input[name=favorite]')?.value||'')
    const start=params.get('view')
    const parent=document.createElement('div')
    parent.className='accessTools'
    parent.innerHTML='<nav><button id="pairDevice">Associer cet appareil</button><select aria-label="Gestion du service"></select>'+
      '<button class="serviceSearch">Rechercher une action</button><button id="refreshBtn">Actualiser</button></nav><section class="serviceRoot"></section>'
    const menu=parent.querySelector('select'),root=parent.querySelector('.serviceRoot')
    for(const [key,title] of Object.entries(views))menu.add(new Option(title,key))
    let release
    function show(key,opts={}){
      if(!Object.hasOwn(views,key))return
      release?.()
      menu.value=key
      const q=new URLSearchParams(opts)
      q.set('view',key)
      release=mount(root,q,show,()=>associate(true))
    }
    function associate(accounts=false){
      release?.()
      location.replace(accounts?'./?view=energy&tab=limits':'./'+(params.size?'?'+params:''))
    }
    parent.querySelector('#pairDevice').onclick=()=>associate()
    menu.onchange=()=>show(menu.value)
    root.dataset.theme=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'
    document.querySelector('main').replaceWith(parent)
    show(Object.hasOwn(views,start)?start:'fleet',params)
  }catch{
    open.disabled=false
    open.textContent='Service indisponible. Réessayer'
  }
}
