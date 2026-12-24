import { $,esc,clamp,doAction } from './ui.mjs'
import { amount,hourly } from './stats.mjs'
import { compact,number,money,periodLabel,labelOfEngine } from './metrics.mjs'

const engines=['codex','claude','antigravity','gemini','cursor','glm','ollama','other']
export const tone=id=>'toneEngine'+Math.max(0,engines.indexOf(id))
const coordinate=(idx,last)=>idx*1000/Math.max(1,last)
function limit(max){
  if(!max)return 4
  const unit=Math.pow(10,Math.floor(Math.log10(max/4)))
  return Math.ceil(max/(unit*4))*unit*4
}
function line(values,top,id){
  let path='',dots='',previous=false
  for(const [i,n] of values.entries()){
    if(n===null){previous=false;continue}
    const x=coordinate(i,values.length-1).toFixed(2),y=(200*(1-n/top)).toFixed(2)
    path+=(previous?'L':'M')+x+' '+y
    if(values.length<=32||!previous||values[i+1]===null)dots+='M'+x+' '+y+'h.001'
    previous=true
  }
  return '<g class="'+tone(id)+'"><path vector-effect="non-scaling-stroke" d="'+path+'"/>'+
    (dots?'<path class="ovNodeEdges" vector-effect="non-scaling-stroke" d="'+dots+'"/><path class="ovNodes" vector-effect="non-scaling-stroke" d="'+dots+'"/>':'')+'</g>'
}
export function chart(d,graph,cost,selected){
  const {points,engines}=graph
  const lines=engines.filter(t=>!cost||t.cost!==null).map(({key})=>{
    const values=points.map(p=>{
      const g=p.byEngine.get(key)
      return g?amount(g,cost):0
    })
    return {key,values}
  })
  const max=limit(Math.max(0,...lines.flatMap(r=>r.values)))
  const ticks=Array.from({length:5},(_,i)=>'<span style="top:'+i*25+'%">'+esc(compact(max*(4-i)/4))+(cost?' $':'')+'</span>').join('')
  const last=points.length-1
  const xMarks=Array.from(new Set(Array.from({length:Math.min(7,points.length)},(_,i)=>Math.round(i*last/Math.min(6,last)))))
  const dates=xMarks.map((k,i)=>'<span class="'+(i%2?'even':'')+'" style="left:'+coordinate(k,last)/10+'%">'+
    esc(periodLabel(d,points[k].key))+'</span>').join('')
  const cursor=Math.max(0,points.indexOf(selected))
  return '<div class="ovPlot"><div class="ovScale" aria-hidden="true">'+ticks+'</div><div class="ovGraph">'+
    '<svg viewBox="0 0 1000 200" preserveAspectRatio="none" aria-hidden="true">'+lines.map(r=>line(r.values,max,r.key)).join('')+'</svg>'+
    '<div class="ovXAxis" aria-hidden="true">'+dates+'</div><div class="ovCursor" hidden></div>'+
    '<input aria-label="Explorer les '+(hourly(d)?'heures':'jours')+' en temps universel. Flèches pour parcourir, Entrée pour le détail." class="ovExplore" type="range" min="0" max="'+last+'" value="'+cursor+'">'+
    '<div class="ovTip" hidden></div></div></div>'
}
export function wireChart(area,d,graph,cost){
  const root=$('.ovGraph',area)
  if(!root)return
  const control=$('.ovExplore',root),tip=$('.ovTip',root),cursor=$('.ovCursor',root)
  const {points}=graph
  const say=t=>cost?money(t.cost):number(t.tokens)+' jetons'
  let active=-1
  const hide=()=>{cursor.hidden=tip.hidden=true;active=-1}
  function show(i){
    if(i===active)return
    active=i
    const p=points[i]
    const date=periodLabel(d,p.key,true)
    const details=Array.from(p.byEngine,([id,t])=>[id,labelOfEngine(id),say(t)])
    const total=p.count?say(p):'Aucune mesure'
    control.setAttribute('aria-valuetext',[date,total,...details.map(([,label,n])=>label+' '+n)].join(', '))
    control.value=i
    cursor.hidden=tip.hidden=false
    const pos=coordinate(i,points.length-1)/10
    cursor.style.left=pos+'%'
    tip.innerHTML='<strong>'+esc(date)+'</strong><b>'+esc(total)+'</b>'+details.map(([id,label,n])=>
      '<span><i class="ovDot '+tone(id)+'"></i>'+esc(label)+'</span><span>'+esc(n)+'</span>').join('')+
      '<small>Clic ou Entrée pour le détail</small>'
    const x=root.clientWidth*pos/100
    tip.style.left=clamp(x+(pos<=50?12:-12-tip.offsetWidth),-35,root.clientWidth-tip.offsetWidth+10)+'px'
  }
  const position=e=>{
    const bounds=root.getBoundingClientRect()
    return clamp(Math.round((e.clientX-bounds.left)/bounds.width*(points.length-1)),0,points.length-1)
  }
  control.onfocus=()=>show(+control.value)
  control.oninput=()=>show(+control.value)
  control.onpointermove=e=>show(position(e))
  control.onpointerleave=hide
  control.onblur=hide
  const open=()=>doAction('pickDay',points[+control.value].key)
  control.onclick=e=>{if(e.detail)show(position(e));open()}
  control.onkeydown=e=>{
    if(e.key==='Enter'||e.key===' '){e.preventDefault();open()}
    if(e.key==='Escape'){e.preventDefault();hide();control.blur()}
  }
}
