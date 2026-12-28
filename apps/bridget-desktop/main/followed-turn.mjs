// Seul l'adaptateur du poste source peut interrompre une réponse suivie.
// Une lecture d'historique ne fournit aucune autorité de commande. Le chemin,
// le serveur, le fil et le tour ne sont jamais choisis par une page distante.
import { constants,realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute,join } from 'node:path'
import { homedir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { once } from 'node:events'
import WebSocket from './vendor/ws/wrapper.mjs'
import { ownsConversationSocket } from './browser-ports.mjs'
import { requireThat } from './validation.mjs'
import { Reader } from './archive.mjs'
import { localHost,enabled,projectRoots } from './bridge.mjs'

const source=join(homedir(),'.t3/userdata')
const missing='Le poste ne confirme plus la réponse en cours. Actualisez le fil. Aucune commande transmise.'
const interrupted='Arrêt à vérifier dans le fil. La liaison a été interrompue après la demande. Aucun nouvel envoi.'
const proof=(f,link,run)=>createHash('sha256').update(JSON.stringify(
  [f.id,f.target,f.project,link.address,link.root,link.common,link.originRoot,link.remote,run,...(link.sourceProof||[])])).digest('hex')
const inProgress=new Set(['running','starting','preparing','waiting'])

// Une seule lecture indexée par fil. Un tour hérité, un autre projet ou
// une demande en file ne doivent jamais rendre le bouton actif.
export function followedTurn(archive,f,previous){
  if(!archive?.source||f.archived||f.agent!==f.target||archive.s.pref('synchronisation:t3')!=='on')return null
  const link=archive.s.one(`SELECT o.remote,o.address,o.originRoot,p.root,p.common FROM origins o
    JOIN agents a ON a.id=? AND a.kind='contact' AND a.address=o.address
    JOIN projects p ON p.id=a.project
    WHERE o.source='t3' AND o.thread=? AND a.project=?`,f.agent,f.id,f.project)
  if(!link)return null
  let reader
  try{
    reader=new Reader(archive.source)
    const thread=link.remote
    const [row]=reader.rows({ids:[thread]})
    if(row?.workspace_root!==link.originRoot||!isAbsolute(link.originRoot))return null
    // L'import garde le chemin d'origine mais Workspace.project enregistre
    // sa cible réelle. Un lien déplacé depuis l'import invalide la commande.
    let project=f.project
    if(link.originRoot!==link.root&&realpathSync.native(link.originRoot)!==link.root){
      // Un agent peut être classé dans un autre dépôt que son fil. Exiger
      // le dossier importé exact, déjà ouvert, et le même groupe confirmé.
      const owner=archive.s.desktopThreadProject(f)
      const source=archive.s.one('SELECT id FROM projects WHERE root=?',link.originRoot)
      if(!owner||owner.thread_id!==thread||owner.address!==link.address||!source||
        realpathSync.native(link.originRoot)!==link.originRoot||!archive.confirmsProject(owner))return null
      const p=archive.s.must('projects',source.id)
      if(!enabled(archive.s,p,'bridget')||!enabled(archive.s,archive.s.must('projects',f.project),'bridget'))return null
      project=p.id
      link.sourceProof=[p.id,p.identity,p.common,owner.group_id,owner.business_project]
    }
    const rows=reader.read(`SELECT run_id,status FROM @pruns
      WHERE thread_id=? AND completed_at IS NULL AND status IN ('queued','preparing','starting','running','waiting') AND status<>'queued'
      ORDER BY ordinal DESC LIMIT 2`,thread)
    if(rows.length>1)return null
    const run=rows[0]?.run_id
    const prior=previous&&reader.read(`SELECT status,completed_at,
      NOT EXISTS(SELECT 1 FROM @pruns n WHERE n.thread_id=r.thread_id AND n.run_id<>r.run_id
        AND n.ordinal>=r.ordinal AND n.status<>'queued') AS latest
      FROM @pruns r WHERE thread_id=? AND run_id=?`,thread,previous)[0]
    return {thread,address:link.address,root:link.originRoot,project,run,id:run?proof(f,link,run):null,
      latest:prior?.latest===1,stopRequested:!!previous&&archive.s.pref('stop:'+f.id)?.id===proof(f,link,previous),
      previous:prior?.completed_at?prior.status:inProgress.has(prior?.status)?'working':null}
  }catch{return null}
  finally{reader?.close()}
}

export async function verifyFollowed({bridge,archive,store},f,expected){
  const valid=()=>followedTurn(archive,store.getThread(f.id))
  const live=valid()
  requireThat(expected&&live?.id===expected,missing)
  const project=store.must('projects',live.project)
  requireThat(enabled(store,project,'bridget'),missing)
  const [[address],agents]=await Promise.all([archive.identify([live.thread]),bridge.directory(project,true,0)])
  const agent=agents.find(a=>a.address===address)
  requireThat(enabled(store,store.must('projects',f.project),'bridget')&&address===live.address&&agent?.transport==='t3code'&&agent.host===localHost&&
    agent.projectHost===localHost&&projectRoots(project).includes(agent.root)&&!agent.external&&
    ['connected','busy'].includes(agent.state)&&valid()?.id===expected,missing)
  return live
}

async function privateRecord(file){
  const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=await fd.stat()
    requireThat(stat.isFile()&&stat.uid===process.getuid()&&!(stat.mode&0o077)&&stat.size<=16384,missing)
    return JSON.parse(await fd.readFile('utf8'))
  }finally{await fd.close()}
}

async function sourceSocket(){
  const {pid,port,host}=await privateRecord(join(source,'server-runtime.json'))
  requireThat(['localhost','127.0.0.1'].includes(host)&&Number.isSafeInteger(pid)&&pid>1&&
    Number.isInteger(port)&&port>0&&port<=65535,missing)
  const socket=connect({host:'127.0.0.1',port})
  socket.on('error',()=>{})
  socket.setTimeout(8000,()=>socket.destroy())
  try{
    await once(socket,'connect',{signal:AbortSignal.timeout(3500)})
    requireThat(await ownsConversationSocket(pid,port,socket.localPort),missing)
    // Session de l'adaptateur Bridget déjà installé. Ni création ni renouvellement.
    const {token}=await privateRecord(join(homedir(),'.cache/bridget-core/t3code/token.json'))
    requireThat(!socket.destroyed&&typeof token==='string'&&token.length>0,missing)
    const ws=new WebSocket('ws://127.0.0.1:'+port+'/ws?orchestrationProtocol=2',{
      createConnection:()=>socket,headers:{authorization:'Bearer '+token},
      handshakeTimeout:5000,followRedirects:false,maxPayload:4*1024*1024,perMessageDeflate:false})
    ws.on('error',()=>{})
    await once(ws,'open',{signal:AbortSignal.timeout(6000)})
    socket.setTimeout(0)
    return ws
  }catch{socket.destroy();throw Error(missing)}
}

// Une seule opération possible. Le reçu de commande ne vaut jamais confirmation
// de la fin du travail. Le suivi ordinaire de la source fournit cette preuve.
export function interruptRequest(ws,live,claim){
  return new Promise((resolve,reject)=>{
    const id=randomUUID()
    const command={type:'run.interrupt',commandId:id,threadId:live.thread,runId:live.run,holdQueue:true}
    const timer=setTimeout(()=>finish(false),10000)
    function finish(ok,error){
      clearTimeout(timer)
      ws.off('message',read)
      ws.off('close',lost)
      ws.off('error',lost)
      if(ok)resolve()
      else reject(error||Error(interrupted))
    }
    const lost=()=>finish(false)
    function read(data){
      let response
      try{response=JSON.parse(data.toString())}catch{return finish(false)}
      for(const row of Array.isArray(response)?response:[response]){
        if(row?._tag==='Exit'&&row.requestId===id)
          return finish(row.exit?._tag==='Success'&&Number.isSafeInteger(row.exit.value?.sequence))
      }
    }
    ws.on('message',read)
    ws.once('close',lost)
    ws.once('error',lost)
    try{
      claim(id)
      ws.send(JSON.stringify({_tag:'Request',id,tag:'orchestration.dispatchCommand',payload:command,headers:[]}))
    }catch(error){finish(false,error)}
  })
}

export async function stopFollowed(actions,thread,expected,openSession=sourceSocket,reserve){
  const {store,archive,emit}=actions
  const f=store.getThread(thread)
  requireThat(openSession!==sourceSocket||archive.source===join(source,'statev2.sqlite'),missing)
  const live=await verifyFollowed(actions,f,expected)
  const key='stop:'+thread
  const check=()=>{
    requireThat(store.pref(key)?.id!==expected,'Arrêt déjà demandé. Vérifiez la fin de la réponse.')
    requireThat(enabled(store,store.must('projects',f.project),'bridget')&&followedTurn(archive,store.getThread(thread))?.id===expected,missing)
  }
  check()
  let ws,emitted=false,issued
  try{
    ws=await openSession().catch(()=>{throw Error('Le poste ne peut pas vérifier sa liaison avec le fil. Aucun arrêt transmis.')})
    await interruptRequest(ws,live,command=>{
      check()
      const priority=reserve?.()
      store.setPref(key,{id:expected,command,...(priority?{priority}:{})})
      issued=command
      emitted=true
      emit({type:'text',thread})
    })
    if(reserve)store.transaction(()=>{
      const proof=store.pref(key)
      requireThat(proof.command===issued&&proof.id===expected,missing)
      reserve()
      store.setPref(key,{...proof,confirmed:true})
      store.waiting.mark(proof.priority.id,'held')
    })
    return {requested:true}
  }catch(error){
    if(emitted)throw Error(interrupted)
    throw error
  }finally{ws?.terminate()}
}
