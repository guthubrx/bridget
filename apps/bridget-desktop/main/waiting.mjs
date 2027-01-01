import {checkFileCount} from '../renderer/piece-limits.mjs'
import {checkDraft} from '../renderer/text-size.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { requireThat,uuid } from './validation.mjs'
import { writable } from './custody.mjs'

const json=JSON.stringify
const parse=row=>row&&({...row,refs:JSON.parse(row.refs),next_choice:JSON.parse(row.next_choice)})

// Messages retenus sur le poste pendant que l'agent travaille. Ils ne sont
// transmis qu'une fois : le retrait et l'émission partagent une transaction.
export class Waiting {
  constructor(store,capacity=()=>null){
    this.store=store
    this.capacity=capacity
  }
  list(thread){
    return this.store.all('SELECT * FROM waiting WHERE thread=? ORDER BY position,rowid',thread).map(parse)
  }
  page(thread,requested){
    const size=20
    requireThat(Number.isSafeInteger(requested)&&requested>=0&&requested%size===0,
      'Vérifiez la page des messages en attente.')
    const {total}=this.store.one('SELECT count(*) AS total FROM waiting WHERE thread=?',thread)
    const offset=Math.min(requested,Math.floor(Math.max(total-1,0)/size)*size)
    const waiting=this.store.all('SELECT * FROM waiting WHERE thread=? ORDER BY position,rowid LIMIT ? OFFSET ?',
      thread,size,offset).map(parse)
    if(total<=size)return {waiting}
    const first=offset?this.first(thread):waiting[0]
    return {waiting,waitingPage:{total,offset,size,first:first.id,after:first.next_choice?.after??null}}
  }
  // Un seuil et une décision de départ ne chargent pas les corps de toute la file.
  has(thread){return !!this.store.one('SELECT 1 FROM waiting WHERE thread=? LIMIT 1',thread)}
  full(thread){
    const limit=this.capacity(thread)
    if(limit===null)return false
    requireThat(Number.isSafeInteger(limit)&&limit>0,'Vérifiez la limite de messages de ce fil.')
    return !!this.store.one('SELECT 1 FROM waiting WHERE thread=? LIMIT 1 OFFSET ?',thread,limit-1)
  }
  busy(thread,except=null){
    return !!this.store.one("SELECT 1 FROM waiting WHERE thread=? AND state!='held' AND id IS NOT ? LIMIT 1",thread,except)
  }
  first(thread,skipWake=false,skipSelfWake=false){
    let filter=skipWake?" AND json_extract(next_choice,'$.wake') IS NULL":''
    if(skipSelfWake)filter+=" AND json_extract(next_choice,'$.mail.self_wake') IS NOT 1"
    return parse(this.store.one('SELECT * FROM waiting WHERE thread=?'+filter+' ORDER BY position,rowid LIMIT 1',thread))
  }
  find(thread,id){
    if(!id)return undefined
    return parse(this.store.one('SELECT * FROM waiting WHERE thread=? AND id=?',thread,id))
  }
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
    checkDraft(text)
    checkFileCount(files??[])
    requireThat(uuid(id),'Référence de message invalide.')
    requireThat(!this.full(thread),'La limite de messages en attente de ce fil est atteinte. Attendez une remise ou modifiez la limite.')
    this.store.run(`INSERT INTO waiting(id,thread,target,text,files,refs,position,created,business_project,wait_turn,next_choice,deposit,recipient)
      VALUES(?,?,?,?,?,?,(SELECT COALESCE(MAX(position),0)+10 FROM waiting WHERE thread=?),?,?,?,?,?,?)`,
      id,thread,target,text,json(files||[]),json(refs||[]),thread,Date.now(),businessProject,waitTurn,nextChoice?json(nextChoice):null,deposit,recipient)
    return this.one(id)
  }
  edit(id,text){
    const row=this.one(id),next=String(text||'').trim()
    this.editable(row)
    requireThat(next||row.files.length,'Écrivez un message ou retirez-le de l’attente.')
    checkDraft(next)
    this.store.run("UPDATE waiting SET text=?,note='',deposit=NULL WHERE id=?",next,id)
    return this.one(id)
  }
  move(id,before=null){
    const row=this.one(id)
    this.editable(row)
    const s=this.store
    s.transaction(()=>{
      const anchor=before?s.one('SELECT position,rowid AS rank FROM waiting WHERE thread=? AND id=?',row.thread,before):null
      requireThat(!before||anchor&&before!==id,'La position demandée n’existe plus.')
      const edge=s.one('SELECT min(position) AS start,max(position) AS end FROM waiting WHERE thread=?',row.thread)
      if(!anchor||anchor.position===edge.start&&this.first(row.thread).id===before){
        s.run('UPDATE waiting SET position=? WHERE id=?',anchor?edge.start-10:edge.end+10,id)
        return
      }
      // Les anciennes files peuvent avoir plusieurs lignes au même rang.
      // Figer leur ordre avant de modifier la première position.
      s.run(`WITH ordered AS MATERIALIZED (
        SELECT id,row_number() OVER (ORDER BY
          CASE WHEN id=? THEN ? ELSE position END,
          CASE WHEN id=? THEN ? ELSE rowid END,id!=?) AS n
        FROM waiting WHERE thread=?)
        UPDATE waiting SET position=10*(SELECT n FROM ordered WHERE ordered.id=waiting.id)
        WHERE thread=?`,id,anchor.position,id,anchor.rank,id,row.thread,row.thread)
    })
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
    const row=this.find(job.thread,job.details.replacementKey)
    if(!row||row.next_choice?.retryOf!==job.key)return
    const asked=this.store.one("SELECT body,files,meta FROM messages WHERE thread=? AND job=? AND role='user' ORDER BY id LIMIT 1",job.thread,job.key)
    if(row.state==='held'&&row.text===asked?.body&&json(row.files)===json(asked.files)&&json(row.refs)===json(asked.meta?.refs||[])){
      this.store.run('DELETE FROM waiting WHERE id=?',row.id)
    }else{
      this.mark(row.id,'held','Le changement de compte ne peut plus partir. Conservez votre modification dans le brouillon.')
    }
  }
  editable(row){
    requireThat(!row.next_choice?.mail,row.next_choice?.mail?.self_wake?'Ce rappel programmé ne peut pas être modifié. Retirez-le pour annuler son départ.':'Cette demande vient d’un autre agent. Retirez-la pour annuler son départ.')
    requireThat(!row.next_choice?.wake,'Ce rappel est lié à une autorisation précise. Retirez-le pour annuler son départ.')
    writable(this.store,this.store.getThread(row.thread).agent)
    requireThat(row.state==='held','La remise de ce message est incertaine. Vérifiez la conversation avant de le modifier.')
  }
  mark(id,state,note=''){this.store.run('UPDATE waiting SET state=?,note=? WHERE id=?',state,note,id)}
}
