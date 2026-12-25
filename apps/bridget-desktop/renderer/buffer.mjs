// Ne retenir que le temps de préparation estimé, plafonné pour les réseaux lents.
export async function runway(duration,started,requests){
  const waits=requests.filter(Boolean)
  if(!waits.length)return
  const estimate=Math.max(200,performance.now()-started)
  const budget=Math.min(4500,Math.max(0,estimate*1.35-duration*1000))
  if(!budget)return
  let timer
  try{
    await Promise.race([Promise.allSettled(waits),new Promise(resolve=>{timer=setTimeout(resolve,budget)})])
  }finally{clearTimeout(timer)}
}
