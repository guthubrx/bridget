// Le navigateur utilise la console du dépôt et un graphe fictif. Il n'ouvre
// aucune connexion à un maître et ne crée aucune demande d'intervention.
import { strict as assert } from 'node:assert'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const asset=file=>fileURLToPath(new URL('../../../crates/bridget-daemon/assets/console/'+file,import.meta.url))
const logo=fileURLToPath(new URL('../../../assets/branding/bridget-logo.svg',import.meta.url))

export async function checkDeliveryDisplay(browser) {
  const page=await browser.newPage({viewport:{width:1180,height:710},locale:'fr-FR',serviceWorkers:'block'})
  try{
    const html=(await readFile(asset('index.html'),'utf8')).replace('<script type="module" src="./assets/app.js"></script>','')
    await page.route('**/*',route=>{
      const url=new URL(route.request().url())
      if(url.origin!=='https://console.test')return route.abort()
      if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:html})
      if(url.pathname==='/assets/bridget-logo.svg')return route.fulfill({path:logo})
      if(!/^\/(?:assets\/(?:views\/)?|vendor\/)[a-zA-Z0-9._-]+\.(?:js|css)$/.test(url.pathname))return route.abort()
      return route.fulfill({path:asset(url.pathname.slice(1).replace(/^assets\//,''))})
    })
    await page.goto('https://console.test/')
    const render=async mode=>page.evaluate(async mode=>{
      const {renderActivityView}=await import('/assets/views/activity.js')
      const delivery={state:'mission_pending',dispatch_refusal:{code:'permission_not_inherited',message:'Le tour a changé. <b>Essai</b>'}}
      const step={step_id:'Dessins',state:'running',depends_on:[],started_at:110,engine:'codex',task_id:'demo',task_prompt_excerpt:'Examiner les dessins.'}
      if(mode==='simple'||mode==='historique')step.delivery=delivery
      if(mode==='confirmation')step.delivery={state:'mission_pending',awaiting_confirmation:true}
      if(mode==='lot'){
        delete step.task_id
        step.map={items:[{index:0,item:'Lyon',state:'running',delivery},{index:1,item:'Paris',state:'completed'}]}
      }
      const graph={title:'Étude',graph_id:'graph-362',state:'running',steps:[step],created_at:100,topological_order:['Dessins'],
        pending_deliveries:mode==='actif'?0:1,pending_confirmations:mode==='confirmation'?1:0,timeline:[{kind:'step_started',step_id:'Dessins',ts:110,label:'Réservation'}]}
      const isolated=mode.startsWith('tache')
      const detail=isolated?{kind:'task',task:{state:mode==='tacheActive'?'working':'mission_pending',awaiting_confirmation:mode==='tacheEnvoyee',task_id:'essai',child_agent_id:'dessinateur',is_active:true,created_at:100}}:{kind:'graph',graph}
      renderActivityView({data:{items:[],now:220,summary:{active_graphs:1,active_tasks:1,total_active:2}},railOpen:false,detail,selectedStepId:'Dessins',selectedId:graph.graph_id,selectedKind:detail.kind,replay:{enabled:mode==='historique',index:0}})
      const root=document.querySelector('#accountsRoot')
      return {intervention:!!root.querySelector('#actSteerSendBtn'),text:root.innerText,lot:[...root.querySelectorAll('.map-chip')].map(e=>e.innerText),bold:!!root.querySelector('.insp-box b'),overflow:document.documentElement.scrollWidth>innerWidth}
    },mode)
    for(const mode of ['simple','lot','historique','confirmation','actif','tache','tacheEnvoyee','tacheActive']){
      const view=await render(mode)
      assert.equal(view.intervention,mode==='actif'||mode==='tacheActive',mode)
      assert.equal(view.overflow,false,mode)
      assert.equal(/remise en attente/i.test(view.text),['simple','lot','tache'].includes(mode),mode)
      assert.equal(/Confirmation en attente/i.test(view.text),['confirmation','tacheEnvoyee'].includes(mode),mode)
      if(mode==='confirmation'){
        assert.doesNotMatch(view.text,/consigne est partie/i)
        assert.match(view.text,/La remise n’est pas encore confirmée/)
      }
      if(mode==='simple'){
        assert.match(view.text,/Le tour a changé/)
        assert.equal(view.bold,false)
      }
      if(mode==='lot'){
        assert.match(view.lot[0],/Lyon.*Remise en attente/)
        assert.doesNotMatch(view.lot[1],/attente/)
      }
    }
  }finally{await page.close()}
}
