// Ne pas arrondir un réglage existant lors d'un changement d'unité.
export const units=[['3600','Heures'],['60','Minutes'],['1','Secondes']]
export function durationField(seconds){
  if(seconds==null)return {unit:'3600',value:''}
  const unit=units.find(([n])=>seconds%Number(n)===0)[0]
  return {unit,value:seconds/Number(unit)}
}

export function asSeconds(value,unit){
  const seconds=value*Number(unit)
  if(!units.some(([n])=>n===unit)||!Number.isSafeInteger(value)||value<1||!Number.isSafeInteger(seconds))
    throw Error('Indiquez une durée entière positive. Pour retirer la limite, choisissez Désactiver.')
  return seconds
}

export function describeLimit(choice,rule){
  if(choice.mode==='inherit')return 'Hériter'
  if(choice.mode==='off')return 'Sans plafond'
  const n=choice.value
  const label=choice.mode==='limit'?'Limiter à ':rule==='work_seconds'?'Prévenir après ':'Prévenir au-delà de '
  if(rule!=='work_seconds')return label+n.toLocaleString('fr-FR')+(n===1?' message':' messages')
  return label+secondsLabel(n)
}

export function secondsLabel(n){
  return [n>=3600?Math.floor(n/3600).toLocaleString('fr-FR')+' h':'',
    n%3600>=60?Math.floor(n%3600/60)+' min':'',n%60?n%60+' s':''].filter(Boolean).join(' ')
}
