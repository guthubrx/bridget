# Vérifications reproductibles

Dans le dossier du Bureau isolé, préparer les dépendances verrouillées puis exécuter npm run assets, npm run lint et npm test. Essais de reprise avec stockage isolé en mémoire ou sur fichier temporaire privé et services fictifs uniquement. Rejouer arrêt, refus avant démarrage, pièce, nouveau brouillon, panne pendant reprise, reprise après réouverture, double clic et inversion de reçus.

Mesurer séparément repos, charge et reconnexion. Vérifier le refus d'une destination étrangère, les limites de droits et la conservation des données. Dans le dépôt isolé, employer python3 scripts/build.py cargo --local test --locked -p bridget-daemon --lib avec les filtres de chaque lot. Comparer les journaux complets de la fusion et du premier parent. Une activation exige le contrôle des processus chargés, une vérification de bout en bout autorisée et un retour disponible.

Essais de persistance sur fichier temporaire privé, fermeture et réouverture avant et après validation. Vérifier les deux chemins de refus, file pleine, inspections redondantes, session déjà reprise, titulaire changé et autre destination de pièce.

Pour les essais du Bureau, utiliser un HOME temporaire privé vide et les certificats de test générés par stations.mjs. Lancer node --test test/*.test.mjs puis npm run lint depuis le dossier du Bureau. Les tests de ports ne doivent pas hériter des droits ni des présences du compte personnel. Conserver séparément les résultats des contrôles sur poste réel.

Le contrôle du moteur pour la remise se lance depuis la racine du dossier de travail avec `make test-remise`. Il active la liaison du Bureau et isole les données du compte. Il vérifie la présence des scénarios de collision, d'identité ambiguë, de journal orphelin et de réouverture de réponse. Un code de sortie nul sur un filtre qui omet un module ne suffit pas. Pour contrôler le garde, lui présenter le journal d'une exécution sans la liaison. Il doit signaler le contrôle absent.

Pour le scénario Mac, fournir le binaire de test par BRIDGET_TEST_CLI et la liaison du même lot dans le dossier de compilation de développement que lit le Bureau. Si le dossier de travail utilise une cible de compilation commune, un lien temporaire vers cette seule liaison suffit. Vérifier la cible du lien avant de le retirer. Le scénario de fenêtre utilise un profil éphémère, un service isolé et un moteur fictif. Vérifier la coupure du disque avant envoi, le brouillon suivant, le reçu de reprise, la fin naturelle et l'interruption avant la nouvelle demande.

Pour contrôler les alertes sur les demandes expirées, exécuter `python3 -B -m unittest scripts.tests.test_incident_rules scripts.tests.test_incident_sentinel`. Une demande expirée avant remise peut rester visible dans le journal. Son classement sans alerte exige un constat de résolution explicite du demandeur, une remise unique annulée sans accusé, un refus définitif avant démarrage, des dates concordantes et une trace de l’échange ultérieur. Une clé ambiguë, une preuve manquante ou une demande d’intervention conservent l’alerte.

Exécuter make test-remise-portable avec Node 24 ou ultérieur. La cible utilise un profil privé temporaire, sans composants privés. Elle échoue sur un essai obligatoire absent, ambigu, en erreur ou ignoré. Le contrôle complémentaire de remise avec les exécutables de test et les parcours Web reste nécessaire.
Pour simuler le bilan de livraison, exécuter python3 -B -m unittest scripts.tests.test_deploy_fleet. Les contrôles delivery362 remplacent le parc, la sonde, les avis et les clôtures par des réponses de test.

Exécuter make test-remise-suivi pour les alertes, le rangement et la livraison simulée. Contrôler au minimum la version différente après activation, le relais ancien, la signature étrangère, la synchronisation du maître en échec et les avis non remis. Pour les relevés de commandes, comparer l'affectation initiale à celle de la mission, y compris le poste, le processus de travail et les révisions. Une divergence ou un reçu absent interdit de conclure à un abandon.

Pour la qualification du Bureau sur Mac, exécuter `make test-remise-bureau` dans le dossier de travail avec les dépendances du Bureau et le navigateur de test installés. Pour rejouer uniquement les parcours après compilation des deux exécutables de développement du même dossier, utiliser `make test-remise-parcours`. Indiquer un dossier de preuves privé neuf avec DESKTOP_EVIDENCE pour les captures. La recette vérifie la provenance des exécutables, les copie dans un dossier privé et contrôle leurs empreintes à la fin. Sur Mac, la fenêtre de test utilise la même paire que le Web, avec un profil isolé et un moteur fictif. Ses captures sont dans le sous-dossier mac. En cas d'échec, vérifier les usages du dossier signalé avant son retrait.

Contrôler la réouverture de la boîte de réception, les messages identiques, les lectures simultanées, la reconnexion, les confirmations entre deux Bureaux et le parcours Web. Le dernier envoi du scénario à deux Bureaux force une première lecture en vol. Le nombre de demandes et de remises doit rester identique. Ce scénario sur boucle locale ne qualifie pas les délais entre machines physiques.

## Couverture récurrente et limites

Les trois premières commandes sont exécutées sur la branche de vérification. La quatrième requiert le Mac de test. Chaque incident doit fournir un cas qui échoue avant correction et que le contrôle adapté doit ensuite exiger par son nom.

| Famille | Contrôle obligatoire | Écart qui bloque |
| --- | --- | --- |
| Dépôt et reprise de la file | make test-remise | Enveloppe différente pour une même clé, doublon ou perte à la réouverture |
| Identité et reçus | make test-remise | Confirmation hors projet ou destinataire ambigu |
| Choix du poste, des droits et du modèle | make test-remise | Contournement d'un choix imposé ou d'une permission |
| Groupes de tâches | make test-remise | Départ sans reçu valide ou attribution d'une autre ronde |
| Adresses et responsabilités | make test-remise | Remise après retrait ou transfert de privilèges |
| Réveils et fin des commandes | make test-remise et make test-remise-suivi | Réveil consommé de nouveau, processus non identifié ou fin non confirmée |
| Brouillons, pièces et stockage | make test-remise-portable | Perte de saisie, pièce altérée ou stockage accessible à un autre compte |
| Visibilité de l'activité | make test-remise-portable | Réponse tardive présentée comme celle du fil courant |
| Surveillance et livraison | make test-remise-suivi | Fausse alerte, version non chargée, avis ou nettoyage prématuré |
| Envoi, interruption et reprise du profil | make test-remise-parcours | Deux départs, contenu différent ou perte de l'identité après redémarrage |
| Délais et continuité Web | make test-remise-parcours | Seuil franchi, mesure absente ou fil remplacé après une coupure |

Conserver les effectifs, échecs et centiles des mesures. La boucle locale à deux Bureaux ne remplace pas le contrôle périodique entre postes physiques. Celui-ci demande des profils de test privés sur des postes autorisés et un contrôle de leur retrait. Les essais ne lancent ni déploiement ni reprise de mission réelle.

La vérification portable inclut les réouvertures de base avant et après clôture, la saturation de la file, les reçus contradictoires, les pièces, les changements de mandat, les contrôles du mode hors ligne et l'interruption locale. Les modules de voix, de réseau et de gestion de comptes normalement fournis à la construction sont remplacés dans les seuls processus de ces tests par des fonctions qui font échouer toute utilisation. La recette complète utilise les composants réels, notamment pour le dialogue avec les sessions suivies.
