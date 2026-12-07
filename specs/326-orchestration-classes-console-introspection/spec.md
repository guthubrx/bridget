# Spécification Fonctionnelle : Orchestration par Classes, Configuration en Cascade, Console Incarnée, Parallélisme Git et Observateur 24 h (Spec 326)

- **Identifiant** : `326-orchestration-classes-console-introspection`
- **Chantier Roadmap / Kairn** : `BR-C9-ORCHESTRATION-CLASSES-CONSOLE` (`spec326-lot1-settings-classes-quotas-cache`, `spec326-lot2-console-parametres-identite-projets`, `spec326-lot3-gardes-git-join-train`, `spec326-lot4-observateur-24h-suggestions`)
- **Branche cible** : `main` (décision projet du 10 novembre 2026)
- **Date de création** : 2026-12-07
- **Statut** : Draft validé pour planification
- **Dépendances avec les spécifications existantes** : étend `309-automanaged-comptes-modeles-cli` (découverte modèles), `316-graphes-frugalite-quotas-mesure` (paliers de modèles et métriques de convergence), `317-graphes-mapreduce-bestofn-escalade` (`map` et escalade), `321-multi-comptes-switch-arbitre-quotas` (arbitrage multi-comptes Zéro gâchis), `324-pont-kairn-surface-produit` et `325-poste-couts-jetons-limites` (console Web et liaison Kairn).

---

## 1. Contexte, demande initiale et reformulation (Phase 0)

### Demande initiale
Remplacer les préférences et classements codés en dur par un système de configuration personnel hors Git (avec surcharges par projet et personnalisation visuelle dans la console Web façon T3 Code, incluant icônes et couleurs), remplacer l'ancien classement inutilisé (`light / standard / frontier`) par 4 classes vivantes (`S / A / B / C`) alimentées par la découverte automatique des modèles, donner le contrôle de la pause et de la bascule sur épuisement de quota via 4 niveaux configurables tout en protégeant le cache chaud des fournisseurs, débloquer la parallélisation dans les graphes (fusion Git automatique sans empêcher le choix explicite d'un modèle fort pour les tâches 3D, pré-vérification économique et gardes mécaniques à 0 jeton), et ajouter un observateur quotidien des 24 dernières heures (algorithmique à 0 jeton + synthèse sémantique optionnelle sur petit modèle) proposant des améliorations de configuration validables en un clic.

### Demande reformulée retenue
Faire passer Bridget d'un routeur partiellement figé (80,3 % d'appels épinglés en dur, 0,0 % d'utilisation de `map`, préférences codées dans le code source, pause sur quota imposée sans prévenir le demandeur, page Paramètres monolithique) à une plateforme d'orchestration paramétrable à chaud, non intrusive et économe en jetons :
1. **Configuration en cascade hors Git (`Usine neutre -> Instance utilisateur -> Projet`)** : aucune préférence personnelle ni ordre de fournisseurs en dur dans le dépôt ; fichier privé de l'utilisateur hors Git initialisé avec les valeurs observées de son environnement et modifiable à chaud depuis la console Web, avec surcharges par projet et indication claire de l'héritage.
2. **Découverte automatique et 4 Classes de capacité (`S / A / B / C`)** : tout modèle découvert auprès des fournisseurs est immédiatement utilisable (placé par prudence en Classe `A` avec un indicateur « Nouveau à classer » tant que l'utilisateur ne l'a pas rangé) ; délégation par classe `S / A / B / C` ou par épinglage explicite justifié (`pin` avec motif).
3. **Politique d'épuisement de forfait à 4 niveaux et affinité de cache chaud (5 minutes)** : fin de la mise en pause implicite (`resume_on_limit` désactivé par défaut) ; 4 comportements configurables par l'administrateur (`forbid`, `propose`, `switch_and_report`, `switch_silent`) limités à la même classe de capacité avant le départ ; protection des sessions en cours pour ne jamais détruire un cache chaud en plein tour ; fidélité de 5 minutes au même couple `(compte, modèle)` sur un projet actif tant que la marge de forfait reste suffisante (>= 10 %).
4. **Parallélisme de graphes débloqué et gardes pré-revue à 0 jeton** : indépendance complète entre parallélisation et choix du modèle (classe `B` abondante ou modèle `S` explicite pour la 3D), contrôle de périmètre de fichiers par branche parallèle (`owned_paths`), étape native de fusion Git à 0 jeton (`git_join`) avant la porte de tests et l'audit final, pré-vérificateur optionnel de premier niveau, 6 gardes mécaniques pré-revue (< 50 ms, incluant l'interdiction de laisser des fichiers oubliés hors commit et des exclusions pour les fichiers de tests), et atterrissage Git sécurisé hors dossier de travail sale.
5. **Console Web incarnée et Observateur quotidien 24 h** : espace Paramètres structuré par rubriques (un seul bouton d'enregistrement par rubrique), choix d'une icône et d'une couleur parmi 18 teintes pour chaque projet et chaque machine diffusées dans tous les écrans de la console, et observateur des 24 dernières heures (analyse mathématique et lexicale à 0 jeton complétée en option par un petit modèle choisi par l'utilisateur) présentant uniquement des propositions étayées (>= 3 occurrences) applicables ou bannissables en un clic avec vérification d'impact à 7 jours.

---

## 2. Scénarios Utilisateur et Recette

### Scénario 1 (Priorité P1) : Déléguer par classe `S / A / B / C` ou par épinglage motivé sans réglage en dur
- **Acteurs** : Agent chef d'orchestre, administrateur Bridget.
- **Parcours** :
  1. Un fournisseur publie un nouveau modèle : Bridget le détecte automatiquement, le rend utilisable immédiatement, le classe provisoirement en `A` et affiche un badge « Nouveau · À classer » dans la console.
  2. Un agent délègue une tâche en demandant `tier: "S"` (ou `"A"`, `"B"`, `"C"`) : Bridget choisit le meilleur compte/machine disponible selon l'ordre configuré par l'utilisateur dans son fichier personnel hors Git, en conservant le même couple `(compte, modèle)` si le même projet a tourné il y a moins de 5 minutes et garde au moins 10 % de forfait.
  3. Pour une tâche spécialisée (ex. géométrie 3D), l'agent impose un modèle précis avec un motif court (`pin`) : Bridget respecte strictement ce modèle sans commentaire moralisateur.
- **Vérification d'acceptation** : un dépôt cloné à neuf sans fichier personnel utilise des valeurs d'usine neutres (aucun nom de machine ni ordre de fournisseur personnel) ; sur l'instance de l'utilisateur, son fichier personnel hors Git restitue ses 4 classes et son ordre de préférence.

### Scénario 2 (Priorité P1) : Gérer proprement un forfait épuisé selon les 4 politiques sans geler la tâche en douce
- **Acteurs** : Agent demandeur, administrateur Bridget.
- **Parcours** :
  1. Sans option explicite de mise en pause (`resume_on_limit`), une tâche confrontée à un forfait épuisé n'est jamais endormie silencieusement pendant plusieurs heures.
  2. Selon le réglage de l'instance (différenciable entre producteur et vérificateur) :
     - en mode `forbid`, Bridget n'autorise qu'un autre compte du même modèle exact, sinon échoue avec l'heure de recharge ;
     - en mode `propose`, Bridget répond immédiatement avec l'heure de recharge et uniquement des alternatives disponibles de **même classe** (`S` pour `S`), permettant au demandeur de choisir entre pause explicite et bascule ;
     - en mode `switch_and_report`, Bridget bascule avant le départ vers un candidat disponible de même classe (même sur une autre machine de la flotte) et mentionne clairement dans le résultat le modèle demandé et le modèle exécuté ;
     - en mode `switch_silent`, Bridget effectue cette même bascule avant départ sans alerte.
  3. Si l'épuisement survient en plein vol après un premier tour ayant déjà modifié des fichiers et construit un cache chaud, Bridget ne change jamais sauvagement de fournisseur au milieu d'un tour sale.

### Scénario 3 (Priorité P1) : Personnaliser les projets, les couleurs, les icônes et les règles par projet dans la console Web
- **Acteurs** : Utilisateur humain dans la console Web Bridget.
- **Parcours** :
  1. L'utilisateur ouvre `Paramètres` : la vue est organisée en rubriques latérales claires (au plus une action primaire d'enregistrement par rubrique).
  2. Il attribue à chaque projet (ex. Parix, Revue, Bridget, Roadmap) et machine une icône et une couleur parmi 18 teintes : cette identité visuelle s'affiche immédiatement dans Activité, Énergie & Routage et Paramètres.
  3. Il sélectionne un projet précis pour personnaliser une règle (par exemple son modèle 3D préféré ou une garde de taille de fichier) : l'écran indique clairement quels champs sont « Hérités du global » et lesquels sont « Personnalisés », avec un bouton `↺` pour rétablir l'héritage global.

### Scénario 4 (Priorité P1) : Exécuter des graphes parallèles avec fusion Git automatique et gardes à 0 jeton
- **Acteurs** : Agent chef d'orchestre exécutant un chantier parallèle.
- **Parcours** :
  1. L'agent soumet un graphe comportant plusieurs branches parallèles (ou un `map`), chacune utilisant soit la Classe `B` (pour écouler les forfaits abondants), soit un modèle explicite (`Astra` / `Opus`), avec un périmètre optionnel de fichiers autorisés (`owned_paths`).
  2. À la fin de chaque producteur, Bridget exécute en moins de 50 ms (0 jeton IA) les gardes configurées : refus immédiat vers le producteur encore chaud s'il a laissé des fichiers non committés (`dirty`), violé le format de commit, introduit un motif interdit hors chemins exclus (`*test*`), dépassé une taille maximale ou créé un lien symbolique sortant.
  3. Une étape native `git_join` fusionne à 0 jeton les commits des branches parallèles, vérifie la porte de tests du projet (`gate`), puis transmet le résultat unifié à l'auditeur final (avec possibilité d'un pré-vérificateur Classe `B` rapide avant le vérificateur principal) et, si demandé, intègre les commits validés sur `main` via un dossier d'intégration détaché sans jamais écraser un dossier principal contenant des modifications locales.

### Scénario 5 (Priorité P2) : Recevoir et appliquer en un clic les propositions de l'Observateur quotidien 24 h
- **Acteurs** : Utilisateur humain dans la console Web Bridget.
- **Parcours** :
  1. Une fois par 24 h (ou sur clic manuel), Bridget analyse l'historique récent en deux passes : d'abord une passe purement mathématique et lexicale à 0 jeton (pertes de cache > 5 min, épinglages répétés, motifs de rejet `revise` récurrents >= 3 fois, forfaits sous-consommés), puis, uniquement si l'utilisateur a activé un petit modèle dédié dans Paramètres, une synthèse courte des motifs de rejet.
  2. Si aucun motif n'atteint le seuil minimal de preuve (3 occurrences hors pannes réseau), la boîte reste vide (zéro bruit).
  3. Lorsqu'une amélioration est prouvée, la console affiche la preuve chiffrée, l'aperçu exact de la modification de configuration et trois actions : `Appliquer`, `Ignorer`, `Ne plus proposer`. Sept jours après une application, Bridget affiche l'évolution mesurée avant/après et permet d'annuler en un clic en cas de régression.

---

## 3. Cas limites identifiés
- **Modèle inconnu fraîchement sorti** : doit rester utilisable immédiatement, classé par défaut en `A` avec marquage visuel « À classer », sans jamais faire planter le chargement du catalogue.
- **Motif interdit présent dans un test unitaire** : les chemins exclus (`exclude_paths`, ex. `*test*`) empêchent tout faux positif bloquant.
- **Conflit entre deux branches parallèles dans `git_join`** : si `owned_paths` est violé ou si deux branches modifient les mêmes lignes, `git_join` échoue proprement avec la liste exacte des fichiers en conflit sans corrompre aucun dépôt.
- **Dossier principal `main` contenant des modifications locales non committées** : l'atterrissage automatique met à jour la référence via une vue d'intégration isolée (ou s'arrête proprement avec un état explicite) sans jamais écraser ni réinitialiser les fichiers non committés de l'utilisateur.
- **Panne ou absence du petit modèle de l'Observateur 24 h** : la passe 1 (100 % algorithmique à 0 jeton) produit quand même ses constats chiffrés sans échec global.

---

## 4. Exigences Fonctionnelles (testables)

- **FR-001** : Le système DOIT charger et sauvegarder de façon atomique (droits restreints au propriétaire) un fichier de configuration personnel hors du dépôt Git, rechargeable à chaud sans redémarrer le démon, et ne conserver aucune préférence personnelle ni classement arbitraire de fournisseurs en dur dans le code source.
- **FR-002** : La configuration DOIT supporter une cascade à trois niveaux (`Défaut d'usine neutre -> Instance globale -> Surcharge par projet`) où toute clé non surchargée sur un projet hérite dynamiquement du réglage global et peut être réinitialisée individuellement.
- **FR-003** : Le système DOIT exposer quatre classes de modèles (`S`, `A`, `B`, `C`) alimentées par la découverte automatique des fournisseurs ; tout modèle découvert non encore classé par l'utilisateur DOIT être utilisable immédiatement et affecté par prudence à la classe `A` avec un indicateur « Nouveau à classer ».
- **FR-004** : Les outils de délégation automatique et de graphes DOIVENT accepter le choix d'une classe (`S`, `A`, `B`, `C`) tout en restant rétrocompatibles avec les anciens paliers (`frontier` -> `S`, `standard` -> `A`, `light` -> `B`/`C`) et en autorisant l'épinglage explicite d'un modèle/machine accompagné d'une raison (`pin`).
- **FR-005** : La mise en pause sur limite d'usage (`resume_on_limit`) DOIT être inactive (`false`) par défaut sauf demande explicite de l'appelant ou de la configuration.
- **FR-006** : En cas de forfait épuisé avant le départ d'une tâche, le système DOIT appliquer la politique configurée parmi quatre modes (`forbid`, `propose`, `switch_and_report`, `switch_silent`), en ne proposant ou sélectionnant que des candidats disponibles de **même classe de capacité**, et en protégeant les sessions déjà lancées contre tout changement sauvage de fournisseur en plein tour.
- **FR-007** : Le routeur DOIT appliquer une affinité de cache chaud glissante (5 minutes par défaut, configurable) privilégiant le même couple `(compte, modèle)` pour un même projet tant que la marge restante du forfait dépasse un seuil minimal (10 % par défaut), puis rééquilibrer librement au-delà de cette fenêtre.
- **FR-008** : Après chaque tour producteur dans un graphe, le système DOIT exécuter à 0 jeton IA les gardes mécaniques configurées (absence de fichiers oubliés non committés `dirty = 0`, format de message de commit, motifs interdits sur lignes ajoutées avec chemins exclus `exclude_paths`, limites de taille/chemins interdits, absence de liens symboliques sortants) et renvoyer immédiatement le détail précis au producteur encore chaud en cas d'écart.
- **FR-009** : Le moteur de graphes DOIT supporter une étape déterministe de fusion (`git_join`) à 0 jeton IA assemblant les commits de plusieurs étapes ou branches `map` parallèles (qu'elles utilisent une classe `B` ou un modèle explicite), avec vérification optionnelle de périmètres de fichiers disjoints (`owned_paths`), un pré-vérificateur rapide optionnel avant le vérificateur principal, et une option d'atterrissage Git sécurisé hors dossier principal sale.
- **FR-010** : La console Web DOIT restructurer l'espace `Paramètres` en rubriques latérales (un seul bouton d'enregistrement primaire par rubrique, conformité stricte à la politique de sécurité sans style inline), permettre de choisir une icône et une couleur parmi 18 teintes pour chaque projet et chaque machine, et répercuter cette identité visuelle dans les vues de la console.
- **FR-011** : Le système DOIT fournir un Observateur 24 h exécutant d'abord une analyse statistique et lexicale déterministe à 0 jeton (seuil minimal de 3 occurrences hors erreurs réseau), complétée uniquement sur option par une synthèse via un petit modèle choisi par l'utilisateur, et présenter dans la console des propositions actionnables en un clic (`Appliquer`, `Ignorer`, `Ne plus proposer`) avec mesure comparative à 7 jours.

---

## 5. Entités Clés
- **InstanceSettings & ProjectSettingsOverride** : configuration globale hors Git et dictionnaire de surcharges par projet (identité visuelle icône/couleur, classes `S/A/B/C`, politique quota, affinité cache, gardes pré-revue, options Git, moteur d'observation 24 h).
- **ModelTierCatalog** : correspondance entre les modèles découverts automatiquement et les 4 classes `S / A / B / C` + liste des modèles nouvellement découverts non encore classés.
- **ProjectCacheAffinity** : mémoire glissante par `(projet, classe)` du dernier couple `(compte, modèle, horodatage)` pour préserver le cache chaud fournisseur.
- **PreVerifyGuardReport** : résultat déterministe instantané des 6 gardes mécaniques sur un worktree et son commit.
- **GitJoinStep & LandTrainBatch** : définition et résultat d'assemblage Git multi-branches et d'intégration sécurisée hors dossier actif.
- **IntrospectionSuggestion** : recommandation fondée sur >= 3 preuves mesurées sur 24 h, portant son diff de configuration, son statut (`pending`, `applied`, `ignored`, `banned`) et son bilan avant/après à J+7.

---

## 6. Critères de Réussite Mesurables
1. **Zéro préférence personnelle en dur** : 100 % des classements de familles, politiques de pause/bascule et gardes personnelles proviennent de la configuration chargeable à chaud, tandis qu'une installation vierge démarre avec des valeurs neutres.
2. **Adoption immédiate des nouveaux modèles** : 100 % des modèles annoncés par les adaptateurs connectés apparaissent dans la console et sont routables sans recompilation en moins d'un cycle de rafraîchissement.
3. **Protection du travail et des caches** : 0 mise en pause silencieuse non demandée, 0 substitution de modèle vers une classe inférieure, et conservation du couple `(compte, modèle)` sur 100 % des appels consécutifs d'un même projet espacés de moins de 5 minutes tant que le forfait dépasse 10 %.
4. **Parallélisme et propreté Git à 0 jeton** : 100 % des worktrees producteurs ayant oublié un fichier non committé sont interceptés en moins de 50 ms à 0 jeton de vérificateur, et un graphe parallèle à N branches disjointes fusionne et valide ses commits via `git_join` sans intervention d'un agent IA intermédiaire.
5. **Qualité d'interface et sobriété de l'Observateur** : 0 échec au contrôle mécanique de grammaire d'interface (`audit_ecran.py`) sur toutes les nouvelles rubriques en thème clair et sombre, et 0 suggestion émise par l'Observateur 24 h en dessous du seuil de 3 occurrences prouvées.

---

## 7. Hypothèses retenues
- Le fichier personnel vit dans `~/.config/bridget/settings.json` (sur le démon maître `cartae` et synchronisé/lu via le canal d'administration existant de la console), sans casser les fichiers existants `agents.json`, `automanaged.json` et `kairn.json`.
- Les anciens appels utilisant encore `model_tier: "light" | "standard" | "frontier"` restent acceptés par compatibilité ascendante transparente (`frontier` -> `S`, `standard` -> `A`, `light` -> `B`).
