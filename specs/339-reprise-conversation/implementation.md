# Reprise par une nouvelle tâche

La demande reste rejouable à l’identique. La tâche d’origine reste close. Un index unique sur la première tâche de la conversation complète le contrôle sous verrou. Un repli confirmé ouvre une conversation indépendante. La nouvelle mission reçoit les permissions vérifiées à son admission.

Le maître et le worker conservent les identifiants de session sur l’hôte qui exécute la mission. La collecte à 90 jours épargne les enfants vivants et leurs sources. Les reçus des tâches reprenables restent également disponibles au-delà des sept jours habituels dans la limite de capacité globale.

Le contexte de repli entre dans la demande privée pour le rejeu. Le wrapper lit un fichier temporaire privé et ne transmet le texte au moteur que si une première consigne sur une session neuve est autorisée. La réponse de démarrage de l’enfant authentifié renseigne le statut.

## Limites de vérification

Les tests de bout en bout utilisent des moteurs simulés et des processus locaux isolés pour le maître et le worker. Le test volontaire `resume339_moteur_reel` a également contrôlé la mémoire après arrêt et le refus d’une session inexistante sur Cartae avec Claude Haiku, Codex et Cursor. Antigravity annonce `loadSession` et rejette une session inconnue avec le code `-32002`. Le premier tour a rencontré `usage_limit`, donc la récupération du mot reste à vérifier pour ce moteur. Le parcours Claude conserve un statut inconnu jusqu’au premier identifiant confirmé, selon la [décision 288](../../docs/decisions/288-reprise-conversation.md). Un moteur ACP doit annoncer le chargement. Les identifiants absents des anciennes installations ne sont pas reconstruits. Bridget vérifie la connexion configurée et ne peut pas attester un changement de titulaire effectué directement chez le fournisseur.

Le Bureau devra accepter les deux champs facultatifs dans `allowed_delegation`. Vérifier l’UUID de la source, la présence de cette source en cas de repli et les 65 536 octets UTF-8 cumulés avec la consigne. Aucune modification du Bureau ni activation de service dans ce lot.

## Contrôles ciblés

Les suites de bibliothèque ont validé 67 cas côté daemon et 19 côté transports. Les cinq scénarios de bout en bout couvrent les trois rondes de garde, la transmission des demandes d’enfant, la reprise Claude, le fil Codex avec refus et repli, ainsi que le worktree distant conservé. Deux contrôles supplémentaires vérifient la disponibilité du journal. Les essais de plafond utilisent les valeurs d’usine isolées du fichier de réglages de la machine.

Le contrôle de format porte sur les 429 fichiers Rust. Clippy couvre toutes les cibles de l’espace de travail avec les avertissements traités comme des erreurs.


## Qualification du démarrage différé

Le test ignoré `resume339_moteur_reel` est à exécuter seul. La variable `BRIDGET_RESUME_REAL` sélectionne `claude`, `codex`, `cursor` ou `agy`. Le test crée un dossier vide privé, demande la mémorisation d’un mot aléatoire, ferme le processus, reprend l’identifiant obtenu et demande le mot sans le répéter. Il présente ensuite un identifiant aléatoire. Le mode `BRIDGET_RESUME_MISSING_ONLY=1` limite le contrôle à cette dernière étape sans tour utilisateur. Le test Cursor accorde la confiance au seul dossier jetable. Le test Codex contrôle le schéma de l’exécutable installé et impose la lecture seule par la configuration du serveur.

Le lot complémentaire couvre 13 tests du daemon, 15 des transports et 3 de bout en bout. Les simulations Claude incluent l’initialisation différée après des hooks lents, le contrôle d’un autre identifiant de requête, le refus avant consigne, le bail expiré, la fermeture du processus et une identité contradictoire après envoi.
