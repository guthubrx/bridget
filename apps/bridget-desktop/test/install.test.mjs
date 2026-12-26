import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Store } from '../main/store.mjs'
import { Workspace } from '../main/workspace.mjs'
import { exclusive } from '../main/network.mjs'
import { identify,assemble,definition,prepare,saveProfile,saveRelease,inspect } from '../scripts/install.mjs'
import { stations } from './stations.mjs'
import { startStation } from '../main/server.mjs'

const tmp=t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'paquet-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
test('sauvegarde à l’arrêt, contrôle des pièces et relecture depuis un profil distinct',async t=>{
  const root=tmp(t),dir=join(root,'origine'),copy=join(root,'retour')
  mkdirSync(dir,{mode:0o700})
  const s=new Store(join(dir,'desktop.db'))
  const p=s.project(root)
  const f=s.newThread(s.agent(p.id,{name:'Atelier',kind:'local'}).id)
  const w=new Workspace(s,join(dir,'pieces'))
  const item=await w.saveBytes(p,'controle.txt',Buffer.from('preuve'))
  s.draft(f.id,0,{text:'conserver',files:[item]})
  s.close()
  const release=exclusive(dir)
  try{assert.throws(()=>saveProfile(dir,copy),/déjà actif/)}finally{release()}
  assert.equal(saveProfile(dir,copy).sauvegarde,copy)
  assert.equal(lstatSync(copy).mode&0o077,0)
  assert.throws(()=>saveProfile(dir,copy),/déjà utilisée/)
  const check=new Store(join(copy,'desktop.db'))
  try{
    assert.equal(check.thread(f.id).draft.text,'conserver')
    assert.equal(readFileSync(join(copy,'pieces',item.id),'utf8'),'preuve')
  }finally{check.close()}
  if(process.platform==='darwin'){
    const clone=join(root,'clone')
    saveProfile(dir,clone,{requireClone:true})
    assert.equal(readFileSync(join(clone,'pieces',item.id),'utf8'),'preuve')
  }
  const other=join(root,'essai')
  symlinkSync(join(dir,'desktop.db'),join(dir,'pieces','raccourci'))
  assert.throws(()=>saveProfile(dir,other),/lien symbolique/)
  if(process.platform==='darwin')assert.throws(()=>saveProfile(dir,other,{requireClone:true}),/lien symbolique/)
  assert.equal(existsSync(other),false)
})
test('la sauvegarde de mise à jour tourne sur deux versions après contrôle du nouveau profil',
  {skip:process.platform!=='darwin'},t=>{
    const root=tmp(t),profile=join(root,'origine'),backups=join(root,'retours'),app=join(root,'Bureau.app'),service=join(root,'service.plist')
    for(const dir of [profile,backups,app])mkdirSync(dir,{mode:0o700})
    writeFileSync(join(app,'programme'),'version')
    writeFileSync(service,'service')
    const store=new Store(join(profile,'desktop.db'))
    const p=store.project(root)
    const f=store.newThread(store.agent(p.id,{name:'Atelier',kind:'local'}).id)
    store.draft(f.id,0,{text:'conserver',files:[]})
    store.close()
    const first='1.3.5-avant-1.3.6',second='1.3.6-avant-1.3.7',third='1.3.7-avant-1.3.8'
    const save=name=>saveRelease(profile,backups,name,app,service)
    assert.equal(save(first).sauvegardesLocales,1)
    assert.equal(save(second).sauvegardesLocales,2)
    assert.throws(()=>save(second),/déjà utilisée/)
    const legacy=join(backups,'ancienne-sauvegarde')
    mkdirSync(legacy,{mode:0o700})
    assert.throws(()=>save(third),/Plus de deux sauvegardes/)
    rmSync(legacy,{recursive:true})
    const marker=join(backups,first,'.bridget-sauvegarde-version')
    const savedMarker=readFileSync(marker)
    rmSync(marker)
    assert.throws(()=>save(third),/précède la rotation/)
    writeFileSync(marker,savedMarker)
    const unlock=exclusive(profile)
    try{assert.throws(()=>save(third),/déjà actif/)}finally{unlock()}
    assert.equal(existsSync(join(backups,first,'profil','desktop.db')),true)
    assert.equal(existsSync(join(backups,third)),false)
    const installer=fileURLToPath(new URL('../scripts/install.mjs',import.meta.url))
    const result=JSON.parse(execFileSync(process.execPath,[installer,'sauvegarder-version',profile,backups,third,app,service],{encoding:'utf8'}))
    assert.equal(result.sauvegardesLocales,2)
    assert.equal(existsSync(join(backups,first)),false)
    assert.equal(existsSync(join(backups,second,'profil','desktop.db')),true)
    assert.equal(readFileSync(join(result.sauvegarde,'Bridget Desktop.app','programme'),'utf8'),'version')
    assert.equal(readFileSync(join(result.sauvegarde,'service.plist'),'utf8'),'service')
    const check=new Store(join(result.sauvegarde,'profil','desktop.db'))
    try{assert.equal(check.thread(f.id).draft.text,'conserver')}finally{check.close()}
  })
test('la copie libère le profil avant la vérification et conserve la saisie au moment de la prise',async t=>{
  const root=tmp(t),dir=join(root,'origine'),copy=join(root,'retour')
  mkdirSync(dir,{mode:0o700})
  const path=join(dir,'desktop.db'),before=new Store(path)
  const p=before.project(root)
  const f=before.newThread(before.agent(p.id,{name:'Atelier',kind:'local'}).id)
  const work=new Workspace(before,join(dir,'pieces'))
  const file=await work.saveBytes(p,'controle.txt',Buffer.from('preuve'))
  before.draft(f.id,0,{text:'avant',files:[file]})
  before.close()
  let live,unlock
  const resume=()=>{
    assert.equal(existsSync(copy),false)
    unlock=exclusive(dir)
    live=new Store(path)
    live.draft(f.id,1,{text:'pendant',files:[file]})
  }
  try{
    saveProfile(dir,copy,{resume})
    assert.equal(live?.thread(f.id).draft.text,'pendant')
    const saved=new Store(join(copy,'desktop.db'))
    try{assert.equal(saved.thread(f.id).draft.text,'avant')}finally{saved.close()}
  }finally{live?.close();unlock?.()}
  const failed=join(root,'incomplet')
  rmSync(join(dir,'pieces',file.id))
  let back=false
  assert.throws(()=>saveProfile(dir,failed,{resume(){back=true}}),/ENOENT|Pièce/)
  assert.ok(back)
  assert.equal(existsSync(failed),false)
  assert.ok(existsSync(copy))
})
test('préparer un poste sans fenêtre exige le bon certificat et préserve le service installé',async t=>{
  const root=tmp(t),target=join(root,'version')
  const [a,b]=await stations(t)
  const trust=join(root,'public')
  const service=join(root,'service.plist')
  mkdirSync(trust,{mode:0o700})
  const who=identify(b.dir,b.id)
  copyFileSync(who.path,join(trust,b.id+'.pem'))
  const config={...a.config,initial:b.id,portal:{origin:'https://test.example',port:9365,requireSSO:false}}
  const release=assemble(target,process.execPath)
  assert.equal(release.version,JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version)
  for(const name of ['test','.git','node_modules','desktop.db','pairs','poste.json'])
    assert.equal(existsSync(join(target,'app',name)),false)
  assert.ok(existsSync(join(target,'app/scripts/install.mjs')))
  assert.throws(()=>prepare(a.dir,config,trust,service,target),/Identification/)
  config.portal.requireSSO=true
  assert.throws(()=>prepare(a.dir,{...config,measurements:'inconnu'},trust,service,target),/poste de mesure/)
  assert.throws(()=>prepare(a.dir,{...config,portal:undefined,tools:true},trust,service,target),/connexion centralisée/)
  config.measurements=b.id
  assert.throws(()=>prepare(a.dir,config,trust,service,target),/certificat/)
  config.peers[0].fingerprint=who.empreinte
  delete config.portal
  const outside=a.dir+'.retraits'
  t.after(()=>rmSync(outside,{recursive:true,force:true}))
  const result=prepare(a.dir,config,trust,service,target)
  assert.equal(result.poste,a.id)
  assert.equal(lstatSync(service).mode&0o077,0)
  if(process.platform==='darwin')execFileSync('/usr/bin/plutil',['-lint',service])
  assert.throws(()=>prepare(a.dir,config,trust,service,target),/déjà utilisée/)
  assert.equal(lstatSync(outside).mode&0o777,0o700)
  a.station=await startStation({dir:a.dir})
  const status=await inspect(a.dir)
  assert.equal(status.version,release.version)
  assert.equal(status.ecoute,true)
  assert.equal(status.occupe,false)
  await b.open()
  const id=randomUUID()
  const p=a.store.project(a.dir),dest=b.store.project(b.dir)
  const agent=a.store.agent(p.id,{kind:'local',name:'Mobilité'})
  a.store.newThread(agent.id,'Avant la copie')
  await a.close()
  const before=join(root,'avant')
  saveProfile(a.dir,before)
  a.station=await startStation({dir:a.dir})
  const plan={id,agent:agent.id,generation:0,station:b.id,destination:dest.id}
  await a.call('prepareTransfer',plan)
  await a.call('commitTransfer',plan)
  assert.equal((await b.call('transferInfo',{agent:agent.id})).custody,'active')
  await a.close()
  const backup=join(root,'sauvegarde')
  saveProfile(a.dir,backup)
  assert.ok(existsSync(join(backup,'retraits',id)))
  assert.ok(!existsSync(join(before,'retraits',id)))
  // Une ancienne copie complète du profil ne contient pas la preuve du retrait.
  // Le registre à côté du profil doit tout de même bloquer son démarrage.
  const newer=join(root,'après')
  renameSync(a.dir,newer)
  renameSync(before,a.dir)
  await assert.rejects(startStation({dir:a.dir}),/sauvegarde précède/)
  assert.equal((await b.call('transferInfo',{agent:agent.id})).custody,'active')
  rmSync(outside,{recursive:true})
  await assert.rejects(startStation({dir:a.dir}),/registre/)
  assert.throws(()=>saveProfile(a.dir,join(root,'autre')),/registre/)
})
test('les chemins du gestionnaire de services sont protégés sans interpréteur de commandes',()=>{
  const entry='/Users/nom & test/Bridget Desktop/serveur.mjs'
  const mac=definition('darwin','/usr/bin/node',entry,'/profil')
  assert.match(mac,/nom &amp; test/)
  assert.doesNotMatch(mac,/bin\/sh/)
  const linux=definition('linux','/usr/bin/node',entry,'/100% $HOME')
  assert.ok(linux.includes('"/100%% $$HOME"'))
  assert.match(linux,/UMask=0077/)
  assert.match(linux,/KillMode=mixed\nSendSIGKILL=no\nTimeoutStopSec=150\n/)
  assert.throws(()=>definition('linux','/bin/node','/tmp/app\nExecStart=autre','/tmp'),/Chemin/)
})

test('le service qui répond à la fenêtre et aux autres postes garde la priorité standard du Mac',()=>{
  const text=definition('darwin','/usr/bin/node','/app/serveur.mjs','/profil')
  assert.match(text,/<key>ProcessType<\/key><string>Standard<\/string>/)
  assert.doesNotMatch(text,/Background|Interactive|<key>Nice<\/key>/)
})
