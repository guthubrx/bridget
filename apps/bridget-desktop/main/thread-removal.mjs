import {Worker,workerData,parentPort} from 'node:worker_threads'
import {Store} from './store.mjs'
import {join} from 'node:path'
import {lstatSync,unlinkSync} from 'node:fs'
import {writable} from './custody.mjs'
import {requireThat,uuid} from './validation.mjs'

// Le moteur de recherche et les pièces de longs fils peuvent prendre plusieurs
// secondes. Ne jamais bloquer la boucle qui sert l’interface et le portail.
export function removeInWorker(store,workspace,request){
  const {id,agent,title,version,updated}=request
  const generation=writable(store,store.getThread(id).agent).generation
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{execArgv:[],workerData:{
      kind:'bureau-retirer-fil',file:store.db.location(),dir:workspace.dir,
      request:{id,agent,title,version,updated},generation}})
    worker.once('message',result=>result.error?reject(Error(result.error)):resolve(result))
    worker.once('error',reject)
    worker.once('exit',()=>reject(Error('Suppression interrompue. Vérifiez la liste des fils.')))
  })
}

if(workerData?.kind==='bureau-retirer-fil'){
  const store=new Store(workerData.file,{removalOnly:true})
  try{
    parentPort.postMessage(removeThread(store,{dir:workerData.dir},workerData.request,workerData.generation))
  }catch(e){parentPort.postMessage({error:e.message})}
  finally{store.db.close()}
}

// Les noms et les chemins cités dans les messages ne désignent jamais un fichier à effacer.
export function removeThread(store,workspace,{id,agent,title,version,updated},generation){
  const {files,project}=store.transaction(()=>{
    const f=store.getThread(id)
    writable(store,f.agent,generation)
    requireThat(f.agent===agent&&f.version===version&&f.updated===updated&&f.title===title,
      'Le fil a changé. Vérifiez son contenu avant de le supprimer.')
    requireThat(!store.one("SELECT 1 FROM jobs WHERE thread=? AND phase NOT IN ('finished','cancelled','failed','refused') LIMIT 1",id)
      &&!store.one('SELECT 1 FROM waiting WHERE thread=? LIMIT 1',id),
    'Terminez le travail et traitez les messages en attente avant de supprimer ce fil.')
    requireThat(!store.one(`SELECT 1 FROM messages WHERE thread=? AND json_extract(meta,'$.origin')='t3'
      AND json_extract(meta,'$.status') IN ('queued','pending','running','starting','preparing','waiting') LIMIT 1`,id),
    'Une réponse est en cours dans le fil source. Attendez sa fin.')
    const copies=store.all(`SELECT DISTINCT file FROM (
      SELECT json_extract(j.value,'$.id') file FROM messages m,json_each(m.files) j WHERE m.thread=?
      UNION SELECT json_extract(j.value,'$.id') FROM threads t,json_each(t.draft,'$.files') j WHERE t.id=?
      UNION SELECT file FROM step_images WHERE thread=?)`,id,id,id)
    // Garder uniquement les clés reçues pour ne jamais réimporter un message supprimé.
    store.run('INSERT OR IGNORE INTO deleted_receipts SELECT project,id FROM incoming WHERE thread=?',id)
    store.run('INSERT OR IGNORE INTO removed_sources SELECT source,remote FROM origins WHERE thread=?',id)
    if(store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_progress'"))
      store.run('DELETE FROM sync_progress WHERE thread=?',id)
    for(const table of ['incoming','alerts','jobs','steps','step_images','turns','origins','messages'])
      store.run('DELETE FROM '+table+' WHERE thread=?',id)
    store.run('DELETE FROM silenio_scopes WHERE scope=?','thread:'+id)
    store.run('DELETE FROM threads WHERE id=?',id)
    store.run('UPDATE agents SET hide_empty=1 WHERE id=?',agent)
    return {project:f.project,files:new Set(copies.map(c=>c.file).filter(uuid))}
  })
  if(!files.size)return {id,kept:0}
  // Une seule lecture, hors verrou d’écriture. Si un autre client écrit
  // entre la lecture et le retrait, conserver les copies par précaution.
  let unused=[]
  try{
    const version=store.one('PRAGMA data_version').data_version
    const available=new Set(files)
    for(const row of store.statement("SELECT files FROM messages WHERE files<>'[]'").iterate()){
      for(const file of JSON.parse(row.files)){
        if(!uuid(file?.id))return {id,kept:files.size}
        available.delete(file.id)
      }
      if(!available.size)break
    }
    unused=store.transaction(()=>{
      if(store.one('PRAGMA data_version').data_version!==version)return null
      const unused=[]
      for(const file of available){
        const result=store.run(`DELETE FROM files WHERE id=? AND project=?
          AND NOT EXISTS(SELECT 1 FROM step_images WHERE file=files.id)
          AND NOT EXISTS(SELECT 1 FROM file_sources WHERE file=files.id)
          AND NOT EXISTS(SELECT 1 FROM threads t WHERE instr(t.draft,files.id)>0)
          AND NOT EXISTS(SELECT 1 FROM waiting w WHERE instr(w.files,files.id)>0)
          AND NOT EXISTS(SELECT 1 FROM jobs j WHERE instr(j.payload,files.id)>0)`,file,project)
        if(result.changes)unused.push(file)
      }
      return unused
    })
  }catch{unused=null}
  if(!unused)return {id,kept:files.size}
  let kept=0
  for(const id of unused){
    try{
      const path=join(workspace.dir,id)
      if(!lstatSync(workspace.dir).isDirectory()||!lstatSync(path).isFile()){kept++;continue}
      unlinkSync(path)
    }catch(error){if(error.code!=='ENOENT')kept++}
  }
  return {id,kept}
}
