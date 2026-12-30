// Le lecteur ne suit aucun lien et ne lance aucun programme inclus dans le PDF.
export function pdfView(node,data){
  let doc,task,page=1,zoom=1,closed=false
  const area=document.createElement('div')
  area.className='pdfPages'
  const bar=document.createElement('div')
  bar.className='codeHeader'
  const title=document.createElement('strong')
  title.textContent=data.name
  const counter=document.createElement('span')
  counter.setAttribute('role','status')
  counter.textContent='Ouverture…'
  const action=(label,text,run)=>{
    const b=document.createElement('button')
    b.type='button';b.className='bt';b.textContent=text;b.setAttribute('aria-label',label)
    b.onclick=()=>{run();draw().catch(problem)}
    return b
  }
  const prev=action('Page précédente','‹',()=>page--),next=action('Page suivante','›',()=>page++)
  const less=action('Réduire','−',()=>zoom/=1.25),more=action('Agrandir','+',()=>zoom*=1.25)
  if(data.name)bar.append(title)
  bar.append(prev,counter,next,less,more)
  node.replaceChildren(bar,area)
  const buttons=[prev,next,less,more]
  const busy=()=>buttons.forEach(b=>b.disabled=true)
  busy()
  function problem(){if(!closed){busy();counter.textContent='PDF illisible ou protégé.'}}
  async function draw(){
    busy()
    const p=await doc.getPage(page)
    if(closed)return
    const base=p.getViewport({scale:1})
    const scale=Math.min(zoom*Math.max(300,area.clientWidth-24)/base.width,4096/Math.max(base.width,base.height))
    const viewport=p.getViewport({scale})
    const canvas=document.createElement('canvas')
    canvas.width=viewport.width;canvas.height=viewport.height
    await p.render({canvas,viewport}).promise
    p.cleanup()
    if(closed)return
    area.replaceChildren(canvas)
    area.scrollTop=0
    counter.textContent=page+' / '+doc.numPages
    prev.disabled=page<=1;next.disabled=page>=doc.numPages;less.disabled=zoom<=.5;more.disabled=zoom>=3
  }
  Promise.all([import('./vendor/pdf.mjs'),import('./vendor/pdf.worker.mjs')]).then(async([pdf])=>{
    if(closed)return
    // Le module du lecteur est préchargé localement, sans worker réseau.
    task=pdf.getDocument({data:data.bytes??Uint8Array.from(atob(data.pdf),c=>c.charCodeAt(0)),isEvalSupported:false,useWorkerFetch:false,disableFontFace:true,useWasm:false,maxImageSize:16000000})
    doc=await task.promise
    if(!closed)await draw()
  }).catch(problem)
  return ()=>{closed=true;task?.destroy().catch(()=>{})}
}
