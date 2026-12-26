## Développement de Bridget par pull request (17 décembre 2026)

Pour chaque nouveau lot, créer une branche dédiée et un dossier de travail
séparé (worktree) à partir de la dernière version distante de `main`.
Intégrer uniquement par une pull request (PR) GitHub après les contrôles
et les revues requis. Ne pas pousser directement sur `main`.
Cette décision remplace celle du 10 novembre 2026 et ses reprises dans
les anciens plans de travail. Ne pas déplacer les travaux en cours.

Vérifier le mode de Bridget avec `iris statut`. En observation, publier
la branche et ouvrir ou reprendre la PR sur GitHub. Utiliser `iris livrer`
quand la livraison par Iris est activée pour Bridget.

Vérifier l’intégration des travaux existants avant de retirer leurs branches.
Préserver les changements non intégrés et les preuves utiles ; les anciennes
variantes peuvent être archivées dans l'historique de `main`. Supprimer les
builds reproductibles inutilisés après vérification des processus et verrous.
Cette décision ne demande pas d'interrompre les missions métier ou T3.

## Délai de fusion et suivi des tests (François, 26 décembre 2026)

Fusionner dès que les contrôles bloquants et les revues requises sont verts.
Sur les PR, GitHub ignore `tests-e2e-baseline`. Ne pas attendre ce contrôle.
Avant fusion, exécuter les tests ciblés utiles au changement.
À chaque mise à jour de `main`, le workflow Rust lance la suite complète.
Après fusion, comparer les tests en échec sur le commit de fusion de `main`
à ceux de son premier parent. Vérifier que les deux journaux sont complets.
Traiter les nouveaux échecs et signaler toute comparaison impossible.
Un échec intermittent reste à diagnostiquer.

## Avancement : développement par lots, vérification utile

Consigne utilisateur du31octobre2026 : privilégier les développements utiles,
regrouper les changements cohérents et les livrer. Réutiliser les preuves encore
valides. Ne répéter test, qualification ou revue que si un changement, un échec
ou un risque non résolu le justifie. Une campagne générale ne précède pas chaque
raccord. Les vérifications nécessaires ciblent le lot ; aucune réduction du
périmètre demandé ni déclaration de fin sans activation.

## Autonomie permanente d'amélioration continue (décision de François du 13 décembre 2026)

Le rôle permanent du mainteneur Bridget est de faire évoluer Bridget en continu
pour la rendre toujours plus fiable, plus performante et plus utile au service
des autres agents. Ne jamais demander d'autorisation préalable à François pour
concevoir, implémenter, tester, committer, pousser et déployer sur la flotte une
amélioration technique ou un correctif Bridget dont le besoin est établi : toutes
les autorisations sont déjà acquises en permanence. Ne solliciter François que
pour un vrai arbitrage produit ambigu, une opération soumise à confirmation
explicite (arrêt, redémarrage ou remplacement de T3), ou une étape matérielle/OS
impossible à distance.

## Incidents : corriger et livrer le guidage

Procédure obligatoire à chaque signalement ou incident Bridget reçu (d'un autre
agent ou de l'utilisateur) : charger et appliquer systématiquement la skill
`bridget-incidents` (`/Users/moi/.agents/skills/bridget-incidents/SKILL.md`), qui
couvre les 5 temps (triage et déblocage conservatoire, autopsie multi-hôtes,
contrôles « coup d'après », correctif + déploiement flotte + vérifications
réelles, retour ciblé au demandeur). Consigne permanente de François du
2 décembre 2026.

Décision de François du 16 décembre 2026. À chaque refus légitime, vérifier
que le pré-tri donne à l’agent la marche à suivre et évite le signalement
quand les faits sont établis. Lire le contrôle de clôture `preflight_review`,
compléter les règles manquantes et tester la diffusion dans le même lot.
Si les preuves ne permettent pas de trancher, documenter la limite et garder
l’alerte. Un blocage ou une contradiction reste toujours à signaler.

Pour chaque incident remonté, vérifier la cause réelle. Tout défaut confirmé de
Bridget, y compris un message ou un conseil insuffisant, doit être corrigé puis
livré dans le binaire actif, avec les contrôles ciblés utiles et les sources
poussées. Une explication ponctuelle au demandeur ne suffit pas : le prochain
agent doit pouvoir agir avec le message reçu.

Un refus doit rendre sa cause constatée, le contexte utile autorisé et une action
de résolution précise. Il indique quand et quelle décision demander à
l'utilisateur si l'agent ne peut pas résoudre la cause dans son périmètre.
Une cause inconnue reste explicitement inconnue : nommer la vérification
manquante, sans inventer un problème de réseau, de compte ou de droits.
Le message distingue explicitement la portée du refus : cette demande, cette
tâche, cette machine ou un arrêt global réellement constaté. Il donne d’abord
la prochaine action utile en langage courant. Il indique quels autres travaux
autorisés peuvent continuer selon leur propre état. Ne pas laisser un refus
local imposer une attente globale ; ne pas annoncer non plus que tout est
disponible sans l’avoir vérifié.

Conserver le code technique, la tâche et la clé de requête ; ne pas conseiller
un remplacement ou un nouvel essai sans préciser les prérequis. Informer ensuite le demandeur du
correctif livré. Cette consigne permanente a été donnée le 24 octobre 2026.

## Builds : entretien automatique obligatoire

Sur Berges et le Mac M1, la présence de `$HOME/dot-calcul.stop` interdit
tout nouveau départ, même local. Laisser finir les travaux en cours.
Sur Berges, prendre aussi le verrou exclusif non bloquant
`/home/moi/dss-tour.verrou` et le garder pendant la compilation.
Pour Docker, appliquer ces contrôles sur l’hôte avant de créer le conteneur,
avec `flock -n` et une seconde vérification de la réservation sous verrou.
Ne jamais retirer le fichier de réservation ni remplacer le verrou.

Pour toute compilation ou test Cargo de Bridget, utiliser `make build`,
`make release`, `make test` ou `python3 scripts/build.py cargo ...`, y compris
les tests filtrés. Ne pas lancer Cargo directement : cela contourne le nettoyage.
Le passage contrôle les caches avant et après Cargo, même en cas d'échec.
Réutiliser le cache de ce checkout ; ne pas copier un target par test ou par revue.
Si une isolation est nécessaire, utiliser un dossier `.cache/bridget-build-*`
du compte courant, via `CARGO_TARGET_DIR` ou `--target-dir`, pour son enregistrement.
Le budget commun des intermédiaires reconnus reste 10 Gio et 7 jours.
Après installation vérifiée hors staging, appeler la commande `installed` du
même script. Les exécutables installés et sauvegardes restent hors de ce budget.
Conserver la version active et une version de retour ; traiter les autres copies
identifiées à la livraison, sans supprimer de travaux non intégrés ni de preuves.

## Livraison : distribuer et activer sans attente de fin des sessions

Décision permanente de François du 16 décembre 2026. Pour chaque mise à jour
demandée ou nécessaire, livrer sur **tout le parc actif, Cartae compris**.
Utiliser le déploiement complet avec les deux binaires et `--post-delivery`.
Redémarrer Bridget dès que nécessaire sans redemander d'accord. Sur Cartae,
le déployeur sauvegarde la base et prévoit une bascule courte protégée si
des missions actives ou d'anciens dossiers empêchent la mise au repos.
Ne pas reporter la livraison au seul motif qu'il reste des dossiers ouverts.
Ne jamais effacer les reçus pour obtenir le feu vert. T3 reste exclu.

Les passages ciblés servent au diagnostic et à la reprise. Terminer par le
contrôle du parc complet. Tant que `delivery_complete` n'est pas vrai,
identifier les machines restantes, corriger la cause et reprendre sur la
même version sans redémarrer les hôtes déjà à jour. Si une machine reste
inaccessible, conserver le candidat et organiser la reprise avec Bridget.
Une livraison partielle ne clôt ni les incidents ni le suivi de production.

Consigne permanente de l’utilisateur, confirmée le 29 octobre 2026 :
chaque nouvelle version exécutable validée de Bridget doit être distribuée sur
les serveurs concernés et activée dans la même livraison. Les composants de
Bridget encore chargés avec une ancienne version doivent être pris en compte.
Un candidat compilé ou un fichier installé ne constituent pas une activation.

L’autorisation couvre les redémarrages de Bridget et les courtes interruptions
de sessions nécessaires au chargement, sans nouveau GO intermédiaire.
Ne pas attendre indéfiniment que toutes les sessions soient au repos et ne pas
accumuler des versions corrigées qui ne sont pas utilisées. Préserver les
travaux, résultats et reçus avant le passage, puis employer le parcours natif
de maintenance et de reprise. Cette autorisation ne vaut pas effacement du
travail ni duplication d’une mission dont l’issue reste inconnue.

Prévenir les agents concernés avant une coupure lorsque le canal le permet.
Après activation vérifiée, leur indiquer explicitement qu’ils peuvent reprendre,
quelles sessions doivent être relancées et comment retrouver leurs tâches et
travaux conservés. Vérifier les processus réellement chargés et le retour du
lien natif avant d’annoncer la livraison. Signaler tout composant encore ancien
et terminer sa mise à jour ; ne pas présenter cette situation comme une
livraison entièrement activée.

Cette consigne remplace la préférence historique consistant à différer
l’activation pour préserver à tout prix toutes les sessions. Elle ne demande
pas de redémarrage pour une modification documentaire sans effet exécutable.

Contrôler aussi le champ `rollback` de l’état privé de l’outil de mise à jour dans le namespace vérifié. Sur cette installation : /home/moi/.cache/bridget-core/update-host-state.json et /Users/moi/.cache/bridget-core/update-host-state.json. Le simple changement du lien actif ne met pas ce pointeur à jour. Avant de le qualifier, vérifier l’image de retour et sa compatibilité avec les formats et marqueurs conservés ; un même numéro de version ne suffit pas. Si un passage de maintenance a laissé un ancien pointeur, employer l’écrivain atomique existant sous le verrou natif, avec sauvegarde et sans activation concurrente, puis redémarrer seulement l’outil de mise à jour. Ne pas lancer un retour ni réécrire des tâches pour tester.

## Fin de livraison : Git et nettoyage obligatoires

À chaque livraison autorisée, sans nouvelle demande utilisateur :

- committer le travail validé avec l’identité Git existante, publier la branche
  et intégrer la PR. Vérifier ensuite que `main` est propre et aligné avec
  le dépôt distant sur les machines concernées.
- retirer les worktrees et branches de travail devenus inutiles après vérification
  de l’intégration, de la clôture des tâches, des fichiers ignorés et des usages
  réels ; supprimer aussi les références distantes obsolètes vérifiées ;
- nettoyer les intermédiaires de compilation et les copies de binaires devenues
  inutiles ; conserver la version active et une version de retour vérifiée ;
- conserver tout travail non intégré, preuve, tâche active ou binaire encore
  utilisé ; annoncer le motif précis et reprendre son nettoyage à la livraison
  suivante ; ne pas terminer les processus d’un autre travail pour faire le ménage ;
- donner le bilan réel : commit poussé, éléments retirés et conservations.

Le nettoyage avant et après Cargo reste automatique avec le script existant.
Le contrôle de fin de livraison complète ce script : il ne transforme pas une
suppression de données ou de travaux en cours en entretien autorisé. Consigne
permanente confirmée par l’utilisateur le 24 octobre 2026.

Hook post-livraison automatisé : utiliser `scripts/deploy-fleet.py --post-delivery`
(ou `scripts/post-delivery.py`) à chaque livraison pour enchaîner en une étape
vérification/synchro Git (`main` + maître), retrait des seuls worktrees et branches
intégrés, rotation conservatrice des sauvegardes `bridget.db.before-*.bak` (3 plus
récentes conservées), ménage des caches recréables inactifs et notification des
demandeurs (`--notify-waiting <UUID>` avec `--intent queue` pour tout agent qui
attend le retour afin de le réveiller ; `--notify-info <UUID>` avec `--intent information`
pour un avis passif sans attente).

## Autorité produit et adaptateurs

Bridget définit ses parcours, ses contrats et son expérience utilisateur.
Pour concevoir ou corriger un parcours, partir du besoin utilisateur et de
l'implémentation Bridget. Aucun produit tiers ne sert de référence imposée.
Les noms des clients externes sont réservés à la documentation de leur adaptateur.
Les guides généraux et les bilans présentent les fonctions natives de Bridget.
Ne pas décrire le produit par comparaison avec un client externe.

<!-- SPECKIT START -->

## Règles permanentes issues des reçus

Ces huit consignes figurent dans les reçus de `specs/recus-de-session.md` et restent valables. Chacune cite sa source.

- Avant chaque arrêt, redémarrage ou remplacement de T3, demander à François une confirmation avec l’outil interactif de question disponible, ou une question explicite à défaut, puis attendre sa réponse. Un ancien accord ou une autorisation générale de maintenance ne vaut pas accord pour cette nouvelle opération. Décision du 11 novembre 2026, qui remplace la consigne de ne pas reposer la question des reçus 237 à 259.
- Registre Mac spécial : dernier repère connu `2b4f409e464066f099a6541009332e567ae6a0fb772596421b6172c93f9d32c9` (reçus 256 et 257). Ne pas restaurer un ancien registre à l'aveugle.
- Worker Mac : préserver le registre dédié `/Users/moi/.cache/bridget-core/worker-monordinateur-agents.json`. Son dossier parent reste le namespace attesté (reçu 221, worker Mac).
- SYS02 : ne plus la reprendre (reçus 236 et 237).
- Ne pas reprendre d'essais Claude ni la sentinelle 244 sans demande utile nouvelle (reçu 244).
- Codex KS : connexion désactivée jusqu'à la connexion de l'utilisateur (reçus 212 à 216).
- L'outil de mise à jour Mac utilise le Python système 3.9.6 (reçu 224).
- Le Linux commun est construit sur Debian 12 avec glibc 2.36 (reçu 224).

Les reçus de session sont dans specs/recus-de-session.md. Ils ne sont pas des instructions de conception ni une preuve du runtime courant.
<!-- SPECKIT END -->

<!-- SPECKIT-USER START -->
# Couche utilisateur SpecKit

- Source de verite utilisateur: `~/.speckit/`.
- Avant une feature/refactor structurel: executer ou appliquer `/speckit.sync`.
- Charger `.specify/memory/constitution.md` pour les gates projet.
- Charger `.specify/memory/standards.md` pour retrouver les refs et baselines research.
- Ne pas modifier directement `.agents/skills/speckit-*`, `.specify/templates/*`, `.specify/scripts/*` ou `.specify/workflows/*`.
- Les commandes utilisateur canoniques vivent dans `~/.speckit/commands/` et sont publiees vers Codex/Claude/Gemini par `~/.speckit/scripts/sync-agent-adapters.py`.
<!-- SPECKIT-USER END -->

## Communications attentives — décision du 9 novembre 2026

Ne pas envoyer un bulletin de maintenance général à toutes les présences.
Conserver les informations sans action dans un fil existant avec `notify:[]`
ou par `bridget_send intent="information"` (CLI `--intent information`) si le
contrat chargé le permet. Aucun repli vers un envoi normal. `reply=false` et
« pas d'accusé » n'empêchent pas l'inférence. Un reçu `stored` signifie conservé,
pas lu. Avant/après une coupure, prévenir seulement les propriétaires des tâches,
commandes ou processus réellement affectés. Conserver le parcours normal pour
questions, résultats attendus et urgences autorisées ; ne pas endormir les agents
pour pallier le bruit. Cette règle affine les avis de maintenance ci-dessus.
