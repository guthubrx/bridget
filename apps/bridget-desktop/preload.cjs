const { contextBridge, ipcRenderer } = require('electron')
const methods = [
 'transferInfo','prepareTransfer','commitTransfer','resumeTransfer','abortTransfer',
 'stations','vault','vaultOpen','displayPosts','devices','deviceCode','devicePolicy','deviceRevoke','changes','upload','uploadPart','overview','subscription',
 'findMessages','steps','publication','resultCatalogue','stepDetail','story','shownImages','fork','held','archiveList','archiveImport','syncControl','syncStatus','savePiece',
 'tree','project','editProject','group','ungroup','label','unlabel','setAgentLabels','reorderTree','markPicture','markUpdate','publicationInfo','setQuickAccess','businessProject','assignBusinessProject','agent','newThread','startConversation','thread','list','editThread','draft','changeTarget','back',
 'send','receipt','inspect','intervene','context','openFiles','attach','preview','readCode','writeCode','appendExcerpt','browser','layouts','codeReceipt','piece','pieceData','folder','folders','diff','terminal','input',
 'settings','view','inbox','attachIncoming','seen','alertsRead','catalogue','directory','subagents','rights','advisors','types','spawn','connect','questions',
 'decision','decisionResult','confirm','models','voices','briefModels','prepareBrief','voicePrefs','agentVoice','voiceFollow','pronunciations','pronounce','unpronounce','sayWord','transform','speak','items','link','knowledge','searchKnowledge','suggest','source','iris',
 'silenioStatus','silenioSetKey','silenioClearKey','silenioSaveScope','silenioPreview','silenioForget','silenioRestoreMessage',
 'diagnostics','storageMaintenance',
 'page','pageBounds','diffusion','external','closeReady','copy','ready','version'
]
const data=Object.fromEntries(methods.map(name=>[name,async(params={})=>{
  const result=await ipcRenderer.invoke('desktop:call',name,params)
  if(!result.ok)throw Error(result.error)
  return result.value
}]))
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
