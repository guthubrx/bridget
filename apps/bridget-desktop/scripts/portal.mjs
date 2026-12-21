// Filtre sans écriture sur les fichiers. Valider le résultat sur le serveur
// avant de remplacer la configuration, puis vérifier les deux entrées.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const before='    redir /bureau /bureau/ 308'
const rule=`    # Entrée commune Bridget
    @accueil_bridget {
        path /
        method GET HEAD
        not query token=*
        not query embed=*
    }
    redir @accueil_bridget /bureau{uri} 302
    redir /bureau /bureau/?{query} 302
    handle /outils {
        rewrite * /
        encode zstd gzip
        reverse_proxy 127.0.0.1:9468 {
            header_up -X-Authenticated-*
        }
    }
    # Fin de l'entrée commune Bridget`

export function transform(input,undo=false){
  const sites=[...input.matchAll(/^bridget\.cartae\.app \{\n[\s\S]*?^\}/gm)]
  if(sites.length!==1)throw Error('Adresse absente ou répétée.')
  const [site]=sites[0]
  if(!['import tailscale_seul','handle /bureau/*','reverse_proxy 127.0.0.1:9468','reverse_proxy 127.0.0.1:9469'].every(t=>site.includes(t)))
    throw Error('Vérifier la protection et les deux services avant de poursuivre.')
  const from=undo?rule:before,to=undo?before:rule
  if(site.includes(to)&&!site.includes(from))return input
  if(site.split(from).length!==2||site.includes(to)||!undo&&/accueil_bridget|handle \/outils/.test(site))
    throw Error('Le site a changé. Comparer les règles à la sauvegarde.')
  return input.replace(site,()=>site.replace(from,to))
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  if(process.argv.slice(2).some(a=>a!=='--retour'))throw Error('Utilisation : portal.mjs [--retour]')
  process.stdout.write(transform(readFileSync(0,'utf8'),process.argv.includes('--retour')))
}
