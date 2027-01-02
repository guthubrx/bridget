const { contextBridge, ipcRenderer } = require('electron')
const methods = [
 'transferInfo','prepareTransfer','commitTransfer','resumeTransfer','abortTransfer',
 'stations','vault','vaultOpen','displayPosts','browserControl','devices','deviceCode','devicePolicy','deviceRevoke','changes','upload','uploadPart','overview','subscription','limitChange',
 'findMessages','messageBody','archivedAgents','steps','publication','resultCatalogue','stepDetail','story','shownImages','fork','held','archiveList','archiveImport','syncControl','syncStatus','savePiece',
 'tree','project','createProject','editProject','group','ungroup','label','unlabel','setAgentLabels','reorderTree','markPicture','markUpdate','publicationInfo','setQuickAccess','terminalOptions','terminalModel','promoteMessage','businessProject','assignBusinessProject','agent','newThread','missionDialogue','migrationPreview','limitInfo','profileMailbox','profileWakeInfo','profileWake','startConversation','thread','list','editThread','removeThread','draft','changeTarget','back',
 'send','receipt','inspect','intervene','context','openFiles','attach','preview','previewAsset','readCode','writeCode','appendExcerpt','browser','layouts','codeReceipt','piece','pieceData','piecePreview','pieceThumb','folder','folders','diff','terminal','input',
 'settings','view','inbox','attachIncoming','seen','alertsRead','catalogue','directory','subagents','agentDiscussions','rights','advisors','maintainer','types','spawn','connect','questions',
 'decision','decisionResult','confirm','models','voices','briefModels','prepareBrief','voicePrefs','agentVoice','voiceFollow','pronunciations','pronounce','unpronounce','sayWord','transform','speak','items','link','knowledge','searchKnowledge','suggest','source','iris',
 'silenioStatus','silenioSetKey','silenioClearKey','silenioSaveScope','silenioPreview','previewProtected','sendProtected','silenioForget','silenioRestoreMessage',
 'diagnostics','storageMaintenance','gitCheckpoints',
 'page','pageBounds','diffusion','external','openDocument','revealDocument','closeReady','copy','ready','version'
]
const data=Object.fromEntries(methods.map(name=>[name,async(params={})=>{
  const result=await ipcRenderer.invoke('desktop:call',name,params)
  if(!result.ok)throw Error(result.error)
  return result.value
}]))
// Un clic réel sur le micro autorise une seule prise pendant cet événement.
// Aucune méthode de capture dans la liste des appels distants.
if(process.argv.includes('--bridget-voix')){
  let gesture=false
  window.addEventListener('click',event=>{
    gesture=event.isTrusted&&!!event.target.closest?.('button.dictationButton[data-act="dictate"]:not(:disabled)')
    if(gesture)setTimeout(()=>{gesture=false},0)
  },true)
  data.dictateNative=()=>{
    if(!gesture||!navigator.userActivation.isActive)throw Error('Cliquez sur le micro pour dicter.')
    gesture=false
    return ipcRenderer.invoke('desktop:dictation','listen')
  }
  data.cancelDictation=()=>ipcRenderer.invoke('desktop:dictation','cancel')
}
contextBridge.exposeInMainWorld('desktop',Object.freeze({
 ...data,
 async remote(name,params,station){
   if(!methods.includes(name)||!station)throw Error('Commande indisponible.')
   const result=await ipcRenderer.invoke('desktop:call',name,params,station)
   if(!result.ok)throw Error(result.error)
   return result.value
 },
 listen(fn){
   const handler=(_event,change)=>fn(change)
   ipcRenderer.on('desktop:change',handler)
   return ()=>ipcRenderer.removeListener('desktop:change',handler)
 }
}))
