import { join } from 'node:path'
import { lstatSync,readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { BrowserHub } from './browser.mjs'
import { allowPilots } from './browser-agent.mjs'
import { connectPeers } from './peers.mjs'
import { exclusive } from './network.mjs'
import { requireThat } from './validation.mjs'

// Le poste de calcul n'ouvre ni base de conversations ni portail local.
export async function present({dir,config,pilot=false}){
  const release=exclusive(dir)
  const {id}=config
  const apps=new BrowserHub({id,roots:()=>config.projects||[],banned:config.banned||[]})
  let mesh,driver
  async function close(){
    driver?.close()
    await apps.close()
    await mesh?.close()
    release()
  }
  try{
    mesh=await connectPeers({dir,config:{...config,presentationOnly:true},
      receive:(q,d)=>{requireThat(!q.station&&q.name==='browser','Action non autorisée.');return apps.handle(q.params,d)},
      pilot:(actor,q)=>apps.pilot(actor,q)})
    if(pilot)driver=await allowPilots({id,navigation:apps,mesh})
    return {mesh,close}
  }catch(error){await close();throw error}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const dir=process.argv[2]
  const file=join(dir,'poste.json')
  for(const entry of [dir,file]){
    const st=lstatSync(entry)
    requireThat(!st.isSymbolicLink()&&st.uid===process.getuid()&&!(st.mode&0o077),'Le profil de présentation doit rester privé.')
  }
  const station=await present({dir,config:JSON.parse(readFileSync(file)),pilot:true})
  const stop=async()=>{await station.close();process.exitCode=0}
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
}
