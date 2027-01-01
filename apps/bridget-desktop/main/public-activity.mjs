import {scanSecrets} from '../renderer/secret-text.mjs'

// Les titres sont les libellés des clients. Ni un journal brut ni le
// contenu d'une pensée ne peuvent servir d'indication de progression.
export function publicTitle(value){
  if(typeof value!=='string'||value.length>160||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))return ''
  const text=value.trim()
  return text&&scanSecrets(text).text===text?text:''
}

const summaries=new Set(['run_command','read_file','edit_file','write_file','invoke_subagent','call_mcp_tool'])
const descriptions=new Set(['Bash','Agent','Task','TaskCreate','TaskUpdate'])
export function publicActivity(p){
  if(p.private||p.expired)return {}
  if(p.kind==='plan'&&Object.hasOwn(p,'active_step'))return {step:publicTitle(p.active_step)}
  if(p.kind!=='tool')return {}
  const name=p.name||p.tool
  const plan=name==='update_steps'||name==='TodoWrite'
  const failed=['failed','declined','cancelled'].includes(p.status)||p.state==='failed'
  if(failed)return plan?{step:''}:{}
  const published=publicTitle(p.public_title)
  if(published)return plan?{step:published}:{caption:published}
  if(!plan&&!summaries.has(name)&&!descriptions.has(name))return {}
  // Anciennes versions et terminaux encore ouverts. Seul un champ
  // explicitement prévu pour le libellé est lu, jamais le texte de repli.
  let input
  if(typeof p.detail==='string'&&p.detail.length<=65536){
    try{input=JSON.parse(p.detail)}catch{ /* Argument incomplet. */ }
  }
  if(plan){
    const rows=name==='TodoWrite'?input?.todos:input?.steps
    const active=Array.isArray(rows)?rows.filter(row=>row?.status==='in_progress'):[]
    const row=active.length===1?active[0]:null
    return {step:publicTitle(name==='TodoWrite'?row?.activeForm||row?.content:row?.title)}
  }
  const caption=publicTitle(summaries.has(name)?input?.toolSummary:
    name==='TaskCreate'||name==='TaskUpdate'?input?.activeForm||input?.subject:input?.description)
  return caption?{caption}:{}
}
