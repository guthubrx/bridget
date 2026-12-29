export const imageLimit=32*1024*1024
export const storedLimit=50*1024*1024
export function pieceLimit(name,mime){
  return /^image\//i.test(mime)||/\.(?:png|jpe?g|gif|webp|heic|heif|avif|bmp|tiff?|svg)$/i.test(name)?imageLimit:storedLimit
}
export function checkPieceSize(name,size,mime){
  const limit=pieceLimit(name,mime)
  if(!Number.isSafeInteger(size)||size<0||size>limit)
    throw Error(limit===imageLimit?'Cette image dépasse 32 Mio.':'Ce fichier dépasse 50 Mio.')
}
// Le morceau encodé et ses métadonnées tiennent dans la demande de 1 Mio.
export const partSize=512*1024
export const downloadSize=3*1024*1024
export const fileCount=100
export function checkFileCount(files,existing=0){
  if(!Array.isArray(files)||!Number.isSafeInteger(existing)||existing<0||files.length+existing>fileCount)
    throw Error('Joignez au plus '+fileCount+' pièces par message. Les pièces déjà ajoutées sont conservées.')
}
