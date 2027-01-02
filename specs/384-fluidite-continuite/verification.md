# Vérifications de continuité du 2 janvier 2027

Le répertoire des sources du Bureau est /Users/moi/Nextcloud/10.Scripts/64.bridget/apps/bridget-desktop. Les références du tableau se lisent depuis ce répertoire, sauf mention explicite. La cible réelle reste à vérifier après intégration.

| Exigences | Mise en œuvre | Preuve |
|---|---|---|
| FR01 | /Users/moi/Nextcloud/10.Scripts/64.bridget/crates/bridget-daemon/src/wrapper/shared_terminal.rs:181,356 | Même fichier, lignes 489,545,556,576,603,619. Sept tests natifs passent. Jonction réservée aux transports reconnus. |
| FR02, FR05 | main/actions.mjs:1940, main/bridge.mjs:893, main/contact-history.mjs:272 | test/permanent-dialogue.test.mjs:45,85,123,142,174. Deux fenêtres, perte du reçu, arrêt simultané, refus des décisions périmées. test/permanent.test.mjs:198 pour ACP. |
| FR03 | main/terminal-turns.mjs:58,154 et renderer/contact-history.mjs:32,134 | test/permanent.test.mjs:178,251, test/mobile-bandwidth.test.mjs:601. La perte du signal laisse la relève active. Huit attentes au plus par observateur, deux par fenêtre. |
| FR04, FR06 | main/service.mjs:246, renderer/app.mjs:290, renderer/tiles.mjs:188, renderer/read-cache.mjs:155, renderer/contact-history.mjs:322 | test/terminal-reload.test.mjs:7 et dernier essai du fichier, test/permanent.test.mjs:159. Reprise, révocation, changement de source, déconnexion et ancien cache. |
| FR07 | main/workspace.mjs:374,444, main/archive.mjs:608 | test/archive.test.mjs:23,53, test/transfer.test.mjs:50, test/permanent.test.mjs:145. Une ligne avec une pièce volumineuse ne rejoint pas la page publique. |
| FR08 | main/retention.mjs:354,444,486 | test/retention-slices.test.mjs:254,426 et test/storage-hygiene-369.test.mjs:362. Les trois échecs initiaux de conservation ont disparu. |
| FR09 | main/transfer.mjs:154, main/actions.mjs:1045 | test/sleep.test.mjs:185 et /Users/moi/Nextcloud/10.Scripts/64.bridget/specs/378-messages-directs/spec.md:7. Sur les 124 remises déjà mesurées, (96 452 moins 91 574) / 124 donne 39,34 jetons techniques moyens contre 49,68 pour le témoin. Objectif inférieur à 40 sur ce corpus uniquement. Aucun nouvel envoi. |
| FR10, FR11 | main/actions.mjs:1045,1289,1477, main/bridge.mjs:919 | test/sleep.test.mjs:185,200,219,231,245 et test/branches.test.mjs:1917,2121. Compte du même fournisseur en priorité, budget, issue incertaine, délai de rappel et disponibilité du parent. |
| FR12 | main/transfer.mjs:170,225,291 | test/transfer.test.mjs:74,135,154,169,185,199. Deux postes isolés, reprise avec preuve, perte de confirmation et refus de double activation. |

## Expérience reproductible

Dans le dossier du Bureau, lancer BRIDGET_MESURE=1 node --test test/permanent.test.mjs. Le test ligne 216 crée deux services distincts sur la même machine. Le trafic passe par la liaison locale puis par un pair sur le réseau de boucle locale. Il n’y a aucun délai réseau ajouté. Les présences et les journaux sont simulés. Aucune inférence. Vingt lectures par cellule. Le seuil de 95 % est la 19e durée triée en millisecondes.

| Profil et trajet | Témoin Bureau | Terminal sans repère | Même terminal avec repère |
|---|---:|---:|---:|
| Codex local | 1,12 | 7,44 | 1,85 |
| Codex pair | 1,36 | 3,40 | 2,65 |
| Claude local | 0,65 | 2,58 | 1,94 |
| Claude pair | 1,30 | 3,34 | 2,44 |
| Antigravity local | 0,79 | 2,47 | 1,91 |
| Antigravity pair | 1,23 | 2,96 | 1,91 |

La réponse sérialisée du fil terminal inchangé passe de 11 428 à 1 400 octets, soit 87,75 % de moins. Le témoin Bureau de 1 258 octets contient un message court et sert de repère de coût fixe. Seules les deux colonnes du terminal ont un contenu identique. Ce ne sont ni des octets TLS ni une durée de peinture. Sur une série séparée de 20 ajouts, la lecture du pair revient en 52,3 ms au 95e centile, en incluant le rattrapage éventuel.

Sous Chromium sans fenêtre, 20 mises à jour de fils de 512 Kio dans un cache de 20 entrées prennent 7,1 ms au 95e centile avant indexation, 0,5 ms après. La mesure porte sur le retour de la fonction d’écriture. Le premier chargement du test de fluidité respecte la limite de 10 requêtes. Les 1 199 tests du Bureau passent dans la suite complète. Un passage précédent a observé une course lors de la fermeture du serveur de test des différences Git, après démontage de son port. Le passage suivant est vert.

Ces essais ne prouvent ni le délai de lancement des fournisseurs ni le temps de peinture depuis Cartaé. Les seuils de la spécification restent des objectifs pour la mesure réelle. La protection des journaux exige toujours un contrôle de contenu lors d’une modification. Les anciens journaux natifs avec images intégrées restent intacts. Le contrôle 383 sur copie avait perdu des points de reprise lors de la conversion.
