import {scanSecrets} from './secret-text.mjs'

// Texte brut et phrases entières uniquement. Au moindre indice sur une
// ligne on ne montre rien de celle-ci, même si le lien a plusieurs parties.
const hidden='Contenu masqué'
const limited=/[@%€$£¥\\/\\\x60~#:={}[\]<>_|]|\p{Cf}|(?:\d[.\s-]*){4}|(?<![\p{L}\d])(?:compte|quota|limite|jeton|token|recharge|abonnement|consommation|facture|prix|coût|secret|confidentiel|clé|code|pin|mot de passe|trousseau|dossier|adresse|serveur|poste|machine|identifiant|courriel|mail|téléphone|numéro|localhost|password|authorization|cookie|reset|forfait|crédit)s?(?![\p{L}\d])|[\p{L}\d-]\.[\p{L}\d-]|(?:https?|ssh)\b/iu
export function publicText(text,privateNames=[]){
  if(typeof text!=='string'||!text.trim()||text.length>16000)return ''
  if(/(?:\x60{3}|~{3}|-----BEGIN|<html|<svg|<script)/i.test(text))return hidden
  const lines=[]
  for(const raw of text.split(/\r\n?|\n|\u2028|\u2029/u)){
    const line=raw.trim()
    if(!line)continue
    const value=line.toLocaleLowerCase().normalize()
    const mask=line.length>480||limited.test(value)||scanSecrets(line).text!==line||
      privateNames.some(n=>typeof n==='string'&&n.length>1&&value.includes(n.toLocaleLowerCase().normalize()))
    if(!mask)lines.push(line)
    else if(lines.at(-1)!==hidden)lines.push(hidden)
    if(lines.length>=12)break
  }
  return lines.join('\n')
}
