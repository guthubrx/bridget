# Spec 322 : Enrôlement unifié de serveur, coffre éphémère serveur tiers et rechargement à chaud du registre

**Statut** : En cours d'implémentation  
**Date** : 2026-12-02  
**Périmètre** : `bridget-transport`, `bridget-daemon` (daemon, CLI, console web)

## 1. Contexte et objectif

Lorsqu'un utilisateur veut utiliser Bridget sur un nouveau serveur (personnel, partagé, ou serveur tiers dont un autre administrateur détient `root`), trois manques actuels freinent l'exploitation :

1. **Rechargement du registre à froid** : l'ajout ou le retrait d'une machine dans `agents.json` oblige à redémarrer `bridget-core.service`, ce qui coupe brièvement les workers actifs.
2. **Pas d'enrôlement unifié ni de détection de terrain** : le propriétaire doit éditer `agents.json` à la main et ne dispose pas d'un pré-vol SSH vérifiant les CLIs existants, les dossiers déjà présents (`~/.claude`, `~/.codex`) ni le niveau d'isolation adapté.
3. **Protection pragmatique sur serveur tiers sans saturer la RAM** : les conversations Codex/Claude peuvent atteindre plusieurs gigaoctets (jusqu'à 6,9 Gio sur un seul fichier JSONL mesuré sur poste réel), tandis que les skills filtrés tiennent en quelques dizaines de mégaoctets. Mettre tout en RAM exposerait le serveur à une saturation mémoire.

L'objectif de la Spec 322 est de livrer le lot complet (daemon, CLI, coffre éphémère Linux + macOS, console web) en gardant `agents.json` 100 % compatible avec le rollback existant (`MachineProvision` inchangé).

## 2. Architecture retenue

### Lot A : Rechargement à chaud du registre (`bridget-core` + CLI)
- Nouvelle requête IPC authentifiée `WrapperToDaemon::RegistryReload` / réponse `DaemonToWrapper::RegistryReloadResult { result }`, signalée par la capacité `registry_hot_reload_v1` dans `DaemonIdentityReport`.
- Garde stricte : seul un client local portant le même UID effectif (`st.peer_uids`) peut demander un rechargement.
- Validation avant bascule : `AgentRegistry::load_from_path(st.registry.source())` est vérifié intégralement avant de remplacer `st.registry`. En cas d'erreur, l'ancien registre en mémoire reste intact.
- Commande CLI : `bridget registry reload [--json]`.
- Appel automatique (non bloquant en cas de daemon arrêté) après `bridget fleet add-machine --apply` et `bridget fleet remove-machine --apply`.

### Lot B : Coffre éphémère hybride serveur tiers (`ephemeral_vault`)
- **Séparation RAM / disque chiffré** :
  - **Skills filtrés** (hors `gstack`, `node_modules`, `.git`, `.venv`, `target`, fichiers > 5 Mio par défaut) synchronisés en un flux unique dans la **RAM** (`/dev/shm/bridget-<machine>/skills`, `0700` sur Linux ; sous-dossier `skills` du volume chiffré sur macOS) : `0 ms` de surcoût par requête LLM, effacement immédiat au verrouillage ou redémarrage.
  - **Conversations et profils isolés** (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `ANTHROPIC_CONFIG_DIR`, `BRIDGET_HOME`) stockés dans un **coffre chiffré sur disque côté espace utilisateur** (aucun `sudo`, empreinte RAM fixe ~15 Mio) :
    - **Linux** : `gocryptfs` (chiffrement matériel AES-NI < 0,5 ms, dossier chiffré `~/.cache/bridget-vault-<machine>.enc` en `0700`, montage `~/.cache/bridget-vault-<machine>.mnt` en `0700`, démontage `fusermount -u` / `umount`).
    - **macOS** : `hdiutil` natif (`sparsebundle` APFS chiffré AES-256 `~/.cache/bridget-vault-<machine>.sparsebundle`, montage `-stdinpass -nobrowse -mountpoint ...`, détachement `hdiutil detach`).
- **Clé conservée uniquement sur le maître** : générée en 32 octets aléatoires (hex), stockée dans `~/.cache/bridget-core/vault-keys/<machine>.key` (`0600`), jamais écrite sur le serveur tiers. Transmise uniquement via `stdin` SSH au moment du `unlock` (jamais dans les arguments de commande).
- **Métadonnées hors `agents.json`** : stockées dans `~/.cache/bridget-core/vaults/<machine>.json` (`0600`) pour préserver la compatibilité stricte de `MachineProvision` (`deny_unknown_fields`).
- **Commandes CLI** : `bridget vault status|unlock|lock|sync-skills --machine <id> [--host <ssh>] [--json]`.
- **Limite honnête affichée** : protège contre l'inspection passive, les sauvegardes disque, les autres comptes Unix et l'analyse après session ; un administrateur `root` actif observant la RAM pendant une session ouverte peut lire les données en clair en mémoire.

### Lot C : Enrôlement unifié (`bridget fleet preflight` + `bridget fleet add-machine`)
- **Pré-vol SSH** (`bridget fleet preflight --host <ssh> [--json]`) : détecte OS, architecture, `claude`/`codex`/`agy`/`agent`, profils existants (`~/.claude`, `~/.codex`, `~/.cache/bridget-core`), `sudo -n`, `gocryptfs`/`hdiutil`, espace `/dev/shm` libre et recommande le mode adapté.
- **3 modes d'enrôlement** :
  1. `dedicated` : machine personnelle dans `$HOME`.
  2. `shared_user` : serveur partagé avec compte Unix dédié (`0700`).
  3. `ephemeral_third_party` : serveur tiers avec coffre chiffré sur disque + skills filtrés en RAM, sans toucher au `~/.claude` ou `~/.codex` du propriétaire du serveur.
- **Mutation gardée du registre maître** : symétrique de `fleet_remove` (`--dry-run` aperçu + `--apply --expect-sha <sha>`, `flock`, sauvegarde `account-registry-backups/<sha>.json`, écriture `0600` + `rename` atomique, relecture validée par `AgentRegistry::from_json`, puis rechargement à chaud).

### Lot D : Interface Console Web (`Machines`)
- Endpoints backend :
  - `POST /api/machines/preflight`
  - `POST /api/machines/add/preview`
  - `POST /api/machines/add/apply`
  - `POST /api/machines/vault`
  - `POST /api/registry/reload`
- UI dans l'onglet `Machines` :
  - Assistant guidé « + Ajouter un serveur » (SSH -> pré-vol en direct -> choix parmi les 3 modes avec avertissement honnête -> aperçu SHA -> validation + enregistrement SSH + ajout registre + rechargement à chaud).
  - Bouton « Recharger registre » dans la barre `Machines`.
  - Badge de mode et actions coffre (`Déverrouiller`, `Sync skills`, `Verrouiller`) directement sur la carte des serveurs en mode `ephemeral_third_party`.
  - Persistance complète dans le navigateur (`localStorage`, clé `bridget_console_prefs_v1`) de la vue active, des filtres, des tris (`activitySort`, `usageFilter`, filtres Activité, zoom DAG, état du panneau latéral) et bouton `Réinitialiser` dans la barre supérieure pour tout remettre par défaut.

## 3. Critères d'acceptation

1. `bridget registry reload --json` recharge `agents.json` dans un daemon actif sans le redémarrer : une nouvelle machine est acceptée immédiatement en `WorkerHello`, et un `agents.json` invalide laisse l'ancien registre actif.
2. `bridget fleet add-machine` valide le plan en mode aperçu puis applique atomiquement sous verrou avec `--expect-sha`, sans casser les machines ou connexions existantes, et recharge le daemon à chaud.
3. `bridget vault` gère le cycle complet (`status`, `unlock`, `lock`, `sync-skills`) avec filtrage des skills lourds (`gstack`, `node_modules`, `.git`, > 5 Mio), clé uniquement côté maître (`0600`), et prise en charge Linux (`gocryptfs` + `/dev/shm`) et macOS (`hdiutil` APFS chiffré).
4. La Console Web expose l'assistant complet d'ajout de serveur, le rechargement à chaud du registre et le pilotage du coffre éphémère, avec vérification `node --check` et tests unitaires Rust verts.
5. Compilation double plateforme (macOS arm64 signé + Linux Debian 12 glibc 2.36), déploiement flotte 3/3 et vérification réelle en fonctionnement.
