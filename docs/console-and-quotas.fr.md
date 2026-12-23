# Console Web et Quotas zéro-jeton

[English](console-and-quotas.md) · [Français](console-and-quotas.fr.md) · [Documentation](README.fr.md)

Bridget embarque une console web locale (`bridget ui`) et une sonde de quotas sans consommation de jetons LLM (`bridget usage` / `bridget_usage`) pour suivre en direct les graphes de tâches et boucles de convergence, consulter vos abonnements (y compris les comptes précédemment observés hors session active), gérer vos comptes sur toutes vos machines fédérées en SSH, mettre à jour les clients CLI sur toute la flotte et piloter les mises à jour depuis une interface unique.

## Ouvrir la console web locale

```sh
bridget ui             # Ouvre la vue par défaut
bridget ui activity    # Ouvre directement Activité & Graphes en direct
bridget ui usage       # Ouvre directement Quotas & Abonnements
bridget ui accounts    # Ouvre l'onglet Comptes
bridget ui machines    # Ouvre l'onglet Machines & Clients CLI
bridget ui settings    # Ouvre les Paramètres, l'Apparence et les mises à jour de la flotte
```

La console écoute uniquement sur `127.0.0.1`, utilise un jeton de session éphémère transmis par fragment d'URL (`#bt=...` aussitôt déplacé dans `sessionStorage`), conserve l'onglet actif (`?view=...` + `localStorage`) et le filtre quotas au rechargement de la page, propose un rail latéral d'icônes pliable (`60px` compact ou déplié avec l'état des machines) et regroupe les thèmes **Système**, **Clair** et **Sombre** dans **Paramètres**.

---

## Activité & Graphes en direct (`bridget ui activity`)

![Console Web Bridget : Activité en direct, Graphes de tâches et Convergence en thème sombre](assets/console-activity-dark.png)

- **Graphe DAG logarithmique et frise de convergence** : chaque étape s'affiche sous forme de carte dont la largeur reflète sa durée sur une échelle logarithmique, reliée par ses dépendances et ses branches conditionnelles (`Plan B`, `si échec`).
- **Couleur = statut, motif = nature** : les segments pleins représentent la production de code, les pilules verticales les tests déterministes **Gate** (0 jeton), les hachures vertes la **Vérification** orthogonale inter-fournisseurs, et les hachures ambrées les **Révisions** corrigées à l'itération suivante. Le survol de chaque segment ouvre une bulle opaque avec durée, commit, verdict et points bloquants.
- **Inspecteur ancré et mode Replay** : cliquez sur un nœud pour consulter ses itérations, sa commande Gate, ses jetons, son coût estimé, ses consignes/résultats et le tableau noir partagé ; basculez en mode **Replay** pour rejouer les jalons enregistrés ou ouvrez **? Légende** sur la même barre.
- **Filtres par chips cumulables, tri et recherche** : combinez les filtres (`Multi-nœuds`, `En cours`, `Échecs`, `Graphes`, `Unitaires`, moteur, recherche globale `⌘K`), retirez chaque critère individuellement (`×`), et triez par date, activité, durée ou coût. Les graphes et tâches actifs peuvent être annulés directement depuis l'en-tête.

---

## Quotas & Abonnements (`bridget ui usage` / `bridget usage`)

![Console Web Bridget : Quotas & Abonnements en thème sombre](assets/console-usage-dark.png)

Les comptes sont regroupés par fournisseur et dédupliqués automatiquement lorsque plusieurs machines partagent le même abonnement :

- **Jauges de rythme chronologiques** : chaque fenêtre active `5h` ou `7j` affiche ses dates/heures exactes de début et de fin, un curseur `Maintenant` sur la ligne de temps, une zone bleue hachurée en cas de retard sur le calendrier (`~XX % perdus`) et un dépassement ambre en cas d'avance (`à sec ~Xh avant`). Les colonnes restent alignées (`5h` à gauche, `7j` à droite ; la colonne `5h` reste vide quand le forfait n'en a pas), et l'en-tête d'un fournisseur affiche un pourcentage pondéré par le tarif mensuel lorsque plusieurs comptes ont des forfaits différents.
- **Arbitrage « Zéro gâchis » et paliers 2026 en 1 clic** : cliquez sur un badge de forfait (`Forfait ? ✎`) pour choisir en 1 clic un palier 2026 (Codex `Free` à `Pro 500`, Claude `Pro` / `Team` / `Max 5x` / `Ultra`, Antigravity `Gratuit` à `AI Ultra 200`, Cursor `Free` à `Ultra`) ou saisir un tarif personnalisé. En mode `Auto · Zéro gâchis`, Bridget classe les comptes selon le retard réel par rapport au calendrier, le rythme horaire à écouler, les fenêtres `5h` proches d'expirer, les resets en banque et le poids réel du forfait (appliqué avant le calcul du score), tout en freinant les comptes déjà en avance. Sur Antigravity, les pools `Gemini` et `Claude/GPT` sont routés séparément ; en auto-délégation moteur libre, ce score arbitre aussi entre fournisseurs.
- **Paliers de modèles et garde-fou qualité** : un panneau repliable **Paliers de modèles & garde-fou qualité** est accessible directement sur l'écran Quotas (filtré par fournisseur) et dans Comptes pour répartir les modèles en `Palier 1 · Élite`, `Palier 2 · Courant` ou `Palier 3 · Éco` avec suivi empirique sur 30 jours.
- **Codex** : interroge le protocole local `codex app-server` (`account/rateLimits/read` et `account/read`) sans consommer aucun jeton LLM. Affiche le quota restant sur 7 jours, l'évolution horaire, le compte à rebours avec date courte au-delà de 24 h, l'e-mail du compte, le forfait et les resets accumulés avec leur date d'expiration.
- **Antigravity** : exécute des sondes `/usage` (`agy -p /usage`) isolées par profil afin qu'aucun compte Antigravity sur une même machine ne se mélange, sépare les fenêtres **Gemini** et **Claude/GPT** `5h`/`7j` et fusionne les doublons multi-machines par e-mail.
- **Claude** : lit l'état local (`claude auth status`) et interroge l'API d'usage OAuth sans jeton LLM (`GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1`), dédupliquée à un seul appel par e-mail de compte avec un cache de 5 minutes. Affiche les pourcentages exacts **5h** et **7j** ainsi que le nombre de resets disponibles et leurs dates d'expiration.
- **Comptes mémorisés hors session active (`Hors session active`)** : lorsque vous basculez de compte sur un fournisseur, Bridget conserve le dernier relevé et les échéances de réinitialisation pendant 14 jours afin de suivre la recharge du compte inactif, avec un bouton **Connecter** en un clic pour y revenir. Les fenêtres dont la date de reset est dépassée passent automatiquement à `100 % · réinitialisé` sans appel réseau. Ces comptes hors session sont strictement isolés du routage, des totaux de capacité et des alertes quota bas.
- **Cursor & GLM** : affiche l'état de connexion, le badge de forfait modifiable, les profils isolés et la détection explicite d'un trousseau macOS verrouillé (`keychain_locked`) avec déverrouillage interactif dans la modale de connexion SSH (voir « Trousseau d'un Mac distant »).
- **Matrice Machines** : croise chaque machine de la flotte avec chaque fournisseur pour identifier d'un coup d'œil quel compte tourne où, avec cellules cliquables pour connecter ou changer de compte.

### Commandes CLI et MCP

```sh
bridget usage                        # Résumé compact en terminal (cache 5 min)
bridget usage --refresh              # Force un relevé frais zéro-jeton sur la flotte
bridget usage claude                 # Filtre par fournisseur (codex, claude, antigravity, cursor, all)
bridget usage --html > quotas.html   # Export HTML autonome
bridget usage --json                 # Sortie JSON structurée pour les scripts
```

Dans une session d'agent enregistrée, l'outil MCP `bridget_usage` expose exactement la même vue (`format`, `provider`, `refresh`) à coût nul en jetons.

---

## Comptes & Profils isolés (`bridget ui accounts`)

![Console Web Bridget : Comptes multi-machines en thème clair](assets/console-accounts-light.png)

- **Synthèse des comptes connectés et vue multi-machines** : visualisez un compte par ligne avec l'ensemble des machines où il est actif (`Comptes connectés`), contrôlez les états connecté, à connecter, désactivé ou hors ligne, et isolez les actions urgentes via **Actions requises**.
- **Connexion OAuth groupée multi-serveurs** : cochez plusieurs lignes ou utilisez les raccourcis par fournisseur (`Codex partout`, `Claude partout`, `Antigravity partout`) pour connecter ou basculer un compte sur plusieurs machines à la suite.
- **Profils dédiés isolés** : ajoute des comptes isolés par fournisseur (`Compte dédié (isolé)`) à côté du compte principal et les active ou désactive pour le routage avec aperçu préalable sur le registre gardé.

---

## Machines SSH & Déploiement CLI (`bridget ui machines`)

![Console Web Bridget : Machines SSH et clients CLI en thème sombre](assets/console-machines-dark.png)

- **Inventaire de flotte** : OS, architecture, version Bridget, état du worker, joignabilité SSH et versions installées des CLI (`claude`, `codex`, `agy`, `agent`) avec vérification des versions amont.
- **Mises à jour CLI par machine ou sur toute la flotte** : installez ou mettez à jour les CLI officiels par machine, en lot (`Tout mettre à jour`), ou par client sur tous les serveurs joignables (`Par client (tous serveurs)`), avec sélection par cases et suivi en direct.
- **Cycle de vie fédération et diagnostic trousseau macOS** : ajoutez ou retirez un serveur de la fédération (y compris purge locale d'un hôte hors ligne) et détectez un trousseau macOS distant verrouillé ou à verrouillage automatique avec remédiation guidée.

---

## Paramètres de la flotte (`bridget ui settings`)

L'onglet **Paramètres** regroupe :

- **Apparence** : choix du thème **Système**, **Clair** ou **Sombre**.
- **Mises à jour Bridget par machine** : choix `Automatique`, `Manuel` ou `Défaut` pour chaque serveur, vérification manuelle et installation contrôlée. Voir [Mises à jour automatiques](automatic-updates.fr.md).
- **Automatismes de flotte (`automanaged.json`)** : mise à jour périodique des CLI officiels et synchronisation strictement additive des nouveaux modèles publiés.
- **Politique de routage** : mise en pause ou reprise du routage par machine ou connexion et réglage de `compilation_capacity` avec aperçu avant écriture.

---

## Confidentialité et périmètre des identifiants

- **Lecture strictement locale des jetons** : les jetons OAuth et clés API sont lus uniquement sur la machine qui les détient ; ils ne sont jamais journalisés, écrits dans le cache ni transmis par SSH.
- **Isolement loopback** : `bridget ui` écoute exclusivement sur `127.0.0.1` et n'ouvre aucun service HTTP public.
- **Cache borné** : le cache de 5 minutes conserve uniquement les pourcentages agrégés, les échéances de réinitialisation et les libellés d'affichage.

## Enrôlement de serveurs, coffre éphémère et préférences navigateur (Spec 322)

- **Assistant « + Ajouter un serveur »** (onglet `Machines`) : détecte automatiquement les pairs Tailscale (`GET /api/machines/tailscale-peers`, optionnel, sans jamais bloquer une connexion SSH classique), sonde automatiquement le port SSH (`22` puis `2222` si laissé sur Auto) et lance un pré-vol SSH (`POST /api/machines/preflight`) détectant l'OS, les CLI, `sudo` sans mot de passe, les profils existants (`~/.claude`, `~/.codex`), `gocryptfs`/`hdiutil` et `/dev/shm`. Deux choix indépendants et combinables sont proposés : **A. Compte Unix** (compte SSH actuel ou compte Unix dédié en `0700` si `sudo` est disponible) et **B. Protection** (standard dans `$HOME` ou protégé par skills RAM `/dev/shm` + coffre disque chiffré `gocryptfs`/`hdiutil`).
- **Installation du worker en 1 clic** : après ajout, le bouton `Installer / démarrer worker` (`POST /api/machines/install-worker`) provisionne le compte Unix dédié si demandé, copie le binaire `bridget`, dépose le secret `worker-<id>.credential` (`0600`) et démarre `bridget-worker-<id>.service` (`systemd --user`, `KillMode=process`, `SendSIGKILL=no`).
- **Rechargement à chaud du registre** : le bouton `Recharger registre à chaud` (`POST /api/registry/reload`, CLI `bridget registry reload`) recharge `agents.json` dans `bridget-core` sans redémarrer le daemon ni interrompre les workers actifs.
- **Pilotage du coffre serveur tiers** : chaque serveur configuré en mode `ephemeral_third_party` dispose sur sa carte des actions `État`, `Déverrouiller`, `Sync skills RAM` et `Verrouiller` (`POST /api/machines/vault`).
- **Persistance navigateur et bouton Réinitialiser** : la vue active, les filtres (`usageFilter`, `activityKind`, `activityState`, `activityEngine`, `activityMulti`, `activityQuery`), le tri (`activitySort`), le zoom DAG et l'état du panneau latéral sont conservés dans `localStorage` (`bridget_console_prefs_v1`). Le bouton `Réinitialiser` dans la barre supérieure remet toutes ces préférences à zéro.

## Trousseau d'un Mac distant

macOS verrouille le trousseau séparément pour chaque connexion SSH. L'ouvrir une fois ne suffit donc pas : la connexion suivante le retrouve fermé.

La case « Conserver le mot de passe sur ce Mac », décochée par défaut, évite de le ressaisir. Bridget vérifie le mot de passe, puis l'écrit sur le Mac concerné dans `~/.config/bridget/keychain-password` (droits 0600). Il le relit au début de ses connexions de compte et de ses relevés. Le mot de passe n'est conservé ni sur la machine qui pilote la flotte, ni dans un journal, ni dans les arguments d'un processus.

Limite : ce fichier est en clair. Toute personne ou tout programme qui agit avec votre compte sur ce Mac peut le lire. Réservez cette option à un Mac chiffré avec FileVault.

« Oublier le mot de passe du trousseau », dans la fiche de la machine, supprime ce fichier. Si le mot de passe de session change, Bridget retire l'ancien et le redemande.
