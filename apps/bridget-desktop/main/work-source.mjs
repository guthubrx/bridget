import {uuid} from './validation.mjs'

const validDirectId=id=>typeof id==='string'&&id.length>0&&id.length<=160&&
  !id.startsWith('thread-notice:')&&!/[\p{Cc}\p{Cf}\s]/u.test(id)

// Seule la projection ajoutée par le relais est admise. Aucune lecture du texte.
export function workSource(entry,address){
  const source=entry?.workSource
  if(!entry||!uuid(address)||entry.payload?.private||entry.payload?.expired||
     typeof source?.name!=='string'||typeof source.collective!=='boolean'||typeof source.receiptOnly!=='boolean')return
  const name=source.name.trim()
  if(!name||name.length>128||uuid(name)||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name))return
  if(source.collective){
    const [prefix,thread,agent,round,...extra]=String(entry.message_id).split(':')
    if(prefix!=='thread-notice'||!uuid(thread)||agent!==address||!/^[1-9]\d*$/.test(round)||extra.length)return
  }else if(!validDirectId(entry.message_id))return
  return {name,collective:source.collective,receiptOnly:source.receiptOnly}
}

export function terminalSource(entry,address,now,at){
  const source=workSource(entry,address)
  if(!source||!at||at>now+5000||now-at>1800000)return
  if(source.receiptOnly&&entry.event==='turn_start'&&now-at<60000)
    return {text:'Message de '+source.name+(source.collective?' · Fil collectif':''),until:at+60000}
  if(!source.receiptOnly&&['prompt_dispatched','update','reasoning'].includes(entry.event))
    return {text:'Travaille pour '+source.name+(source.collective?' · Fil collectif':''),until:at+1800000}
}
