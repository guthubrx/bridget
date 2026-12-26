// Avant tout affichage, y compris si le service est indisponible au rechargement.
try{
  if(sessionStorage.getItem('bridget.diffusion')==='1')document.documentElement.dataset.diffusion=''
}catch{ /* L'activation exige que le navigateur conserve la protection. */ }
