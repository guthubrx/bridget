import { randomUUID } from 'node:crypto'
import { requireThat,uuid } from './store.mjs'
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
  one(id){
    const row=parse(this.store.one('SELECT * FROM waiting WHERE id=?',id))
    requireThat(row,'Ce message n’est plus en attente. Consultez la conversation.')
    return row
  }
  add({id=randomUUID(),thread,target,text,files,refs,businessProject=null,waitTurn=null,nextChoice=null}){
    requireThat(uuid(id),'Référence de message invalide.')
    requireThat(this.list(thread).length<limit,'Vingt messages attendent déjà. Retirez-en un avant d’en ajouter.')
    this.store.run(`INSERT INTO waiting(id,thread,target,text,files,refs,position,created,business_project,wait_turn,next_choice)
      VALUES(?,?,?,?,?,?,(SELECT COALESCE(MAX(position),0)+10 FROM waiting WHERE thread=?),?,?,?,?)`,
      id,thread,target,text,json(files||[]),json(refs||[]),thread,Date.now(),businessProject,waitTurn,nextChoice?json(nextChoice):null)
    return this.one(id)
  }
  edit(id,text){
    const row=this.one(id),next=String(text||'').trim()
    this.editable(row)
    requireThat(next||row.files.length,'Écrivez un message ou retirez-le de l’attente.')
    requireThat(next.length<=150000,'Ce message est trop long.')
    this.store.run("UPDATE waiting SET text=?,note='' WHERE id=?",next,id)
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
    const row=this.one(id)
    writable(this.store,this.store.getThread(row.thread).agent)
    requireThat(row.state!=='sending','Ce message est en cours de transmission.')
    this.store.run('DELETE FROM waiting WHERE id=?',id)
    return row
  }
  editable(row){
    writable(this.store,this.store.getThread(row.thread).agent)
    requireThat(row.state==='held','La remise de ce message est incertaine. Vérifiez la conversation avant de le modifier.')
  }
  mark(id,state,note=''){this.store.run('UPDATE waiting SET state=?,note=? WHERE id=?',state,note,id)}
}
