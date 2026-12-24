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
    if(g?.type!=='work')blocks.push(g={type:'work',id:r.id,time:r.time,from:r.position,to:r.position,n:0,counts:{},failed:0,images:[]})
    const kind=family(r.kind,r.label)
    g.to=r.position
    g.n++
    g.counts[kind]=(g.counts[kind]||0)+1
    if(failing.has(r.status))g.failed++
    g.last={kind,label:shortLabel(r.label),running:active.has(r.status)}
    if(r.image)g.images.push(r.image)
  }
  return blocks.map(b=>{
    if(b.type!=='say')return b
    const {hash,...rest}=b
    return {...rest,text:String(open(hash)?.text||'').trim()}
  }).filter(b=>b.type==='work'||b.text)
}
