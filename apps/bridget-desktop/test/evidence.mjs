// Uniquement pour les profils fictifs des recettes. Les styles du navigateur
// sont relus dans le paquet, hors session et sans conserver de cookie.
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'

export async function evidence(page,output,name){
  await page.screenshot({path:join(output,name+'.png'),scale:'css',animations:'disabled'})
  // Les explications suivent les commandes réellement visibles de la capture.
  const map=await page.evaluate(()=>{
    const zones=[]
    for(const node of document.querySelectorAll('[data-tip]')){
      if(!node.dataset.tip||node.closest('[inert]')||!node.checkVisibility({opacityProperty:true,visibilityProperty:true}))continue
      const {x,y,width,height}=node.getBoundingClientRect()
      const top=document.elementFromPoint(x+width/2,y+height/2)
      if(!top||!node.contains(top)||width<4||height<4)continue
      zones.push([...[x/innerWidth,y/innerHeight,width/innerWidth,height/innerHeight].map(v=>Math.round(v*10000)/100),node.dataset.tip])
    }
    return zones.sort((a,b)=>a[2]*a[3]-b[2]*b[3])
  })
  writeFileSync(join(output,name+'.json'),JSON.stringify(map))
  const doc=await page.evaluate(root=>{
    const local=path=>{
      const asset=new URL(path,location.href)
      if(asset.origin===location.origin&&asset.pathname.startsWith('/bureau/'))
        return new URL(asset.pathname.slice(8),root).href
      return asset.href
    }
    const clone=document.implementation.createHTMLDocument().importNode(document.documentElement,true)
    clone.querySelectorAll('script,meta[http-equiv]').forEach(n=>n.remove())
    clone.querySelectorAll('link[href]').forEach(link=>link.href=local(link.getAttribute('href')))
    clone.querySelectorAll('img[src]').forEach(img=>img.src=local(img.getAttribute('src')))
    for(const selector of ['input','textarea','select']){
      const original=document.querySelectorAll(selector)
      clone.querySelectorAll(selector).forEach((el,i)=>{
        const src=original[i]
        if(src.type==='password')el.removeAttribute('value')
        else if(el.tagName==='TEXTAREA')el.textContent=src.value
        else if(el.tagName==='SELECT'){
          Array.from(el.options).forEach((opt,n)=>opt.toggleAttribute('selected',n===src.selectedIndex))
        }else{el.setAttribute('value',src.value);el.toggleAttribute('checked',src.checked)}
      })
    }
    const live=Array.from(document.documentElement.querySelectorAll('*')).filter(n=>!n.matches('script,meta[http-equiv]'))
    clone.querySelectorAll('*').forEach((el,i)=>{
      const source=live[i]
      if(source?.scrollTop)el.dataset.auditScroll=String(source.scrollTop)
      if(source?.scrollLeft)el.dataset.auditLeft=String(source.scrollLeft)
    })
    const script=document.createElement('script')
    script.textContent=`addEventListener('load',async()=>{
      await document.fonts.ready
      document.querySelectorAll('dialog[open]').forEach(el=>{el.removeAttribute('open');el.showModal()})
      document.querySelectorAll('[data-audit-scroll]').forEach(el=>el.scrollTop=Number(el.dataset.auditScroll))
      document.querySelectorAll('[data-audit-left]').forEach(el=>el.scrollLeft=Number(el.dataset.auditLeft))
    })`
    clone.querySelector('body').append(script)
    return '<!doctype html>\n'+clone.outerHTML
  },new URL('../renderer/',import.meta.url).href)
  writeFileSync(join(output,name+'.html'),doc)
}
