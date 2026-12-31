import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { chmodSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { requireThat,uuid } from './validation.mjs'

// Le navigateur agit par le même service que la fenêtre du Mac : il a les mêmes
// commandes, avec les mêmes confirmations. Seul le terminal reste sur le poste.
// Un pair n'offre aucun deuxième saut.
const remote=new Set([
  'tree','thread','list','findMessages','steps','story','shownImages','publication','resultCatalogue','stepDetail','receipt','inspect','context','piece',
  'inbox','questions','catalogue','directory','subagents','items','knowledge','searchKnowledge','source','suggest','iris',
  'newThread','missionDialogue','migrationPreview','limitInfo','profileMailbox','startConversation','fork','held','queueOffline','editThread','removeThread','draft','changeTarget','back','send','attachIncoming','seen','alertsRead','connect',
  'models','voices','briefModels','prepareBrief','voicePrefs','agentVoice','voiceFollow','pronunciations','pronounce','unpronounce','sayWord','transform','speak','upload','uploadPart','changes','view','syncStatus',
  'label','unlabel','setAgentLabels','reorderTree','markPicture','markUpdate','publicationInfo','setQuickAccess',
  'intervene','decision','decisionResult','confirm','advisors','maintainer','rights','types','spawn','agent','group','ungroup','folders','project','createProject',
  'editProject','businessProject','assignBusinessProject','settings','attach','preview','readCode','writeCode','appendExcerpt','layouts','codeReceipt','folder','diff','pieceData','link',
  'archiveList','archiveImport','syncControl',
  'silenioStatus','silenioSetKey','silenioClearKey','silenioSaveScope','silenioPreview','previewProtected','sendProtected','silenioForget','silenioRestoreMessage',
  'diagnostics','storageMaintenance'
])
export const allowedRemote=name=>remote.has(name)
// Appareils de tous les postes : seul le portail qui répond au navigateur les demande aux pairs.
export const deviceCommands=new Set(['devices','deviceCode','devicePolicy','deviceRevoke'])
export function checkRequest(q){
  requireThat(q&&Object.getPrototypeOf(q)===Object.prototype&&typeof q.name==='string'&&q.params&&
    Object.getPrototypeOf(q.params)===Object.prototype,'Demande incomplète.')
}
export function checkAnchors(rows){
  const fields=['id','owner','child','parent','request','group']
  requireThat(Array.isArray(rows)&&rows.length<=20000&&rows.every(r=>r&&typeof r.id==='string'&&
    Object.entries(r).every(([k,v])=>fields.includes(k)&&(v==null||typeof v==='string'&&v.length<=512))),
  'Références de consultation incorrectes.')
}
export async function handleRemote(service,q,device=''){
  checkRequest(q)
  requireThat(!q.station,'Le relais entre plusieurs postes est interdit.')
  const {name,params}=q
  requireThat(allowedRemote(name)&&Object.hasOwn(service.commands,name),
    'Cette action requiert la fenêtre du poste propriétaire. Aucune commande n’a été transmise.')
  const key='view:'+device
  if(name==='view')return service.store.setPref(key,{thread:params.thread,project:params.project})
  // Mineur 5 : un client distant ne peut jamais usurper source='t3' (manual:false).
  let safeParams=params
  if(name==='setAgentLabels')safeParams={...params,manual:true}
  if(name==='voiceFollow'&&device&&device!=='desktop'){
    // Un navigateur est identifié par le portail. Une fenêtre native relayée
    // garde sa propre identité, qualifiée par le poste qui lui donne accès.
    const listener=device.endsWith(':desktop')?
      (uuid(params.device)?device+':'+params.device:null):device
    safeParams={...params,device:listener}
  }
  if(name==='uploadPart')return service.commands.uploadPart(safeParams,device)
  const result=await service.commands[name](safeParams)
  if(name==='tree')return {...result,view:service.store?.pref(key)||{},remote:true}
  return result
}

// Le verrou SQLite est libéré par le système même en cas d'arrêt brutal.
// Son fichier est distinct de la base métier pour ne pas bloquer ses lecteurs.
export function exclusive(dir){
  const path=join(dir,'service.lock')
  const lease=new DatabaseSync(path)
  try{
    chmodSync(path,0o600)
    lease.exec('BEGIN EXCLUSIVE')
  }catch(e){
    lease.close()
    if(e.code==='ERR_SQLITE_ERROR'&&e.errcode===5)throw Error('Le bureau est déjà actif sur ce profil.')
    throw e
  }
  return ()=>lease.close()
}
export class Problem extends Error {
  constructor(status,message){super(message);this.status=status}
}

// close() retire l'écoute mais une connexion occupée peut encore recevoir une
// commande. Finir chaque réponse admise, puis rendre la connexion au client.
export function whileListening(handle){
  return function(req,res){
    const server=this
    if(!server.listening){
      res.setHeader('Connection','close')
      res.setHeader('Cache-Control','no-store')
      return replyFailure(res,new Problem(503,'Le bureau se ferme. Cette demande n’a pas été transmise. Attendez la reconnexion avant de la refaire.'))
    }
    res.once('finish',()=>{
      if(!server.listening)setImmediate(()=>server.closeIdleConnections())
    })
    return handle(req,res)
  }
}
export async function bytes(req,max){
  const data=[]
  let total=0
  if(Number(req.headers['content-length'])>max)throw new Problem(413,'Envoi trop volumineux.')
  for await(const part of req){
    total+=part.length
    if(total>max)throw new Problem(413,'Envoi trop volumineux.')
    data.push(part)
  }
  return Buffer.concat(data,total)
}
export async function readRequest(req,max=1024*1024){
  if(req.headers['content-type']?.split(';')[0]!=='application/json')throw new Problem(415,'Utilisez le format de la commande.')
  const body=await bytes(req,max)
  try{return JSON.parse(body.toString('utf8'))}
  catch{throw new Problem(400,'La demande n’est pas lisible.')}
}
function acceptsGzip(header){
  if(typeof header!=='string')return false
  for(const part of header.split(',')){
    const [enc,...params]=part.trim().toLowerCase().split(';').map(s=>s.trim())
    if(enc!=='gzip')continue
    const qParam=params.find(p=>p.startsWith('q='))
    if(!qParam||Number(qParam.slice(2))>0)return true
  }
  return false
}
export function json(res,status,body,req=null){
  const text=JSON.stringify(body)
  const raw=Buffer.from(text,'utf8')
  if(raw.length>=2048&&acceptsGzip(req?.headers?.['accept-encoding'])){
    const gz=gzipSync(raw,{level:1})
    if(gz.length<raw.length){
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Content-Encoding':'gzip','Vary':'Accept-Encoding','Content-Length':gz.length})
      res.end(gz)
      return
    }
  }
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Content-Length':raw.length})
  res.end(raw)
}
function errorText(error){
  if(error.code==='ERR_SQLITE_ERROR'||error.syscall||error.name==='TypeError'||error.name==='SyntaxError')
    return 'Lecture ou enregistrement impossible sur ce poste. Vérifiez son état et le reçu avant de poursuivre.'
  return String(error.message||'La commande a échoué.').slice(0,2000)
}
export function replyFailure(res,error){
  if(res.headersSent){res.end();return}
  json(res,error.status||error.statutHttp||400,{ok:false,error:errorText(error)})
}
