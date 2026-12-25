// Le portail ne sert ce contrôle sur le formulaire qu’à l’arrivée depuis un autre site.
fetch('./session',{credentials:'same-origin',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(6000)})
  .then(async response=>{
    if(response.ok&&(await response.json()).associated===true)location.replace(location.href.split('#')[0])
  }).catch(()=>{})
