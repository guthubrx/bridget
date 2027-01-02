import {DatabaseSync} from 'node:sqlite'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {lstat,realpath} from 'node:fs/promises'
import {uuid} from './validation.mjs'

// Les anciens terminaux peuvent encore être déclarés dans un volet.
// Cette exception est réservée à l’observation sur le poste du processus.
export function legacyTerminal(row,host){
  return row?.mode==='tmux'&&row.agent_type==='antigravity'&&row.host===host&&!!row.connection_id
}

// Le service atteste la racine du projet. Aucune découverte par nom ou par processus.
export function localProjectAcp(row,host){
  return row?.mode==='acp'&&row.transport==='acp'&&['antigravity','antigravity-mac'].includes(row.agent_type)&&
    row.host===host&&typeof row.connection_id==='string'&&!!row.connection_id&&
    row.communication_project?.host===host&&!!row.communication_project.root
}

export function conversationId(args){
  if(!/^(?:\S+\/)?agy\s/.test(args)||args.includes(' -- '))return
  const hits=[...args.matchAll(/\s--conversation(?:=|\s+)(\S+)/g)]
  if(hits.length===1&&uuid(hits[0][1]))return hits[0][1]
}

// Seules les métadonnées de la conversation explicitement reprise sont
// consultées. Aucune recherche par nom, aucun corps de message ni aperçu.
export async function terminalProgress(id,root){
  if(!uuid(id))return
  const file=join(homedir(),'.gemini','antigravity-cli','conversation_summaries.db')
  let db
  try{
    if(await realpath(file)!==file)return
    const stat=await lstat(file)
    if(!stat.isFile()||stat.uid!==process.getuid()||stat.nlink!==1)return
    db=new DatabaseSync(file,{readOnly:true,timeout:25})
    const row=db.prepare('SELECT workspace_uris,status,step_count,last_user_input_step_index,killed,has_waiting_steps FROM conversation_summaries WHERE conversation_id=?').get(id)
    if(!row||row.killed||row.status!=='CASCADE_RUN_STATUS_RUNNING')return
    const roots=JSON.parse(row.workspace_uris)
    if(!Array.isArray(roots)||roots.length!==1||roots[0]!==pathToFileURL(root).href)return
    if(row.has_waiting_steps)return {state:'waiting'}
    const index=row.last_user_input_step_index
    const n=Number.isSafeInteger(index)&&index>=0&&Number.isSafeInteger(row.step_count)?row.step_count-index-1:0
    return {state:'working',activity:n>0?'En cours · '+n+(n===1?' étape enregistrée':' étapes enregistrées'):'Demande reçue'}
  }catch{ /* Une indication facultative ne bloque pas la lecture. */ }
  finally{db?.close()}
}
