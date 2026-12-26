// Une pièce de 32 Mio tient dans une ligne de transfert de 48 Mio après encodage.
export const storedLimit=32*1024*1024
// Le morceau encodé et ses métadonnées tiennent dans la demande de 1 Mio.
export const partSize=512*1024
export const downloadSize=3*1024*1024
export const fileCount=12
export const fileHint='Choisissez au plus douze pièces de 32 Mio chacune.'
