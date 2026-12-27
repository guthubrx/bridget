import {join} from 'node:path'
import {lstatSync,unlinkSync} from 'node:fs'
import {writable} from './custody.mjs'
import {requireThat,uuid} from './validation.mjs'

// Les noms et les chemins cités dans les messages ne désignent jamais un fichier à effacer.
export function removeThread(store,workspace,{id,agent,title,version,updated}){
  const files=store.transaction(()=>{
    const f=store.getThread(id)
    writable(store,f.agent)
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
    const unused=[]
    for(const {file} of copies){
      if(!uuid(file))continue
      const result=store.run(`DELETE FROM files WHERE id=? AND project=?
        AND NOT EXISTS(SELECT 1 FROM step_images WHERE file=files.id)
        AND NOT EXISTS(SELECT 1 FROM file_sources WHERE file=files.id)
        AND NOT EXISTS(SELECT 1 FROM messages m WHERE instr(m.files,files.id)>0)
        AND NOT EXISTS(SELECT 1 FROM threads t WHERE instr(t.draft,files.id)>0)
        AND NOT EXISTS(SELECT 1 FROM waiting w WHERE instr(w.files,files.id)>0)
        AND NOT EXISTS(SELECT 1 FROM jobs j WHERE instr(j.payload,files.id)>0)`,file,f.project)
      if(result.changes)unused.push(file)
    }
    return unused
  })
  let kept=0
  for(const id of files){
    try{
      const path=join(workspace.dir,id)
      if(!lstatSync(workspace.dir).isDirectory()||!lstatSync(path).isFile()){kept++;continue}
      unlinkSync(path)
    }catch(error){if(error.code!=='ENOENT')kept++}
  }
  return {id,kept}
}
