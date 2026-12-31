// Le récit d'un tour : les phrases de l'agent, et entre elles des groupes
// d'opérations résumés. Les commandes complètes se lisent à la demande.
const hidden=new Set(['checkpoint','thread_created'])
const readers=/^(?:read|grep|glob|ls|notebookread|view|view_file|list_dir|grep_search|toolsearch)$/i
const writers=/^(?:edit|write|multiedit|notebookedit|apply_patch|write_to_file|replace_file_content)$/i
const web=/^(?:websearch|webfetch|read_url_content|search_web)$/i
export function family(kind,label=''){
  if(kind==='command_execution'||kind==='command')return 'command'
  if(kind==='file_change'||kind==='file')return 'edit'
  if(kind==='file_search')return 'read'
  if(kind==='web_search')return 'web'
  if(kind==='subagent')return 'agent'
  if(kind==='todo_list')return 'plan'
  if(kind==='compaction')return 'compact'
  if(kind==='error')return 'error'
  if(kind==='approval_request'||kind==='user_input_request')return 'question'
  const name=label.trim()
  if(readers.test(name))return 'read'
  if(writers.test(name))return 'edit'
  if(web.test(name))return 'web'
  if(/^(?:task|agent)$/i.test(name)||/bridget.*delegat|sous-agent/i.test(name))return 'agent'
  return 'tool'
}
// Le début d'une commande composée ne dit que le dossier. Montrer l'action.
export function shortLabel(label=''){
  let text=label.replace(/\s+/gu,' ').trim()
  for(let i=0;i<4;i++){
    const next=text.replace(/^(?:set -\w+|cd (?:"[^"]*"|'[^']*'|[^\s;&]+)|[A-Za-z_]+=(?:"[^"]*"|'[^']*'|\$\([^)]*\)|[^\s;&]*))\s*(?:;|&&)?\s+/u,'')
    if(next===text||!next)break
    text=next
  }
  return text.slice(0,140)
}
const failing=new Set(['failed'])
const active=new Set(['running','pending','queued'])
export function tell(rows,open){
  const blocks=[]
  for(const r of rows){
    if(hidden.has(r.kind))continue
    if(r.kind==='assistant_message'){
      blocks.push({type:'say',id:r.id,time:r.time,hash:r.detail})
      continue
    }
    let g=blocks.at(-1)
    if(g?.type!=='work'||!!r.file!==!!g.files)blocks.push(g={type:'work',id:r.id,time:r.time,from:r.position,to:r.position,n:0,counts:{},failed:0,images:[]})
    const kind=family(r.kind,r.label)
    g.to=r.position
    g.n++
    g.counts[kind]=(g.counts[kind]||0)+1
    if(failing.has(r.status))g.failed++
    g.last={kind,label:shortLabel(r.label),running:active.has(r.status)}
    if(r.file){
      g.files??=[]
      g.files.push(r.file)
    }
    if(r.image)g.images.push(r.image)
  }
  return blocks.map(b=>{
    if(b.files){
      b.counts.edit=new Set(b.files.map(f=>f.path)).size
      if(b.files.every(f=>Number.isInteger(f.added)))b.lines={added:b.files.reduce((n,f)=>n+f.added,0),removed:b.files.reduce((n,f)=>n+f.removed,0)}
      delete b.files
    }
    if(b.type!=='say')return b
    const {hash,...rest}=b
    return {...rest,text:String(open(hash)?.text||'').trim()}
  }).filter(b=>b.type==='work'||b.text)
}

// Certains moteurs rendent tout le texte du tour : les phrases écrites pendant
// le travail, collées avant la conclusion. Retrouver où commence la conclusion
// à partir du journal. Sans correspondance exacte, garder la réponse entière.
const squeeze=text=>text.replace(/\s+/g,'')
const NOTE_ONLY=200,REPORT=600
function startOf(body,tail){
  let at=body.length
  for(let i=tail.length-1;i>=0;i--){
    do at--;while(at>=0&&/\s/.test(body[at]))
    if(at<0||body[at]!==tail[i])return -1
  }
  return at
}
export function conclusion(body,{before='',after=''}){
  const tail=squeeze(after),previous=squeeze(before)
  if(!tail)return null
  const start=startOf(body,tail)
  if(start<0)return null
  const head=body.slice(0,start).trim(),end=body.slice(start).trim()
  if(!head)return end
  if(!previous||!squeeze(head).endsWith(previous))return null
  // Un rapport suivi d'une dernière vérification et d'un mot de fin reste visible.
  if(end.length<NOTE_ONLY&&before.trim().length>REPORT)return before.trim()+'\n\n'+end
  return end
}
