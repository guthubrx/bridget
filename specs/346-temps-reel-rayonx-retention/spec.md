# Spécification : Moteur temps réel multi-postes, rendu ciblé, observabilité Rayon X et rétention automatique (Lot 1)

**Identifiants Kairn** : `BR-346-TEMPS-REEL-RAYONX` et `BR-DESKTOP-HISTORIQUE-TAILLE` (parent `BR-C10-BUREAU`)  
**Créée le** : 2026-12-26  
**Statut** : Draft  

## Contexte et demande reformulée

### Demande initiale
Rattraper et dépasser la vitesse d'exécution, la fluidité d'interface et l'observabilité de T3 Code dans **Bridget Desktop** (fenêtre Mac, navigateur web et téléphone), en résolvant l'ensemble des goulets structurels constatés sur la base de production (19 Gio) et les caches associés (6 464 fichiers `agent-names`, 2 656 fichiers `agent-pids`), sans aucun investissement supplémentaire dans le pont T3.

### Demande reformulée (Phase 0)
Fournir à François, sur Mac, navigateur web et téléphone, un Bureau Bridget réactif en direct (< 150 ms entre un événement du service et son affichage), sans micro-gels lors de la réception de réponses longues ou de changements d'état en arrière-plan, doté d'un diagnostic « Rayon X » lisible en un clic sur chaque travail pour expliquer où passent le temps et les étapes, et maintenu léger sur disque grâce à une politique de rétention automatique paramétrable (`24 heures`, `7 jours` par défaut, `30 jours`) qui préserve l'intégralité des conversations humaines et des résultats livrés.

### Exclusions explicites
- Zéro modification ou enrichissement du pont d'importation T3 (`archive.mjs`).
- Aucune suppression de messages humains, de réponses d'agents, de résumés vocaux, de pièces jointes ou de réglages de confidentialité.
- Les évolutions d'outils MCP, de compaction du cache prompt, de mosaïque multi-tuiles, d'éditeur de code, de navigateur tunnelisé et de coffre KeePassXC font l'objet des Lots 2 à 6 inscrits dans Kairn (`BR-347` à `BR-351`).

## Scénarios utilisateur et tests d'acceptation

### User Story 1 - Suivi en temps réel dans le navigateur, sur mobile et entre postes associés (Priorité : P1)

Depuis son navigateur web ou son téléphone associé (ainsi que lorsqu'il consulte un poste associé distant), François voit apparaître les morceaux de réponse en cours d'écriture, les changements d'état des missions et les confirmations d'autorisation dès qu'ils se produisent, sans interrogation répétée toutes les secondes.

**Pourquoi cette priorité** : L'absence actuelle de flux poussé dans le navigateur impose un sondage permanent (700 ms à 6 s) qui retarde l'affichage, prive le web du texte en cours de génération et consomme inutilement le réseau et la batterie sur mobile.

**Test indépendant** : Ouvrir le Bureau dans un navigateur associé, lancer ou simuler une mission produisant des morceaux de texte et un changement d'état, et vérifier que chaque morceau s'affiche en moins de 150 ms tandis que le sondage périodique rapide est suspendu tant que le flux direct est actif.

**Scénarios d'acceptation** :
1. **Étant donné** un navigateur associé consultant le poste local ou un poste associé, **quand** un agent émet des morceaux de réponse ou change de phase, **alors** le navigateur reçoit et affiche l'événement en moins de 150 ms sans attendre un cycle de sondage.
2. **Étant donné** un appareil dont l'association est révoquée ou expirée, **quand** il tente d'ouvrir ou de maintenir le flux d'événements, **alors** l'accès est immédiatement refusé ou coupé.
3. **Étant donné** une coupure réseau temporaire du flux direct, **quand** la liaison tombe puis revient, **alors** le Bureau bascule proprement sur son filet de sécurité de relecture puis rétablit le flux direct automatiquement sans recharger la page ni perdre le brouillon saisi.

---

### User Story 2 - Fluidité de lecture, de saisie et de navigation sans reconstruction globale (Priorité : P1)

Lorsque François lit un long fil, sélectionne un passage, déplie un détail d'outil ou rédige un brouillon pendant que d'autres agents travaillent en arrière-plan, l'interface reste fluide et ne perd jamais son focus, sa sélection, son ouverture de panneau ni sa position de défilement.

**Pourquoi cette priorité** : Recharger systématiquement l'arbre complet et le fil complet à chaque événement d'arrière-plan, puis recalculer la mise en forme de centaines de messages, provoque des saccades visibles sur les conversations longues.

**Test indépendant** : Ouvrir une conversation de plus de 200 messages, placer le curseur dans la saisie et déplier un détail à mi-hauteur, déclencher 20 événements sur un autre agent et 20 morceaux de flux sur le fil ouvert, et vérifier que le focus clavier, la position de lecture et le détail déplié restent intacts sans recalcul des messages inchangés.

**Scénarios d'acceptation** :
1. **Étant donné** un fil ouvert à l'écran, **quand** un autre agent (hors de ce fil) change d'état, **alors** seule la colonne de navigation s'actualise sans relire la conversation ouverte.
2. **Étant donné** une conversation contenant plus de 200 messages chargés, **quand** un nouveau message ou morceau arrive, **alors** seuls les éléments modifiés sont mis en forme et les messages hors écran ne ralentissent pas l'affichage.
3. **Étant donné** la colonne latérale affichant dossiers et agents, **quand** l'état d'un seul agent évolue, **alors** seules les entrées modifiées du DOM de navigation sont remplacées, préservant l'état de survol et le défilement.

---

### User Story 3 - Rétention automatique réglable et maîtrise de la taille du stockage (Priorité : P1)

François peut choisir dans les paramètres du Bureau la durée de conservation des traces techniques volumineuses et des sous-agents éphémères terminés (`24 heures`, `7 jours` par défaut, `30 jours`), consulter l'espace récupérable et lancer un entretien immédiat si besoin, sans jamais perdre un seul message de conversation ni résultat livré.

**Pourquoi cette priorité** : La base locale atteint 19 Gio et les dossiers de cache accumulent plus de 9 100 fichiers d'agents terminés, allongeant les sauvegardes de mise à jour de 4 à 13 minutes et menaçant l'espace libre du disque système.

**Test indépendant** : Créer un profil contenant des conversations humaines, des réponses finales, des sorties brutes d'étapes anciennes dépassant 4 Kio, des missions de sous-agents terminées au-delà du seuil et des fichiers de cache d'agents arrêtés ; exécuter l'entretien avec la règle de 7 jours ; vérifier que 100 % des messages et réponses finales sont intacts tandis que les sorties brutes expirées, les sous-agents éphémères anciens et les fichiers de cache orphelins sont purgés et les pages libres rendues progressivement.

**Scénarios d'acceptation** :
1. **Étant donné** le réglage par défaut de 7 jours, **quand** l'entretien automatique ou manuel s'exécute, **alors** les sorties techniques brutes de plus de 4 Kio et les entrées de sous-agents éphémères terminés antérieures à 7 jours sont purgées par lots courts sans bloquer l'envoi de messages, et 100 % des messages de conversation restent intacts.
2. **Étant donné** une étape ancienne dont la sortie brute volumineuse a expiré, **quand** François ouvre son détail historique, **alors** le Bureau affiche une mention claire en français indiquant la date d'expiration et la taille initiale au lieu d'une erreur.
3. **Étant donné** des fichiers d'identité ou de processus d'agents terminés depuis plus longtemps que la durée choisie dans le cache local, **quand** l'entretien s'exécute, **alors** seuls les fichiers orphelins dont le processus n'existe plus sont retirés.

---

### User Story 4 - Diagnostic « Rayon X » des délais et des étapes d'un travail (Priorité : P2)

Lorsqu'une demande semble lente ou qu'un poste associé répond tardivement, François ouvre le reçu du travail (ou la vue de diagnostic dans les paramètres) et lit immédiatement la décomposition chronologique en français : attente locale, liaison inter-postes, admission, délai avant premier morceau reçu et durée totale.

**Pourquoi cette priorité** : Sans mesure structurée, impossible de distinguer une lenteur SQLite locale, un délai réseau vers Cartae ou une attente du fournisseur IA, ni de prouver les gains de vitesse.

**Test indépendant** : Exécuter une demande complète et ouvrir son reçu « Rayon X », puis vérifier que les durées mesurées (émission, premier retour, durée totale et appels récents du poste) s'affichent avec un vocabulaire humain sans exposer de contenu privé dans le journal de traces.

**Scénarios d'acceptation** :
1. **Étant donné** un travail en cours ou terminé disposant d'un reçu, **quand** François déplie la section « Rayon X », **alors** il visualise les jalons horodatés et les durées mesurées en millisecondes ou secondes lisibles.
2. **Étant donné** l'enregistrement continu des traces de performance sur disque, **quand** le fichier de traces atteint sa limite de taille, **alors** il effectue une rotation automatique bornée et ne contient jamais le texte des messages ni de jetons secrets.

### Cas limites et garde-fous
- **Protection contre l'engorgement mémoire** : si un client navigateur connecté au flux temps réel ne lit plus les données (onglet figé ou réseau coupé), le serveur ferme proprement ce flux au-delà du plafond mémoire sans affecter les autres appareils.
- **Protection des processus vivants** : la purge des caches `agent-names` et `agent-pids` ne retire jamais un fichier lié à un processus encore vivant ni un lien symbolique.
- **Transactions courtes** : chaque passage de purge traite des lots bornés afin qu'aucune écriture utilisateur (envoi de message, sauvegarde de brouillon) ne soit bloquée.
- **Parité Mac / Web / Mobile** : toutes les nouvelles commandes de consultation de traces et de maintenance de stockage fonctionnent à l'identique dans l'application Mac et dans un navigateur associé.

## Exigences fonctionnelles

- **FR-001** : Le portail web du Bureau DOIT exposer un flux d'événements temps réel authentifié réservé aux appareils associés valides, avec battement de maintien régulier et fermeture immédiate en cas de révocation de l'appareil.
- **FR-002** : Le client web et mobile DOIT s'abonner automatiquement à ce flux temps réel (y compris pour le poste associé sélectionné), suspendre le sondage rapide tant que le flux est connecté, et se reconnecter automatiquement avec repli temporaire sur le sondage en cas de coupure.
- **FR-003** : Les communications entre postes associés DOIVENT réutiliser des connexions chiffrées persistantes et relayer les événements temps réel d'un poste associé uniquement lorsqu'au moins un client écoute ce poste.
- **FR-004** : Le rafraîchissement de l'interface DOIT distinguer les événements limités à une conversation de ceux touchant l'arborescence globale, afin de ne jamais relire la conversation ouverte lorsqu'un événement concerne un autre fil.
- **FR-005** : L'affichage des conversations DOIT mettre en cache le rendu des messages inchangés et alléger le calcul de mise en page des messages situés hors de la zone visible, tout en conservant le défilement stable et la recherche.
- **FR-006** : La colonne de navigation DOIT actualiser ses sections et lignes par comparaison ciblée plutôt que par remplacement systématique de tout son arbre DOM lorsque seules certaines entrées changent.
- **FR-007** : La base locale du Bureau DOIT fonctionner en mode journalisé rapide et sûr contre les coupures applicatives, avec point de contrôle automatique borné.
- **FR-008** : Le Bureau DOIT appliquer une politique de rétention automatique et déclenchable à la demande, réglable sur `24 heures`, `7 jours` (valeur par défaut) ou `30 jours`, qui remplace par curseur incrémental les sorties techniques brutes expirées de plus de 4 Kio (hors messages du récit `note`/`assistant_message`, rendus visuels `html_render`, preuves de délégation, tours actifs et agents en transfert) par un témoin compact explicite, allège le journal interne `events` des missions de sous-agents délégués terminées hors délai tout en conservant leurs clés et reçus, nettoie les fichiers d'identité expirés des processus disparus dans `agent-names` et `agent-pids` selon leur format typé, et récupère progressivement les pages disque libres.
- **FR-009** : La politique de rétention NE DOIT JAMAIS supprimer de messages humains, de réponses d'agents, de résumés, de pièces jointes, de dictionnaires de prononciation ni de configurations de confidentialité.
- **FR-010** : Le Bureau DOIT enregistrer des traces de performance locales bornées et sans données personnelles (durées des commandes, attentes base, appels inter-postes, jalons de mission dont le délai avant premier morceau et les passages de rétention) et les présenter en langage clair dans une vue « Rayon X » du reçu ainsi que dans les paramètres.

## Entités clés

- **Flux d'événements d'appareil** : session de diffusion continue rattachée à un appareil authentifié et à un poste observé (local ou pair associé).
- **Jalon de performance (Rayon X)** : mesure horodatée d'une opération ou d'une mission (identifiant, poste, opération, durée totale, attente base, délai premier retour, résultat), conservée en mémoire bornée et en journal rotatif privé.
- **Politique et bilan de rétention** : durée choisie (`1`, `7` ou `30` jours), compteurs d'éléments purgés (sorties brutes expirées, missions éphémères retirées, fichiers de cache orphelins supprimés, pages récupérées) et date du dernier passage.

## Critères de réussite

- **SC-001** : Dans un navigateur associé, un morceau de réponse ou un changement d'état de mission s'affiche en moins de **150 ms** en réseau local (contre 700 ms à 5 500 ms par sondage auparavant).
- **SC-002** : Tant que le flux temps réel du navigateur est connecté, le nombre de requêtes périodiques `changes` tombe d'au moins **90 %** (un simple contrôle de vie espacé au lieu d'un appel toutes les 0,7 à 2,5 secondes).
- **SC-003** : Sur une conversation de 250 messages, l'ajout d'un morceau ou d'un message met à jour l'écran en moins de **16 ms** côté rendu des messages existants (0 recalcul de mise en forme sur les 249 messages inchangés) et conserve 100 % du focus et de la sélection active.
- **SC-004** : Un passage de rétention sur un jeu de données contenant des sorties brutes expirées (> 4 Kio), des sous-agents éphémères terminés et des fichiers de cache orphelins conserve **100 %** des messages de conversation tout en purgeant **100 %** des éléments éligibles hors délai en transactions unitaires inférieures à **50 ms**.
- **SC-005** : 100 % des nouvelles commandes et vues (`Rayon X`, réglage et exécution de la rétention, flux temps réel) sont utilisables à l'identique dans la fenêtre Mac et dans le navigateur web associé, avec `0 FAIL` et `0 WARN` aux contrôles de qualité et d'interface.

## Hypothèses et dépendances

- Le proxy inverse devant le portail web (Caddy sur Cartae) respecte l'en-tête standard `X-Accel-Buffering: no` / `Cache-Control: no-cache` pour relayer immédiatement chaque événement SSE sans tamponnage.
- Sur une base existante déjà créée sans `auto_vacuum = INCREMENTAL`, la purge libère immédiatement les pages internes réutilisables pour toutes les écritures suivantes (stoppant toute croissance du fichier de 19 Gio), et le Bureau indique clairement la part d'espace réutilisable en place ainsi que la récupération incrémentale active sur toute base compatible.
