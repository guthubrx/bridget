// Le seul écrivain des conversations valide toujours chaque transaction en FULL.
// Au seuil courant, SQLite recopie les pages vers le fichier principal après
// la validation. Un disque occupé ne doit pas immobiliser le service à ce stade.
import { Worker,workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { lstatSync } from 'node:fs'

if(workerData?.job==='bureau-recopie'){
  const {file,dev,ino}=workerData
  const info=lstatSync(file,{bigint:true})
  if(!info.isFile()||info.dev!==dev||info.ino!==ino)throw Error('La base du poste a changé.')
  const db=new DatabaseSync(file,{allowExtension:false})
  try{
    db.exec('PRAGMA trusted_schema=OFF;PRAGMA busy_timeout=0;PRAGMA synchronous=FULL')
    // Un lecteur peut retenir des pages. La prochaine vérification les reprendra.
    db.prepare('PRAGMA main.wal_checkpoint(PASSIVE)').get()
  }finally{db.close()}
}

// Un lecteur peut consulter le journal pendant une recopie passive. Laisser
// d'abord finir les recopies courtes. L’entretien tolère une attente plus longue.
export async function waitForCheckpoint(pending,milliseconds=50){
  let timer
  try{
    const expired=new Promise(resolve=>{timer=setTimeout(()=>resolve(false),milliseconds)})
    return await Promise.race([pending.then(()=>true),expired])
  }finally{clearTimeout(timer)}
}

export function followJournal(db){
  // NOOP existe depuis 3.51.0. La correction SQLite des recopies concurrentes
  // exige 3.51.3 ou une version plus récente. Sinon conserver le réglage natif.
  const [major,minor,revision]=(process.versions.sqlite||'').split('.').map(Number)
  if(!(major>3||major===3&&(minor>51||minor===51&&revision>=3)))return
  const file=db.location?.()
  if(!file)return
  let limit,probe,identity
  try{
    limit=db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint
    if(limit!==1000||db.prepare('PRAGMA journal_mode').get().journal_mode!=='wal')return
    const {dev,ino}=lstatSync(file,{bigint:true})
    identity={job:'bureau-recopie',file,dev,ino}
    probe=db.prepare('PRAGMA main.wal_checkpoint(NOOP)')
    // Même si le disque reste occupé, SQLite garde un seuil de secours.
    db.exec('PRAGMA wal_autocheckpoint=8192')
  }catch{return}
  let pending,closed=false,retry=0
  function restore(){
    if(closed)return
    closed=true
    if(db.isOpen)db.exec('PRAGMA wal_autocheckpoint=1000')
  }
  return {
    get pending(){return pending},
    check(){
      if(pending)return pending
      if(closed||performance.now()<retry)return
      try{
        const {busy,log,checkpointed}=probe.get()
        if(busy||log-checkpointed<limit)return
        const worker=new Worker(new URL(import.meta.url),{workerData:identity,execArgv:[]})
        pending=new Promise(done=>{
          worker.once('error',restore)
          worker.once('exit',code=>{
            if(code)restore()
            pending=null
            retry=performance.now()+1000
            done()
          })
        })
        return pending
      }catch{restore()}
    },
    close(){
      restore()
      return pending
    }
  }
}
