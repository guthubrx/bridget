// Parcours identique sur le portail et dans le paquet natif signé.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdirSync,writeFileSync,readFileSync } from 'node:fs'
import { join } from 'node:path'

export async function witness(){
  const attempts=[]
  const server=createServer((request,response)=>{attempts.push(request.url);response.end('Accès inattendu')})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return {url:'http://127.0.0.1:'+server.address().port,attempts,close(){server.closeAllConnections();server.close()}}
}
export function prepareCode(s,dir,url){
  const root=join(dir,'atelier')
  mkdirSync(root)
  const file=join(root,'bilan.js')
  writeFileSync(file,'// Avant\nconst postes = 3\nconst essais = 7\n')
  writeFileSync(join(root,'plan.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'))
  writeFileSync(join(root,'galerie.html'),'<strong>Images</strong><script>document.body.dataset.actif="oui"</script>'+' '.repeat(850000))
  const project=s.project(root)
  const agent=s.agent(project.id,{kind:'local',name:'Édition'})
  const f=s.newThread(agent.id,'Relire le bilan')
  s.message(f.id,'assistant',[
    'Voici la valeur à vérifier dans ' + String.fromCharCode(96) + 'bilan.js:2' + String.fromCharCode(96) + '.',
    '[Plan](plan.png) [Galerie](galerie.html)',
    '~~~mermaid','flowchart LR','  A[Entrée] --> B[Sortie]','~~~',
    '~~~html',
    '<button>Vérifier</button><output></output><script>',
    'document.querySelector("button").onclick = async function(){',
    'const checks=[];function check(fn){try{checks.push(fn()?"oui":"non")}catch{checks.push("non")}}',
    'check(()=>window.desktop||window.require||window.process);check(()=>parent.document.body);',
    'check(()=>document.cookie);check(()=>localStorage.length>=0);check(()=>window.RTCPeerConnection);',
    'try{await fetch("'+url+'/contact");checks.push("oui")}catch{checks.push("non")}',
    'parent.postMessage({name:"writeCode",params:{}},"*");',
    'document.querySelector("output").textContent=checks.join(",");',
    '};</script><button onclick="location.href=\''+url+'/navigation\'">Quitter</button>',
    '~~~'
  ].join('\n').replaceAll('~~~',String.fromCharCode(96).repeat(3)))
  s.setPref('launch',{time:Date.now()})
  s.setPref('view',{thread:f.id,project:project.id})
  return {file,f,project,agent}
}
export const tool=(page,id)=>page.locator('.tile.focused .codeReader [data-id="'+id+'"]').first().click()
export const closeCode=page=>page.click('.tile.focused .tileTab.selected [data-act=tileClose]')
export async function visitCode(page,{file},witness){
  const current=page.url()
  await page.fill('#msg','Gardons le premier essai.')
  await page.click('[data-act=sourcePath]')
  await page.waitForSelector('[data-num="2"].picked')
  await page.locator('[data-num="3"] button').click({modifiers:['Shift']})
  await tool(page,'cite')
  await page.waitForFunction(()=>document.querySelector('#msg').value.includes('const essais = 7'))
  const draft=await page.inputValue('#msg')
  assert.match(draft,/Gardons le premier essai\./)
  assert.match(draft,/bilan.js · lignes 2 à 3 · [a-f0-9]{10}/)
  await page.click('[data-act=sourcePath]')
  await tool(page,'edit')
  const edit=page.locator('.codeWork textarea')
  const proposal='const postes = 4\n'
  await edit.fill(proposal)
  await closeCode(page)
  await page.waitForFunction(()=>document.querySelector('#toast').innerText.includes('Enregistrez le fichier'))
  assert.equal(await edit.inputValue(),proposal)
  writeFileSync(file,'const postes = 2\n')
  await tool(page,'save')
  await page.waitForSelector('.codeWarn')
  assert.match(await page.innerText('.codeChanges'),/const postes = 2/)
  assert.match(await page.innerText('.codeChanges'),/const postes = 4/)
  assert.equal(readFileSync(file,'utf8'),'const postes = 2\n')
  await tool(page,'rebase')
  await page.getByRole('button',{name:'Reprendre',exact:true}).last().click()
  assert.equal(await edit.inputValue(),proposal)
  await tool(page,'save')
  await page.waitForSelector('.codeList')
  assert.equal(readFileSync(file,'utf8'),proposal)
  await closeCode(page)
  const plan=page.locator('button.sourcePath[data-id="plan.png"]')
  await plan.hover()
  await page.waitForSelector('.filePeek img')
  await plan.focus()
  await page.keyboard.press('Tab')
  await page.waitForSelector('.filePeek iframe[sandbox=""]')
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.id),'galerie.html')
  await plan.click()
  await page.waitForSelector('.imageView img')
  assert.equal(await page.locator('.filePeek').count(),0)
  await page.click('button.sourcePath[data-id="galerie.html"]')
  const html=page.frameLocator('.renderArea iframe')
  await html.locator('strong').waitFor()
  assert.equal(await html.locator('body').getAttribute('data-actif'),null)
  assert.equal(await page.locator('.tileDocument').count(),1)
  await tool(page,'activate')
  await html.locator('body[data-actif=oui]').waitFor()
  await closeCode(page)
  await page.waitForSelector('.imageView img')
  await closeCode(page)
  await page.click('[data-render=mermaid]')
  const diagram=page.frameLocator('iframe[title="Diagramme"]')
  await diagram.locator('svg').waitFor()
  assert.equal(await diagram.locator('a, foreignObject, svg script').count(),0)
  await closeCode(page)
  await page.click('[data-render=html]')
  assert.equal(await page.locator('.renderArea iframe').count(),0)
  await tool(page,'activate')
  const frame=page.frameLocator('iframe[title="Aperçu HTML"]')
  await frame.getByRole('button',{name:'Vérifier'}).click()
  await frame.locator('output:not(:empty)').waitFor()
  assert.equal(await frame.locator('output').innerText(),'non,non,non,non,non,non')
  await frame.getByRole('button',{name:'Quitter'}).click({noWaitAfter:true})
  await tool(page,'source')
  await page.waitForSelector('.renderArea pre')
  assert.equal(await page.locator('.renderArea iframe').count(),0)
  assert.equal(page.url(),current)
  assert.deepEqual(witness.attempts,[])
  assert.equal(await page.inputValue('#msg'),draft)
  assert.equal(readFileSync(file,'utf8'),proposal)
  await closeCode(page)
}
