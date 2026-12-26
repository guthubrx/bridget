export const glyphs=['Layers','Folder','UserRound','Compass','Map','Box','Car','TrainFront','Building2','Mountain','Route','Factory','Network','Server','Monitor','Wrench','Hammer','PenTool','FileText','Newspaper','Mic','Music','Headphones','BookOpen','ChartColumn','FlaskConical','Shield','KeyRound','Search','Camera','Star','Flag']
export function ancestry(tree,type,id,label){
  const chain=[]
  const add=(kind,row)=>{if(row)chain.push({key:kind+':'+row.id,name:row.name})}
  const a=type==='agent'?tree.agents.find(x=>x.id===id):null
  add('agent',a)
  if(a){
    const labels=(tree.agentLabels||[]).filter(row=>row.agent===id)
    const source=labels.find(row=>row.label===label)||(labels.length===1?labels[0]:null)
    if(source)chain.push(...ancestry(tree,'label',source.label))
  }
  const groups=type==='label'?tree.labels:tree.groups
  let gid=type==='group'||type==='label'?id:a?.groupId
  let pid=type==='project'?id:a?.project
  const seen=new Set()
  while(gid&&!seen.has(gid)){
    seen.add(gid)
    const group=groups?.find(x=>x.id===gid)
    if(!group)break
    add(type==='label'?'label':'group',group)
    pid??=group.project
    gid=group.parent
  }
  const repo=tree.projects.find(x=>x.id===pid)
  add('project',repo)
  const business=type==='bp'?id:a?.business_project||repo?.business_project
  add('bp',tree.businessProjects?.find(x=>x.id===business))
  return chain
}
export function identify(chain,read){
  for(const entry of chain){
    const symbol=read(entry.key)
    if(glyphs.includes(symbol))return {...entry,symbol}
  }
  return null
}
export function projectOf(tree,a){
  const p=tree.projects.find(x=>x.id===a.project)
  return tree.businessProjects?.find(b=>b.id===(a.business_project||p?.business_project))?.name||p?.name||'Sans projet'
}

export const tones=['auto','blue','violet','green','amber','rose','teal','slate']
export function resolveMark(tree,type,id,label,previous=()=>null,skip=false){
  const chain=ancestry(tree,type,id,label)
  for(const entry of chain.slice(skip?1:0)){
    const record=tree.marks?.[entry.key]
    if(record?.mark)return {...entry,...record.mark,revision:record.revision}
    // Un retrait confirmé empêche la réapparition d'une ancienne préférence locale.
    if(record)continue
    const symbol=previous(entry.key)
    if(glyphs.includes(symbol))return {...entry,kind:'glyph',value:symbol,legacy:true}
  }
  return null
}
