import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { homedir } from 'node:os'
import assert from 'node:assert/strict'

// Aucune clef d'accès ni configuration de l'utilisateur dans les essais.
export function isolated(dir) {
  assert.match(realpathSync(dir),/^\/private\/tmp\/(?:bd|desktop)-[a-zA-Z0-9]+$/)
  const env={HOME:dir,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',BRIDGET_HOME:join(dir,'.cache','bridget-core'),LANG:'fr_FR.UTF-8'}
  mkdirSync(env.BRIDGET_HOME,{recursive:true,mode:0o700})
  const bin=process.env.BRIDGET_TEST_CLI||join(homedir(),'.local/bin/bridget')
  const children=[]
  function start(cmd,args) {
    const child=spawn(cmd,args,{cwd:dir,env,stdio:'pipe'})
    child.stderr.setEncoding('utf8')
    child.diagnostic=''
    child.stderr.on('data',s=>{child.diagnostic=(child.diagnostic+s).slice(-600)})
    child.stdin.on('error',()=>{})
    children.push(child)
    return child
  }
  async function ready(){
    assert.ok(existsSync(bin),'Indiquez le binaire du daemon avec BRIDGET_TEST_CLI.')
    const sock=join(env.BRIDGET_HOME,'bridget.sock')
    assert.ok(!existsSync(sock),'Le dossier du test doit être vide.')
    const daemon=start(bin,['daemon'])
    for(let i=0;i<200 && !existsSync(sock);i++){
      if(daemon.exitCode!==null)throw Error('Démarrage du daemon isolé impossible. '+daemon.diagnostic)
      await delay(25)
    }
    assert.ok(existsSync(sock),daemon.diagnostic)
  }
  // Jamais la console persistante du poste. La console du test choisit son
  // propre port et partage uniquement le dossier du démon fictif.
  async function settings(){
    const child=start(bin,['ui','--no-open','--port','0'])
    const lines=createInterface({input:child.stdout})
    const [line]=await once(lines,'line',{signal:AbortSignal.timeout(5000)})
    const address=line.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]+$/)?.[0]
    assert.ok(address,'Console de test indisponible')
    const {origin}=new URL(address)
    const login=await fetch(address,{redirect:'manual',signal:AbortSignal.timeout(3000)})
    assert.equal(login.status,303)
    const cookie=login.headers.get('set-cookie')?.split(';')[0]
    const token=login.headers.get('location')?.split('#bt=')[1]
    assert.ok(cookie&&token,'Session de test indisponible')
    return async body=>{
      const response=await fetch(origin+'/api/settings/instance',{method:'POST',redirect:'error',
        signal:AbortSignal.timeout(5000),body:JSON.stringify(body),
        headers:{origin,cookie,'x-bridget-token':token,'content-type':'application/json'}})
      const result=await response.json()
      if(!response.ok)throw Object.assign(Error('Réglage refusé'),{refusal:result.message})
      return result
    }
  }
  async function closeChildren(){
    for(const proc of children.reverse()){
      if(!proc.pid||proc.exitCode!==null||proc.signalCode!==null)continue
      const ps=execFileSync('/bin/ps',['aux'],{encoding:'utf8',maxBuffer:24*1024*1024})
      const row=ps.split('\n').find(line=>Number(line.trim().split(/\s+/)[1])===proc.pid)
      if(!row)continue
      if(/Firefox/i.test(row)||!row.includes(proc.spawnfile))throw Error('Processus de test inattendu.')
      const done=once(proc,'exit')
      proc.kill('SIGTERM')
      await Promise.all([done,delay(3000)])
      assert.ok(proc.exitCode!==null||proc.signalCode!==null)
    }
  }
  return {bin,env,start,ready,settings,closeChildren}
}
