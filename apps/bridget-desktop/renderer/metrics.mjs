import { state as s,agent,esc,button,stamp } from './ui.mjs'
import { engineName,modelLabel } from './picker.mjs'
import { stations } from './client.mjs'
import { hourly } from './stats.mjs'

const formatter=new Intl.NumberFormat('fr-FR')
const short=new Intl.NumberFormat('fr-FR',{notation:'compact',maximumFractionDigits:1})
const usd=new Intl.NumberFormat('fr-FR',{minimumFractionDigits:2,maximumFractionDigits:2})
const percent=new Intl.NumberFormat('fr-FR',{maximumFractionDigits:1})
const date=new Intl.DateTimeFormat('fr-FR',{timeZone:'UTC',day:'numeric',month:'short'})
const longDate=new Intl.DateTimeFormat('fr-FR',{timeZone:'UTC',day:'numeric',month:'long',year:'numeric'})
export const number=n=>formatter.format(n)
export const compact=n=>short.format(n)
export const money=n=>!Number.isFinite(n)?'Non chiffré':(n>0&&n<.01?'Moins de 0,01':usd.format(n))+' $'
export const share=(n,all)=>n==null||!all?'':(n>0&&n*100/all<.1?'< 0,1':percent.format(100*n/all))+' %'
export const plural=(n,word,multiple=word+'s')=>number(n)+' '+(n>1?multiple:word)
export const labelOfEngine=id=>!id||id==='other'?'Autre moteur':engineName(id)
export function labelOfAgent(id){
  const a=agent(id)
  if(!a)return 'Agent non identifié'
  const project=s.projects.find(p=>p.id===a.project)
  const duplicate=s.agents.some(x=>x.id!==a.id&&x.name===a.name)
  return duplicate&&project?a.name+' · '+project.name:a.name
}
export const labelOfMachine=id=>stations?.stations.find(p=>p.id===id)?.label||id||'Poste non identifié'
export function periodLabel(d,key,long=false){
  if(!key)return ''
  const ms=Date.parse(key.slice(0,10)+'T00:00:00Z')
  const day=(long?longDate:date).format(ms)
  const hour=hourly(d)?Number(key.slice(11))+' h':''
  return hour?(long?day+' à '+hour+' UTC':hour):day
}
export function dimensionLabel(d,key,v){
  if(key==='agent')return labelOfAgent(v)
  if(key==='machine')return labelOfMachine(v)
  if(key==='project')return v||'Projet non identifié'
  if(key==='day')return periodLabel(d,v,true)
  if(key==='model')return v&&v!=='indisponible'?modelLabel(v):'Modèle non identifié'
  if(key==='provider')return labelOfEngine(v)
  if(key==='task')return describeMission(d.byId.get(v))
  return v
}
export const stepLabel=name=>name&&!/^[a-f0-9-]{25,}$/i.test(name)?name:''
export function describeMission(m){
  if(!m)return 'Mission non identifiée'
  const name=m.link?.agent?labelOfAgent(m.link.agent):m.project||labelOfEngine(m.engine)
  const ts=m.created||m.measured
  return [name,stepLabel(m.step),ts?stamp(ts*1000):''].filter(Boolean).join(' · ')
}
export const groupButtons=(action,items,current,title)=>'<div class="ovSwitch" role="group" aria-label="'+esc(title)+'">'+
  Object.entries(items).map(([v,label])=>button(action,'',label,title+'. '+label+'.','',v,'aria-pressed="'+(v===String(current))+'"')).join('')+'</div>'
export const periods=()=>groupButtons('period',{1:'24 h',7:'7 j',30:'30 j',90:'90 j'},s.period,'Période glissante')
export const promptTools=(key,title,tip)=>stations?.tools||stations?.toolsOrigin?button('manage','SlidersHorizontal',title,tip,'outlined small',key):''
export function proof(link){
  if(!link)return 'Aucun échange vérifié sur ce poste.'
  const why={multiple:'Plusieurs demandes possibles.',owner:'L’agent et son fil sont connus.',parent:'La mission parente identifie le fil.',
    passage:'Le message n’est pas disponible.',conflict:'Références contradictoires.',unreadable:'Détail incomplet.'}
  if(!link.message)return (why[link.why]||'Le fil est identifié.')+' Aucune réponse précise ne peut être attribuée.'
  if(link.focus==='work')return 'Le journal identifie ce travail. Impossible de le rattacher à une seule question.'
  return link.proof==='native'?'Le reçu du bureau identifie la demande.':link.proof==='both'?'La demande et son reçu désignent ce passage.':
    link.proof==='receipt'?'Le reçu de mission désigne ce passage.':'La référence d’admission identifie la demande.'
}
export const reach=m=>m?.link?button('reachMission','MessagesSquare',!m.link.message?'Ouvrir le fil':m.link.focus==='work'?'Voir le travail':m.link.focus==='question'?'Voir la demande':'Voir le passage',
  proof(m.link)+' Retrouver l’échange sans renvoyer le message.','outlined small',m.id):''
