import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserPorts,Forward } from '../main/browser-ports.mjs'
import { SharedPage } from '../main/browser-shared.mjs'
import { witness } from './browser-application.mjs'

const dir=mkdtempSync(join(tmpdir(),'exemple-br-'))
const app=await witness(dir)
let shared,local
try{
  const catalog=new BrowserPorts(()=>[{root:dir,name:'Test'}])
  const target=(await catalog.list()).find(r=>r.port===app.port)
  assert.ok(target)
  local=new Forward(await catalog.resolve(target.id))
  shared=new SharedPage({local})
  const first=await shared.open('/')
  assert.ok(first.frame.length>100)
  const {page}=shared
  await page.waitForFunction(()=>document.querySelector('#stat')?.textContent==='12 livraisons en cours',null,{timeout:8500})
  await page.waitForFunction(()=>document.querySelector('#info')?.textContent==='Données à jour',null,{timeout:6500})
  const actor=randomUUID()
  const {epoch,command}=await shared.change({epoch:first.epoch,agent:actor})
  const read=await shared.perform(actor,{epoch,command,serial:1,kind:'read'})
  const point=read.find(item=>item.name==='Vérifier')
  assert.ok(point)
  await shared.perform(actor,{epoch,command,serial:2,kind:'click',...point})
  await page.getByText('Confirmé 1').waitFor()
  const human=await shared.change({epoch,agent:null})
  await assert.rejects(shared.perform(actor,{epoch,command,serial:3,kind:'click',...point}))
  await shared.perform(null,{epoch:human.epoch,serial:1,kind:'click',...point})
  await page.getByText('Confirmé 2').waitFor()
  await page.locator('input').focus()
  await shared.perform(null,{epoch:human.epoch,serial:2,kind:'text',text:'une recherche'})
  assert.equal(await page.locator('input').inputValue(),'une recherche')
  assert.ok(shared.state().errors.some(item=>item.includes('Repère manquant')))
  assert.ok(!JSON.stringify(shared.state().errors).includes('factice'))
  // Un composant de connexion hébergé dans un cadre a un focus distinct.
  await page.evaluate(()=>{
    const frame=document.createElement('iframe')
    frame.srcdoc='<input type="password" placeholder="Code">'
    document.body.append(frame)
  })
  const form=page.frameLocator('iframe').locator('input')
  await form.focus()
  await shared.perform(null,{epoch:human.epoch,serial:3,kind:'text',text:'humain'})
  assert.equal(await form.inputValue(),'humain')
  const blocked=await shared.change({epoch:human.epoch,agent:actor})
  await assert.rejects(shared.perform(actor,{epoch:blocked.epoch,command:blocked.command,serial:1,kind:'text',text:'interdit'}),/privée/)
  assert.equal(await form.inputValue(),'humain')
  await shared.change({epoch:blocked.epoch,agent:null})
  await page.evaluate(()=>document.querySelector('iframe').remove())
  for(const field of ['password','cc-csc','one-time-code']){
    await page.evaluate(field=>{
      const host=document.createElement('section')
      host.id='composant'
      document.body.append(host)
      const outer=host.attachShadow({mode:'open'})
      const inner=outer.appendChild(document.createElement('div')).attachShadow({mode:'closed'})
      const secret=inner.appendChild(document.createElement('input'))
      if(field==='password')secret.type='password'
      else secret.autocomplete=field
      secret.focus()
      window.entered=()=>secret.value
    },field)
    const grant=await shared.change({epoch:shared.state().epoch,agent:actor})
    await assert.rejects(shared.perform(actor,{epoch:grant.epoch,command:grant.command,serial:1,kind:'text',text:'bloqué'}),/privée/)
    assert.equal(await page.evaluate(()=>window.entered()),'')
    assert.ok(shared.state().blocked)
    const back=await shared.change({epoch:grant.epoch,agent:null})
    await shared.perform(null,{epoch:back.epoch,serial:1,kind:'text',text:'autorisé'})
    assert.equal(await page.evaluate(()=>window.entered()),'autorisé')
    assert.ok(shared.privateInput)
    await page.evaluate(()=>document.querySelector('#composant').remove())
  }
  await page.evaluate(()=>{
    const x=document.createElement('input')
    x.type='password'
    document.body.append(x)
    x.focus()
  })
  const secret='valeur-factice-interdite'
  await shared.perform(null,{epoch:shared.state().epoch,serial:2,kind:'text',text:secret})
  await page.evaluate(value=>console.error(value),secret)
  const again=await shared.change({epoch:shared.state().epoch,agent:actor})
  await assert.rejects(shared.perform(actor,{epoch:again.epoch,command:again.command,serial:1,kind:'read'}),/privée/)
  await assert.rejects(shared.perform(actor,{epoch:again.epoch,command:again.command,serial:2,kind:'text',text:'intrus'}),/privée/)
  assert.equal(await page.locator('[type=password]').inputValue(),secret)
  assert.ok(!JSON.stringify(shared.state().errors).includes(secret))
  assert.deepEqual(app.never,[])
  console.log('Page réelle, modules, WebSocket, images, erreurs, action du pilote, reprise et isolement contrôlés.')
}finally{
  await shared?.close()
  local?.close()
  await app.close()
  rmSync(dir,{recursive:true})
}
