import { createHash } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { requireThat } from './validation.mjs'
import {portion,changeInfo} from './public-step.mjs'
import { tell } from './story.mjs'

// Les détails restent sur le poste. Une page de messages ne lit jamais les sorties
// des commandes. L'identité de la source est locale au fil, y compris après un retour.
const pageSize=50

export const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
export function unpack(bytes,limit,expected){
  const raw=inflateRawSync(bytes,limit?{maxOutputLength:limit}:{})
  if(expected!==undefined)requireThat(digest(raw)===expected,'Le détail du journal ne correspond plus à son empreinte.')
  return JSON.parse(raw.toString())
}
const offsetOf=n=>Number.isSafeInteger(n)&&n>=0?n:0
const json=JSON.stringify
// Le détail d'origine reste disponible, le journal présente l'action.
export const delegation=name=>/^(?:mcp__bridget__|bridget\.|Run mcp_bridget_)?bridget_(auto_delegate|delegate|delegate_graph)$/.exec(name)?.[1]
const names={auto_delegate:'Délégation automatique',delegate:'Délégation à un agent',delegate_graph:'Délégation en plusieurs étapes'}

// Une consultation ultérieure peut retrouver un tour enrichi d’une autre
// demande. À la lecture comme au clic on vérifie tout le tour, hors pagination.
export function passageReader(db){
  const messages=db.prepare(`SELECT
    count(*) FILTER(WHERE role='user') AS users,max(id) FILTER(WHERE role='user') AS userId,
    count(*) FILTER(WHERE json_extract(meta,'$.steps')>0) AS points,
    max(id) FILTER(WHERE json_extract(meta,'$.steps')>0) AS pointId FROM messages
    WHERE thread=? AND json_extract(meta,'$.turn')=? AND json_extract(meta,'$.origin')='t3'
      AND job IS NULL AND NOT coalesce(json_extract(meta,'$.inherited'),0)`)
  return (thread,turn)=>{
    const a=messages.get(thread,turn)
    if(a.users===1)return {message:a.userId,focus:'question'}
    if(a.points===1)return {message:a.pointId,focus:'work'}
    return null
  }
}

export class History {
  constructor(store){
    this.s=store
    store.db.exec(`
      CREATE INDEX IF NOT EXISTS by_date ON messages(thread,time DESC,id DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS by_source ON messages(thread,json_extract(meta,'$.sourceId'))
        WHERE json_extract(meta,'$.sourceId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS by_message_turn ON messages(thread,json_extract(meta,'$.turn'))
        WHERE json_extract(meta,'$.origin')='t3' AND job IS NULL;
      CREATE TABLE IF NOT EXISTS origins(thread TEXT PRIMARY KEY REFERENCES threads, source TEXT NOT NULL, remote TEXT NOT NULL,
        address TEXT NOT NULL, originRoot TEXT NOT NULL, fetched INTEGER, UNIQUE(source,remote,thread));
      CREATE INDEX IF NOT EXISTS by_remote ON origins(source,remote);
      CREATE TABLE IF NOT EXISTS turns(thread TEXT NOT NULL REFERENCES threads, turn TEXT NOT NULL, stamp TEXT NOT NULL,
        meta TEXT NOT NULL, PRIMARY KEY(thread,turn));
      CREATE TABLE IF NOT EXISTS outputs(hash TEXT PRIMARY KEY,bytes BLOB NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS steps(id INTEGER PRIMARY KEY,thread TEXT NOT NULL REFERENCES threads,turn TEXT NOT NULL,
        ref TEXT NOT NULL,position INTEGER NOT NULL,time INTEGER NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,
        label TEXT NOT NULL,detail TEXT NOT NULL REFERENCES outputs(hash), UNIQUE(thread,turn,ref));
      CREATE INDEX IF NOT EXISTS by_turn ON steps(thread,turn,position);
      CREATE INDEX IF NOT EXISTS by_output ON steps(detail);
      CREATE INDEX IF NOT EXISTS by_delegation ON steps(thread,turn,detail)
        WHERE kind='dynamic_tool' AND instr(lower(label),'bridget')>0 AND instr(lower(label),'delegat')>0;
      CREATE TRIGGER IF NOT EXISTS remove_output AFTER DELETE ON steps BEGIN
        DELETE FROM outputs WHERE hash=old.detail AND NOT EXISTS(SELECT 1 FROM steps WHERE detail=old.detail);
      END;
      CREATE TRIGGER IF NOT EXISTS replace_output AFTER UPDATE OF detail ON steps WHEN new.detail<>old.detail BEGIN
        DELETE FROM outputs WHERE hash=old.detail AND NOT EXISTS(SELECT 1 FROM steps WHERE detail=old.detail);
      END;
      CREATE TABLE IF NOT EXISTS step_images(thread TEXT NOT NULL REFERENCES threads,turn TEXT NOT NULL,ref TEXT NOT NULL,
        file TEXT NOT NULL REFERENCES files,PRIMARY KEY(thread,turn,ref)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS file_sources(project TEXT NOT NULL REFERENCES projects, source TEXT NOT NULL,
        file TEXT NOT NULL REFERENCES files,PRIMARY KEY(project,source));
    `)
  }
  // La filiation et le tour ont déjà été vérifiés dans la source. Ne réutiliser
  // que les lignes importées de ce tour, jamais un message local ou sa synthèse.
  copyImported(from,to,turn,stamp,inherited){
    const s=this.s
    const row=s.one(`SELECT t.meta FROM turns t JOIN threads f ON f.id=t.thread
      JOIN origins o ON o.thread=f.id AND o.source='t3'
      LEFT JOIN custody c ON c.agent=f.agent
      WHERE t.thread=? AND t.turn=? AND t.stamp=? AND f.project=? AND coalesce(c.state,'active')='active'`,
      from,turn,stamp,to.project)
    if(!row||row.meta.missing)return null
    return s.transaction(()=>{
      const meta={...row.meta,inherited}
      const added=s.run(`INSERT INTO messages(thread,role,body,time,files,meta)
        SELECT ?,role,body,time,files,json_set(meta,'$.target',?,'$.inherited',json(?))
        FROM messages WHERE thread=? AND json_extract(meta,'$.turn')=? AND json_extract(meta,'$.origin')='t3'
          AND job IS NULL ORDER BY id`,to.id,to.agent,json(inherited),from,turn).changes
      if(added)s.run(`UPDATE threads SET updated=max(updated,(SELECT max(time) FROM messages WHERE thread=?)) WHERE id=?`,to.id,to.id)
      const steps=s.run(`INSERT INTO steps(thread,turn,ref,position,time,kind,status,label,detail)
        SELECT ?,turn,ref,position,time,kind,status,label,detail FROM steps WHERE thread=? AND turn=? ORDER BY position,id`,
        to.id,from,turn).changes
      s.run('INSERT OR IGNORE INTO step_images(thread,turn,ref,file) SELECT ?,turn,ref,file FROM step_images WHERE thread=? AND turn=?',to.id,from,turn)
      s.run('INSERT INTO turns(thread,turn,stamp,meta) VALUES(?,?,?,?)',to.id,turn,stamp,json(meta))
      return {added,missing:0,files:meta.files,steps}
    })
  }
  saveStep(thread,turn,{ref,position,time,kind,status='',label,detail},resuming=false){
    const raw=JSON.stringify(detail)
    const hash=digest(raw)
    // La clé étrangère d'une étape identique atteste déjà sa sortie. Sur un
    // tour repris, relire chaque gros résultat disperse les accès sur le disque.
    const known=resuming&&this.s.one('SELECT 1 FROM steps WHERE thread=? AND turn=? AND ref=? AND detail=?',thread,turn,ref,hash)
    if(!known&&!this.s.one('SELECT 1 FROM outputs WHERE hash=?',hash))
      this.s.run('INSERT INTO outputs(hash,bytes) VALUES(?,?)',hash,deflateRawSync(raw,{level:1}))
    this.s.run(`INSERT INTO steps(thread,turn,ref,position,time,kind,status,label,detail) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(thread,turn,ref) DO UPDATE SET position=excluded.position,time=excluded.time,kind=excluded.kind,
      status=excluded.status,label=excluded.label,detail=excluded.detail
      WHERE (position,time,kind,status,label,detail) IS NOT
        (excluded.position,excluded.time,excluded.kind,excluded.status,excluded.label,excluded.detail)`,
      thread,turn,ref,position,time,kind,status,label.slice(0,200),hash)
  }
  beforeEvents(thread,turn,before){
    const rows=this.s.all(`SELECT position AS seq,time,kind AS type,detail FROM steps
      WHERE thread=? AND turn=? AND position<? ORDER BY position,id`,thread,turn,before)
    return rows.map(({seq,time,type,detail})=>{
      if(type!=='note')return {seq,time,type}
      const out=this.s.one('SELECT bytes FROM outputs WHERE hash=?',detail)
      const note=out&&unpack(out.bytes)
      return {seq,time,type,text:note?.text||note?.notice||''}
    })
  }
  // Les deux derniers textes d'une mission, de part et d'autre de sa dernière opération.
  closing(thread,turn){
    const rows=this.s.all('SELECT position,kind,detail FROM steps WHERE thread=? AND turn=? ORDER BY position DESC,id DESC LIMIT 400',thread,turn)
    const last=rows.findIndex(r=>r.kind!=='note')
    const cut=last<0?rows.length:last
    const first=rows.findIndex((r,i)=>i>cut&&r.kind==='note')
    const stop=first<0?-1:rows.findIndex((r,i)=>i>first&&r.kind!=='note')
    const read=list=>list.reverse().map(r=>String(unpack(this.s.one('SELECT bytes FROM outputs WHERE hash=?',r.detail).bytes)?.text||'')).join('')
    return {after:read(rows.slice(0,cut)),before:first<0?'':read(rows.slice(first,stop<0?rows.length:stop)),from:last<0?0:rows[last].position+1}
  }
  // Les derniers passages d'abord. Un long travail se remonte par morceaux.
  story({id,turn,before=null,cuts=[]},size=60){
    const rows=this.s.all(`SELECT id,position,time,kind,status,label,detail FROM steps WHERE thread=? AND turn=? AND position<? ORDER BY position,id`,
      id,turn,before??Number.MAX_SAFE_INTEGER)
    const seen=new Map(this.s.all('SELECT ref,file,f.name FROM step_images i JOIN files f ON f.id=i.file WHERE i.thread=? AND i.turn=?',id,turn).map(r=>[r.ref,{id:r.file,name:r.name}]))
    if(seen.size)for(const r of this.s.all('SELECT id,ref FROM steps WHERE thread=? AND turn=?',id,turn))if(seen.has(r.ref)){
      const row=rows.find(x=>x.id===r.id)
      if(row)row.image=seen.get(r.ref)
    }
    // Couper entre deux passages, jamais au milieu d'un groupe.
    const starts=[]
    rows.forEach((r,i)=>{if(!i||r.kind==='assistant_message'||rows[i-1].kind==='assistant_message')starts.push(i)})
    const at=starts.length>size?starts.at(-size):0
    const read=hash=>{
      const out=this.s.one('SELECT bytes FROM outputs WHERE hash=?',hash)
      return out&&unpack(out.bytes)
    }
    for(const row of rows.slice(at)){
      if(row.kind!=='file_change')continue
      const value=read(row.detail)
      if(value&&!value.expired)row.file=changeInfo({path:value.fileName,revision:row.detail,diff:value.diffStr})
    }
    // Une seule lecture du tour et une seule limite, quel que soit le nombre de consignes.
    if(cuts.length){
      let first=at
      return {sections:[...cuts,Infinity].map(end=>{
        const start=first
        while(first<rows.length&&rows[first].position<end)first++
        return tell(rows.slice(start,first),read)
      })}
    }
    return {blocks:tell(rows.slice(at),read),before:at?rows[at].position:null}
  }
  // Toutes les images montrées entre deux questions, dans l'ordre d'apparition.
  shown({id,file}){
    const rows=[...this.s.all(`SELECT i.file AS id,f.name,p.time,p.position AS rank,p.detail FROM step_images i JOIN files f ON f.id=i.file
        JOIN steps p ON p.thread=i.thread AND p.turn=i.turn AND p.ref=i.ref WHERE i.thread=?`,id),
      ...this.s.all(`SELECT json_extract(j.value,'$.id') AS id,json_extract(j.value,'$.name') AS name,m.time,CASE m.role WHEN 'user' THEN -1 ELSE 1e12 END AS rank
        FROM messages m,json_each(m.files) j WHERE m.thread=? AND json_extract(j.value,'$.mime') LIKE 'image/%' AND json_extract(j.value,'$.missing') IS NULL`,id)]
      .sort((a,b)=>a.time-b.time||a.rank-b.rank)
    const chosen=rows.findLast(r=>r.id===file)
    if(!chosen)return []
    const start=this.s.one("SELECT max(time) t FROM messages WHERE thread=? AND role='user' AND time<=?",id,chosen.time)?.t??0
    const end=this.s.one("SELECT min(time) t FROM messages WHERE thread=? AND role='user' AND time>?",id,chosen.time)?.t??Infinity
    const seen=new Set(),versions=new Map()
    return rows.filter(r=>r.time>=start&&r.time<end&&!seen.has(r.id)&&seen.add(r.id)).map(r=>{
      const item={id:r.id,name:r.name}
      const record=r.detail&&this.s.one('SELECT bytes FROM outputs WHERE hash=?',r.detail)
      const source=record&&unpack(record.bytes)?.imageSource
      if(source?.version===1&&source.key){
        if(versions.has(source.key))item.before=versions.get(source.key)
        versions.set(source.key,r.id)
      }
      return item
    })
  }
  saveImage(thread,turn,ref,file){
    this.s.run('INSERT OR REPLACE INTO step_images(thread,turn,ref,file) VALUES(?,?,?,?)',thread,turn,ref,file)
  }
  steps({id,turn,offset,first=0,last=Number.MAX_SAFE_INTEGER}){
    const from=offsetOf(offset)
    const rows=this.s.all(`SELECT id,time,kind,status,label FROM steps WHERE thread=? AND turn=? AND position BETWEEN ? AND ?
      ORDER BY position,id LIMIT ? OFFSET ?`,id,turn,first,last,pageSize+1,from)
    const more=rows.length>pageSize
    if(more)rows.pop()
    for(const row of rows)if(row.kind==='dynamic_tool')row.label=names[delegation(row.label)]||row.label
    return {rows,next:more?from+pageSize:null,meta:this.s.one('SELECT meta FROM turns WHERE thread=? AND turn=?',id,turn)?.meta}
  }
  publications(id,turn){
    return this.s.all(`SELECT id FROM steps WHERE thread=? AND turn=? AND kind='dynamic_tool'
      AND status='completed' AND label='t3-code.html_render' ORDER BY position,id`,id,turn).map(r=>r.id)
  }
  detail({id,event,turn,seq,offset}){
    const row=turn!==undefined&&Number.isSafeInteger(seq)
      ?this.s.one('SELECT bytes AS detail FROM steps JOIN outputs ON hash=detail WHERE thread=? AND turn=? AND position=? ORDER BY id DESC LIMIT 1',id,turn,seq)
      :this.s.one('SELECT bytes AS detail FROM steps JOIN outputs ON hash=detail WHERE thread=? AND id=?',id,event)
    requireThat(row,'Cette étape ne fait pas partie de cette conversation.')
    // Une page peut parcourir plusieurs champs. La taille est bornée aussi
    // pour les outils qui ont produit un seul très grand bloc de texte.
    const data=unpack(row.detail)
    if(data?.expired===true){
      return {notice:String(data.notice||'Sortie technique brute purgée automatiquement selon votre règle de conservation.'),expired:true,next:null}
    }
    return portion(data,offset)
  }
  saveMessage(thread,{role,body,time,files,meta}){
    const old=this.s.one(`SELECT id,body FROM messages WHERE thread=? AND
      json_extract(meta,'$.sourceId') IS NOT NULL AND json_extract(meta,'$.sourceId')=?`,thread,meta.sourceId)
    if(!old) {
      this.s.run('INSERT INTO messages(thread,role,body,time,files,meta) VALUES(?,?,?,?,?,?)',
        thread,role,body,time,json(files),json(meta))
      return 1
    }
    this.s.run(`UPDATE messages SET role=?,body=?,time=?,files=?,meta=?,
      summary=CASE WHEN body=? THEN summary ELSE NULL END WHERE id=?`,role,body,time,json(files),json(meta),body,old.id)
    return 0
  }
  // Réutiliser la recherche plein texte du bureau, puis ouvrir le passage
  // au lieu de renvoyer le dernier message du fil pour chaque occurrence.
  find({id,query='',offset,humans=false},terminal){
    const q=query.trim().slice(0,140)
    requireThat(humans||q.length>=3,'Saisissez au moins trois caractères.')
    const args=[id]
    let filter=humans?" AND m.role='user'":''
    if(q.length>=3){
      // Le fil est déjà imposé par m.thread. Le moteur de recherche ne doit
      // pas relire le corps de chaque occurrence des autres conversations.
      filter+=' AND m.id IN (SELECT rowid FROM search WHERE search MATCH ?)'
      args.push('"'+q.replaceAll('"','""')+'"')
    }
    const start=offsetOf(offset)
    let sql=`SELECT m.id,m.role,m.time,substr(m.body,max(1,instr(fold(m.body),fold(?))-45),180) AS snippet
      FROM messages m WHERE m.thread=?`+filter
    if(terminal){
      sql=`SELECT *,NULL AS terminalSeq FROM (${sql}) UNION ALL
        SELECT NULL,role,time,substr(body,max(1,instr(fold(body),fold(?))-45),180),seq
        FROM terminal_turns WHERE contact=? AND scope=?`+(humans?" AND role='user'":'')
      args.push(q,terminal.contact,terminal.scope)
      if(q.length>=3){
        sql+=' AND rowid IN (SELECT rowid FROM terminal_search WHERE terminal_search MATCH ?)'
        args.push('"'+q.replaceAll('"','""')+'"')
      }
    }
    const rows=this.s.all(sql+' ORDER BY time DESC,id DESC'+(terminal?',terminalSeq DESC':'')+' LIMIT 26 OFFSET ?',q,...args,start)
    return {rows:rows.slice(0,25),next:rows.length>25?start+25:null}
  }
}
