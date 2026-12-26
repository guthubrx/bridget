import { $,all,esc,theme,button,api,toast } from './ui.mjs'
import { readOnStation } from './client.mjs'
import { prose,highlightCode } from './prose.mjs'

const action=(id,symbol,label,tip)=>button('codeAction',symbol,label,tip,'small',id)
async function sourceFor(r){
  const q={id:r.id,message:r.message}
  if(r.event){
    const row=await readOnStation(r.post,'publication',{...q,event:r.event})
    if(typeof row.html!=='string')throw Error('Publication introuvable.')
    return row.html
  }
  const thread=await readOnStation(r.post,'thread',{id:r.id,around:r.message})
  if(thread?.id!==r.id||r.post&&thread.hostStation!==r.post||thread.offline)
    throw Error('Rouvrez le message sur son poste pour retrouver la source.')
  const row=thread.messages.find(m=>m.id===r.message)
  const template=document.createElement('template')
  template.innerHTML=prose(row?.body||'')
  const link=all('[data-render]',template.content)[r.block]
  if(!link||link.dataset.render!==r.kind)throw Error('Le bloc a changé. Rouvrez l’aperçu depuis la réponse.')
  return $('code',link.closest('.gk-codeblock')).textContent
}
export function createPreview(entry){
  const {ref:r,node,station}=entry
  const chart=r.kind==='mermaid'
  let source,channel,timeout,scale=1,suspended=false
  const title=chart?'Diagramme':'Aperçu HTML'
  function close(){
    clearTimeout(timeout)
    channel?.close()
    channel=null
    $('iframe',node)?.remove()
  }
  function show(live=false){
    close()
    node.innerHTML='<header class="codeHeader"><div><strong>'+esc(station)+'</strong></div>'+
      (live?action('source','CodeXml',chart?'Source':'Arrêter',chart?'Voir le code du diagramme.':'Arrêter cette page et retrouver sa source.'):
        action('activate','Play',chart?'Afficher':'Activer','Exécuter le contenu intégré dans une vue isolée, sans accès au Bureau.'))+
      (live&&chart?action('zoomOut','ZoomOut','','Réduire.')+action('zoomIn','ZoomIn','','Agrandir.'):'')+
      action('copy','Copy','','Copier la source.')+'</header>'+
      (!chart&&!live?'<p class="codeHint">Activez la page pour utiliser ses commandes. Les ressources externes restent bloquées.</p>':'')+
      '<div class="renderArea"></div><small class="renderStatus" role="status"></small>'
    const area=$('.renderArea',node)
    if(!live){
      area.innerHTML='<pre class="gk-prose">'+highlightCode(source,r.kind)+'</pre>'
      return
    }
    const status=$('.renderStatus',node)
    status.textContent='Ouverture…'
    const frame=document.createElement('iframe')
    frame.title=title
    frame.referrerPolicy='no-referrer'
    frame.setAttribute('sandbox','allow-scripts')
    frame.setAttribute('allow',"camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'")
    frame.addEventListener('load',()=>{
      if(!frame.isConnected||!frame.contentWindow||channel)return
      const {port1,port2}=new MessageChannel()
      channel=port1
      let sent=false
      port1.onmessage=e=>{
        if(channel!==port1||!frame.isConnected)return
        if(!sent){
          if(e.data!=='document-ready')return
          sent=true
          port1.postMessage({source,dark:theme.etat().estSombre})
          return
        }
        clearTimeout(timeout)
        status.textContent=e.data==='ready'?'':'Vérifiez la syntaxe du diagramme dans la source.'
        port1.close()
      }
      frame.contentWindow.postMessage('start-preview','*',[port2])
    },{once:true})
    frame.src=chart?'./vendor/diagram.html':'./render.html'
    area.append(frame)
    timeout=setTimeout(()=>{
      close()
      status.textContent='Aperçu indisponible. La source reste accessible.'
    },10000)
  }
  entry.close=close
  entry.suspend=()=>{
    if($('iframe',node)){close();suspended=true}
  }
  entry.resume=()=>{
    if(suspended&&source!==undefined)show(chart)
    suspended=false
  }
  entry.action=async id=>{
    if(id==='copy'){
      await api.copy({text:source});toast('Source copiée.')
    }else if(id==='zoomIn'||id==='zoomOut'){
      scale=Math.max(1,Math.min(scale+(id==='zoomIn'?.25:-.25),3))
      $('.renderArea',node).style.setProperty('--diagram-size',scale*100+'%')
    }else if(id==='source'||id==='activate')show(id==='activate')
  }
  sourceFor(r).then(text=>{
    if(text.length>(chart?32000:800000))throw Error('Source trop longue pour un aperçu. Copiez le code depuis la conversation.')
    source=text
    if(!node.isConnected){suspended=true;return}
    show(chart)
  }).catch(e=>{node.innerHTML='<p class="codeWarn">'+esc(e.message)+'</p>'})
}
