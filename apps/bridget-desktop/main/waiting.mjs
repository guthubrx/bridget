import { createHash, randomUUID } from 'node:crypto'
import { requireThat,uuid } from './validation.mjs'
import { writable } from './custody.mjs'

const json=JSON.stringify
const limit=20
const parse=row=>row&&({...row,refs:JSON.parse(row.refs),next_choice:JSON.parse(row.next_choice)})

// Messages retenus sur le poste pendant que l'agent travaille. Ils ne sont
// transmis qu'une fois : le retrait et l'émission partagent une transaction.
export class Waiting {
  constructor(store){this.store=store}
  list(thread){
    return this.store.all('SELECT * FROM waiting WHERE thread=? ORDER BY position,rowid',thread).map(parse)
  }
  full(thread){return this.list(thread).length>=limit}
  one(id){
    const row=parse(this.store.one('SELECT * FROM waiting WHERE id=?',id))
    requireThat(row,'Ce message n’est plus en attente. Consultez la conversation.')
    return row
  }
  // Un même profil peut revenir sur le poste après une passation.
  // Son identifiant seul ne permet pas de confirmer le mandat vu à la saisie.
  recipient(thread,target){
    const s=this.store,f=s.getThread(thread),a=s.must('agents',target),p=s.must('projects',f.project)
    requireThat(a.project===p.id,'Le destinataire appartient à un autre projet.')
    const owner=writable(s,f.agent),lease=f.agent===target?owner:writable(s,target)
    return createHash('sha256').update(json([p.id,p.identity,p.root,p.business_project,f.agent,owner.generation,
      a.id,lease.generation,a.kind,a.address,a.mandate])).digest('hex')
  }
  add({id=randomUUID(),thread,target,text,files,refs,businessProject=null,waitTurn=null,nextChoice=null,deposit=null,recipient=this.recipient(thread,target)}){
    requireThat(uuid(id),'Référence de message invalide.')
    requireThat(!this.full(thread),'Vingt messages attendent déjà. Retirez-en un avant d’en ajouter.')
    this.store.run(`INSERT INTO waiting(id,thread,target,text,files,refs,position,created,business_project,wait_turn,next_choice,deposit,recipient)
      VALUES(?,?,?,?,?,?,(SELECT COALESCE(MAX(position),0)+10 FROM waiting WHERE thread=?),?,?,?,?,?,?)`,
      id,thread,target,text,json(files||[]),json(refs||[]),thread,Date.now(),businessProject,waitTurn,nextChoice?json(nextChoice):null,deposit,recipient)
    return this.one(id)
  }
  edit(id,text){
    const row=this.one(id),next=String(text||'').trim()
    this.editable(row)
    requireThat(next||row.files.length,'Écrivez un message ou retirez-le de l’attente.')
    requireThat(next.length<=150000,'Ce message est trop long.')
    this.store.run("UPDATE waiting SET text=?,note='',deposit=NULL WHERE id=?",next,id)
    return this.one(id)
  }
  move(id,before=null){
    const row=this.one(id)
    this.editable(row)
    const rows=this.list(row.thread).filter(r=>r.id!==id)
    const at=before?rows.findIndex(r=>r.id===before):rows.length
    requireThat(at>=0,'La position demandée n’existe plus.')
    rows.splice(at,0,row)
    this.store.transaction(()=>rows.forEach((r,i)=>this.store.run('UPDATE waiting SET position=? WHERE id=?',(i+1)*10,r.id)))
  }
  remove(id){
    const s=this.store
    return s.transaction(()=>{
      const row=this.one(id)
      writable(s,s.getThread(row.thread).agent)
      requireThat(row.state!=='sending','Ce message est en cours de transmission.')
      const wake=row.next_choice?.wake
      if(wake){
        // Ne pas laisser un départ déjà préparé utiliser la permission retirée.
        requireThat(row.state==='held'&&!s.job(id)&&wake.schedule===id&&
          s.run(`UPDATE profile_wake_grants SET revoked=1 WHERE schedule=? AND thread=?
            AND profile=? AND stamp=? AND used=1`,id,row.thread,row.target,wake.stamp).changes===1,
        'Vérifiez le reçu du rappel avant de le retirer. Sa remise reste à vérifier.')
      }
      s.run('DELETE FROM waiting WHERE id=?',id)
      return row
    })
  }
  withdrawReplacement(job){
    const row=this.list(job.thread).find(r=>r.id===job.details.replacementKey)
    if(!row||row.next_choice?.retryOf!==job.key)return
    const asked=this.store.one("SELECT body,files,meta FROM messages WHERE thread=? AND job=? AND role='user' ORDER BY id LIMIT 1",job.thread,job.key)
    if(row.state==='held'&&row.text===asked?.body&&json(row.files)===json(asked.files)&&json(row.refs)===json(asked.meta?.refs||[])){
      this.store.run('DELETE FROM waiting WHERE id=?',row.id)
    }else{
      this.mark(row.id,'held','Le changement de compte ne peut plus partir. Conservez votre modification dans le brouillon.')
    }
  }
  editable(row){
    requireThat(!row.next_choice?.wake,'Ce rappel est lié à une autorisation précise. Retirez-le pour annuler son départ.')
    writable(this.store,this.store.getThread(row.thread).agent)
    requireThat(row.state==='held','La remise de ce message est incertaine. Vérifiez la conversation avant de le modifier.')
  }
  mark(id,state,note=''){this.store.run('UPDATE waiting SET state=?,note=? WHERE id=?',state,note,id)}
}
