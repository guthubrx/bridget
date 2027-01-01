# Spécification 381 : Ouverture et pilotage directs des terminaux CLI sans rattachement projet bloquant

**Branche / Lot** : `br-20270101-terminaux-libres` (chantier Kairn `BR-C10-BUREAU`)
**Date** : 2027-01-01
**Statut** : Implémenté

## Phase 0 : Cadrage et reformulation

### Demande initiale de François
- « Je ne comprends pas pourquoi quand j'ai un agent dans la barre de gauche et que je clique dessus, s'il est pas raccordé à un projet, on dit Ah, il faut le raccorder à un projet. Bah pourquoi je veux juste voir ce qu'il raconte, est ce qu'il y a une raison technique ou philosophique qui m'oblige ? »
- « En fait, là où ça marche pas, c'est que les agents que je vois à gauche, c'est des agents que j'ai moi-même lancés dans des terminaux donc ça me permettrait de voir si je peux commencer à les voir dans mon bureau, ça me permettrait d'aller voir sur mon téléphone et je vois pas pourquoi je pourrais le faire dans le terminal et pas dans Bridget Bureau. En fait, ça n'est pas cohérent donc, en fait, je veux pas que ça soit de la lecture only : dans le terminal avec la CLI et bridget codex ou bridget claude ou peu importe, j'interagis avec eux depuis des heures. »

### Demande reformulée
Permettre à l'utilisateur d'ouvrir en un seul clic, depuis le Bureau Bridget sur Mac comme depuis le navigateur ou le téléphone, toute session d'agent lancée dans un terminal CLI (`bridget codex`, `bridget claude`, etc., locale ou distante) affichée dans la barre de gauche, pour **lire son historique en direct et continuer à lui écrire immédiatement**, sans aucune fenêtre modale demandant de choisir un projet :
1. Si le dossier du terminal correspond déjà à un projet déclaré du Bureau, le terminal est rattaché silencieusement à ce projet et sa conversation s'ouvre immédiatement.
2. Si le dossier du terminal ne correspond à aucun projet déclaré du Bureau (ou si le terminal tourne sur une autre machine), il s'ouvre immédiatement dans un espace dédié **« Terminaux »** (hors projet), accessible sur Mac et sur téléphone, en lecture et en écriture complètes.
3. Le classement ultérieur dans un projet précis de la barre de gauche reste disponible à la demande (optionnel), en conservant le fil et ses messages.
4. Aucun nouveau processus n'est lancé, aucun mandat de dossier n'est élargi, et les barrières inter-projets entre agents IA restent strictement intactes.

### Ce que cela apporte
- **Cohérence complète terminal / Bureau / téléphone** : un agent déjà lancé par l'utilisateur dans son terminal devient immédiatement consultable et pilotable depuis le Bureau et le téléphone, sans friction artificielle.
- **Zéro double architecture** : les terminaux ouverts dans l'espace « Terminaux » réutilisent le même objet conversation (tuiles, favoris, recherche, lecture vocale, file d'attente, portail mobile).
- **Sécurité vérifiée côté moteur** : seul un opérateur humain Bureau attesté (`desktop_operator`) est dispensé du motif inter-projets vers une session CLI vivante ; les agents IA entre eux conservent 100 % des contrôles inter-projets.

### Exclusions explicites
- Aucune délégation automatique (`bridget_auto_delegate`) ni création d'agent `auto` dans l'espace « Terminaux » : cet espace héberge uniquement les sessions CLI déjà ouvertes.
- Aucun changement de comportement pour les fils T3 ni pour les agents délégués natifs.

---

## Histoires utilisateur et critères d'acceptation

### US1 (P1) : Ouverture en un clic d'un terminal dont le projet existe déjà dans le Bureau
- **Étant donné** une session CLI vivante affichée dans « À classer » dans la barre de gauche dont le dossier correspond déjà à un unique projet du Bureau,
- **Quand** l'utilisateur clique dessus (sur Mac ou sur téléphone/navigateur),
- **Alors** aucune fenêtre modale ne s'affiche : la fiche est rattachée automatiquement à ce projet (avec activation de la liaison Bridget si elle était éteinte sur ce projet) et la conversation s'ouvre immédiatement en lecture et en écriture.

### US2 (P1) : Ouverture en un clic d'un terminal hors projet (local ou distant) dans l'espace « Terminaux »
- **Étant donné** une session CLI vivante affichée dans « À classer » dont le dossier ne correspond à aucun projet du Bureau (dossier inconnu, dossier personnel, ou machine distante comme `cartae`, `ksstore`, `ines`),
- **Quand** l'utilisateur clique dessus (sur Mac ou sur téléphone/navigateur),
- **Alors** aucune fenêtre modale ne s'affiche : le Bureau crée ou réutilise l'espace système **« Terminaux »** (hors dépôt Git, sans possibilité de créer des agents `auto`), y attache la session CLI par son identifiant unique (`agent_id`) et ouvre immédiatement sa conversation.
- **Et** l'historique en direct du terminal s'affiche (via `bridget journal`), **et** l'utilisateur peut envoyer des messages (`bridget_send`) sans refus `cross_project_reason_required` ni erreur de projet inconnu.

### US3 (P2) : Classement ultérieur optionnel vers un projet
- **Étant donné** un terminal déjà ouvert dans l'espace « Terminaux » (y compris après avoir échangé des messages),
- **Quand** l'utilisateur choisit « Classer dans un projet… » dans le menu contextuel de cet agent et sélectionne un projet du Bureau,
- **Alors** la fiche, son fil, ses messages, ses jobs et ses fichiers associés sont déplacés proprement vers le projet choisi dans une transaction atomique, sans perte d'historique.

### US4 (P1) : Sécurité, identité stricte et barrières inter-projets préservées
- L'identification d'un terminal repose exclusivement sur son `agent_id` unique (UUID) dans le roster vivant (`hits.length === 1`), jamais sur le seul nom affiché.
- Côté moteur Rust, l'exemption de `cross_project_reason` s'applique **uniquement** lorsque l'expéditeur est un `desktop_operator` attesté (`delegated_origin.is_none()`) **et** que le destinataire est une session CLI vivante non gérée (`PresenceMode::Cli`, non `operator`, non présente dans `managed_by_instance`).
- Un agent IA écrivant à un terminal CLI d'un autre projet continue de recevoir `cross_project_reason_required` sans aucun changement.
- L'espace « Terminaux » refuse toute création d'agent `auto` ou de délégation de mission (`terminalSpace: true`).

---

## Critères de succès mesurables
- **SC1** : Cliquer sur un terminal « À classer » (projet connu ou hors projet / distant) ouvre sa conversation en 1 geste sans modale (vérifié par test unitaire `service`/`store`/`navigation` et test navigateur/DOM).
- **SC2** : Un envoi `bridget_send` d'un `desktop_operator` vers un terminal CLI d'un autre projet (ou sans projet) réussit côté daemon sans `cross_project_reason`, tandis qu'un envoi d'un agent IA ordinaire vers le même terminal reste refusé par `cross_project_reason_required` (prouvé par tests Rust dédiés).
- **SC3** : L'historique (`contactHistory`) et l'envoi (`actions.mjs` + `bridge.mjs`) fonctionnent dans l'espace « Terminaux » pour un terminal local hors projet ET pour un terminal distant, sur Mac et via l'API web/mobile (prouvé par tests Node `node --test`).
- **SC4** : Déplacer un terminal de « Terminaux » vers un projet du Bureau préserve l'intégralité des messages et du fil (prouvé par test unitaire `store.test.mjs` / `terminaux-libres.test.mjs`).
- **SC5** : Zéro régression sur les tests existants Desktop (`node --test`, `oxlint`) et daemon (`native149_`, tests `communication` / `desktop_operator`).
