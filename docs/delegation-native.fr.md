# Déléguer avec Bridget

[English](delegation-native.md) · [Français](delegation-native.fr.md)

## Retrouver la conversation d’une mission close

Vérifiez `features.resume_task_id` dans `bridget_capabilities`. Après confirmation de l’arrêt de l’enfant, donnez à `bridget_delegate` ou `bridget_auto_delegate` une nouvelle clé `request_id`, la nouvelle consigne et le `task_id` précédent dans `resume_task_id`. Reprenez le même `cwd` et la même stratégie, `shared` ou `worktree`. Pour une demande automatique, indiquez le HEAD courant du projet dans `expected_base_commit`. Si le dossier du worktree a été nettoyé, Bridget le recrée au même chemin sur sa branche conservée. Les commits de cette branche restent en place. La tâche close garde son résultat. La nouvelle commence à la ronde 1.

Seul le propriétaire peut reprendre la conversation. Le projet, la machine, la connexion, le moteur et le modèle restent fixes. Le rôle de conseiller suit l’agent dès l’admission, y compris lors d’un réveil par résumé. Une seule mission peut utiliser la conversation à la fois. Les lecteurs neutres et les vues de commit sont exclus. Les identifiants locaux sont conservés jusqu’à 90 jours, plus longtemps si une mission vivante les utilise. Le moteur peut perdre son historique plus tôt.

Au-delà de sept jours, la prolongation concerne jusqu’à 512 tâches avec une session attestée, descendants compris, sous réserve du plafond global. Pour un worktree restauré, consultez `workspace.salvage` dans le statut. Il indique la référence Git et si les modifications ont été réappliquées. Si la branche a avancé, comparez la sauvegarde avant de poursuivre.

Consultez `session_resumed` dans le reçu puis dans `bridget_task_status`. La valeur `null` signifie que la preuve manque encore, `true` confirme la reprise et `false` indique l’absence de reprise. Si le moteur ne peut reprendre la session, Bridget refuse ou échoue avant la consigne avec `resume_session_missing`. Pour autoriser une session neuve, fournissez dès la demande `resume_fallback_context` (65 536 octets UTF-8 au total avec `task`). Bridget le place avant la consigne uniquement dans ce cas. Le moteur reçoit alors ce texte. Évitez les secrets.

Claude peut confirmer l’identité de la conversation après la première consigne. Pendant cette attente, `session_resumed` reste à `null`. Un identifiant différent fait échouer la mission avec `resume_session_missing`. Si la consigne a déjà été envoyée, aucun repli automatique ne la répète. Voir la [décision 288](decisions/288-reprise-conversation.md).

En cas de refus, vérifiez la tâche et son propriétaire (`resume_task_unavailable`), la fin de la garde ou de l’autre mission (`resume_task_active`), la disponibilité du même compte et du modèle (`resume_route_unavailable`) ou la présence du dossier partagé ou de la branche du worktree (`resume_workspace_missing`). Si le chemin ou la branche ne correspond plus au worktree attendu (`workspace_path_unsafe`), vérifiez le registre Git avant de réessayer. Bridget ne remplace pas un dossier occupé. Pour retrouver un reçu après une coupure, rejouez les arguments à l’identique, contexte compris.

## Continuer le travail confié — version 0.8.8

Une nouvelle mission admise conserve son autorité après la fin du tour de
conversation. Sa reprise utilise la même tâche. Une annulation ou une révocation
native continue de s’appliquer. Une nouvelle mission et une nouvelle ronde
exigent les droits courants ; une ancienne tâche n’obtient pas ce contrat par
simple relecture.

Après une coupure, garder la clé et les arguments exacts. Une inscription
interrompue tôt peut être reprise dans le même délai. Après enregistrement,
consulter le reçu de la même demande. Une nouvelle clé peut dupliquer le travail.
L’état et l’annulation d’une tâche restent accessibles par sa clé, même avec un
historique volumineux.

Le placement vérifie les outils des commandes reconnues et le profil enfant.
Un terminal absent du profil n’est pas une panne du modèle. Une commande de
lecture peut fonctionner en lecture seule ; une compilation identifiée comme
écrivaine exige un profil qui permet cette écriture. Une contrainte humaine
reste appliquée. Bridget n’installe aucun outil pour la satisfaire.

Les dossiers locaux déjà autorisés ne demandent pas un second miroir. Un dossier
hors Git peut servir à une mission general/shared si l’autorité native couvre
ce chemin. À distance, une correspondance vérifiable reste nécessaire.

Les vues et worktrees ne sont plus refusés à cause des seuls seuils de 32 Gio ou
128 dossiers. L’espace disque et les limites de métadonnées restent réels. Un
contrôle d’espace ne réserve pas le disque contre les écritures concurrentes.



Dans bridget_capabilities, providers et leurs verdicts can_run décrivent seulement la machine d’origine nommée dans providers_scope. Un refus local ne prouve pas qu’un serveur manque du programme. Pour une auto-délégation distante, consulter fleet.options et reprendre exactement machine_id, engine et model. Ces options sont déclarées et activées ; eligibility=not_checked signifie que les droits, la préparation et l’accès restent à vérifier par l’admission. Une option absente ne peut pas être créée en inventant un alias de machine. Ne pas relancer une mission d’issue inconnue pour rafraîchir ce catalogue.

Bridget possède son moteur de délégation. La CLI et MCP utilisent le même contrat
natif pour créer, suivre et conserver les tâches.

Le parent consulte `bridget_capabilities`. Il choisit une entrée réellement
disponible. Le catalogue provient du registre natif Bridget. Les noms de modèle
et d'effort doivent correspondre exactement aux valeurs déclarées.

Un seul appel `bridget_delegate` crée l'enfant et remet sa mission. Exemple
de forme d'appel, à adapter au catalogue de la session :

```json
{
  "request_id": "revue-contrat-round1",
  "agent_type": "glm",
  "model": "glm-5.3",
  "task": "Lis le contrat indiqué et rends les défauts avec leur preuve.",
  "cwd": "/Users/moi/Nextcloud/10.Scripts/64.bridget"
}
```

`posture` est facultatif. Son absence demande l'héritage de la politique prouvée
du parent (voir plus bas).

`glm` est le nom du profil Bridget observé dans le registre de cette session.
Le nom d'instance l’adaptateur de bureau `claude_glm` n'est pas un type du registre Bridget.
Cet exemple ne prouve pas que ce profil existe dans tous les registres.
Un profil absent, un modèle différent ou un effort non déclaré produit un refus.
Sans fallback explicite, Bridget ne remplace pas la cible demandée.

[Détail du contrat de l’adaptateur](adapters/t3.md#note-40).

## Choisir le dossier source et le commit

`cwd` est le chemin absolu du dossier source sur la machine du parent appelant.
`machine_id` choisit la destination ; il ne change pas le sens de `cwd`.
Un parent sur Mac qui cible un worker Linux conserve donc son chemin source Mac.
Bridget traduit ce chemin vers le worker avec le mapping du projet.

`expected_base_commit` exige le SHA Git complet : exactement 40 caractères
hexadécimaux (SHA-1). Un SHA abrégé ou un nom de branche est refusé avant admission.
En Shared, résoudre HEAD dans le dossier source. En Worktree, résoudre
`workspace.base_ref` dans ce dossier (HEAD si absent). Conserver la demande et
son résultat avant de corriger un appel refusé ; ne pas modifier une enveloppe
déjà admise.

Pour un message direct, `project_unknown` dans `project_warnings` est un
avertissement, pas un refus. `in_flight` ne confirme pas que l'enfant a traité
le message. Après le résultat d'une tâche native, utiliser
`bridget_task_continue` pour une nouvelle ronde seulement si son statut est
continuable.

## Choisir une combinaison de flotte — routage 168

Cette interface exige un binaire chargé et une politique 168 active. La présence du texte ne
prouve aucune recette, installation ou activation. Bridget possède ses contrats et son moteur natif.

~~~sh
bridget delegate --catalogue
bridget delegate --catalogue --json
bridget delegate --catalogue --machine cartae --json
~~~

Le catalogue humain n’exige pas d’identité d’agent. Une mission exige toujours un parent
authentifié et ses droits. --machine filtre la lecture ; --machine-id impose la cible d’une mission.
Chaque option sépare machine_id, engine, connection_id, model, supported_efforts, default_effort,
provenance, observed_at et entitlement. entitlement=unknown ne certifie aucun accès fournisseur.
La lecture ne lance aucun modèle. Le plafond 128 compte les connexions×modèles déclarés,
y compris désactivés, avant filtres ; aucun catalogue silencieusement réduit à huit.

Une connexion désigne un environnement déjà authentifié sur une machine et un moteur,
pas un modèle. Un lanceur expose plusieurs modèles. Bridget ne lance aucun login et ne copie
aucun secret. Effort natif sans réglage : supported_efforts vide et default_effort null ;
ne pas inventer medium. Une contrainte incompatible refuse sans bascule cachée.

Exemple de forme à adapter au modèle exact et à la racine attestée du parent :

~~~sh
bridget delegate "Relis le contrat et rends les défauts prouvés." --request-id revue168-01 --cwd /home/moi/10.Scripts/64.bridget --model MODELE_DU_CATALOGUE --json
~~~

Les cinq contraintes sont indépendantes : --engine, --model, --machine-id, --connection-id,
--effort. Omettre un axe laisse agir la politique, y compris sa valeur fixe déclarée.
--workload general|compilation déclare le travail ; general est le défaut, sans mots-clés.
--project-id choisit un mapping distant autorisé. --workspace reçoit le JSON fermé existant,
par exemple {"strategy":"worktree","base_ref":"SHA_SOURCE_EXACT"} : remplacer ce marqueur par
le SHA complet réellement disponible sur les machines. Posture et permissions restent héritées.

La CLI delegate lit le HEAD source courant et fige expected_base_commit ; elle n’accepte pas
--expected-base-commit. Le MCP bridget_auto_delegate et la CLI technique auto-delegate acceptent
ce champ directement. En Shared Git, ce SHA désigne le HEAD du checkout source.
En Worktree, il désigne le commit de `workspace.base_ref` (HEAD si cette référence
est omise), même si le checkout source est sur une autre branche. Exemple : pour
tester `feature/x` depuis un parent resté sur `main`, fournir `base_ref:"feature/x"`
et son SHA exact, pas celui de `main`. Le worker reçoit ce SHA figé ; une branche
homonyme différente sur la cible ne peut pas le remplacer. Aucun HEAD distant implicite.
Shared hors Git sans SHA reste réservé au travail général.

Pour un worktree distant, les conditions de création Git sont vérifiées sur la cible,
pas sur le checkout de départ. Une source utilisant `extensions.worktreeConfig`
n'est donc pas refusée pour cette seule raison. Si le commit manque au checkout cible
mais existe dans son miroir local `origin` déjà configuré et attesté par le mapping,
Bridget importe ses objets après sélection, puis crée le worktree isolé. Le checkout
partagé, ses branches, sa configuration et son index restent intacts. Le contrôle
préalable des candidats reste en lecture seule. Un commit absent du miroir ou une
origine réseau nécessitant une synchronisation reste un prérequis manquant explicite.
Aucune connexion, installation ou copie des fichiers non commités n'est supposée.


Conserver request_id, l’enveloppe et task_id. Après un commit source, la même clé avec le nouveau
HEAD rend envelope_mismatch ; lire le résultat précédent avec bridget task status TASK_ID --json.
bridget task wait TASK_ID --timeout 120 --json attend ; bridget task cancel TASK_ID --json arrête.
Une attente expirée n’annule rien. Le rejeu exact ne relance aucun décideur.
Le choix durable reste fixe ; sa revalidation peut refuser le lancement pour droits/capacité/base,
sans choisir une autre machine. Lineage v4 expose les faits figés ; v3 garde decision:null pour168.

### Configuration privée et niveaux facultatifs

Le registre privé du namespace BRIDGET_HOME porte routing_policy version2, revision positive,
enabled, connections, model_catalog et machine_policies. Conserver profils et mappings existants.

| Clé dans la politique de chaque machine | Effet |
|---|---|
| enabled | Autoriser le routage sur cette machine. |
| automatic_axes / fixed_values | Cinq axes engine/model/machine/connection/effort ; axe OFF exige valeur fixe valide. |
| decision_service.enabled / accessible / service_id | Service joignable depuis cette coordinatrice, référencé dans decision_services avec endpoint et model. |
| lightweight_decision.enabled / accessible / engine / connection_id / model / effort | Petit Claude local déjà authentifié ; effort absent/null tant que l’effort de ce rôle n’est pas qualifié. |
| decision_timeout_ms / service_timeout_ms | Chaîne 1 à 30 s ; service 1 à 30 s, limité par le budget global ; défaut 2 s. |
| telemetry.enabled / max_age_secs / seuils / weights | Fraîcheur, saturation et sept poids bornés du coordinateur, uniformes pour les cibles. |
| compilation_capacity | Capacité déclarée 0..10 ou null ; aucun benchmark automatique. |

La chaîne est : admissibilité/score → service configuré, Laya ou API compatible
→ petit décideur autorisé → score déterministe figé. Une seule option ou tous les axes fixés
évitent les consultations. OFF ou inaccessible signifie aucun essai. Couper le service garde
le secours ; couper les deux garde le score. Sans politique168 active, une demande V2 refuse,
sans transformation silencieuse en163. bridget_delegate explicite et les anciennes enveloppes V1 restent servis.

Les décideurs reçoivent l’ensemble et les faits utiles. Si Laya ne peut représenter cet ensemble
dans ses limites (8 options, état1536octets), le niveau devient indisponible ; aucune coupe à huit.
Le petit modèle choisit uniquement un ID et un effort compatibles. Son seul formateur
StructuredOutput n’accorde aucun outil métier/système/réseau/MCP. Aucun secret de configuration
n’est injecté. Le budget absolu inclut attente, préparation et scheduling, sans renouvellement au spawn.

Les mesures périmées restent inconnues. Une saturation fraîche exclut une cible si l’alternative
admissible est prouvée disponible ; machine imposée saturée = refus. Les crédits attestés restent
liés à leur connexion : quota inclus100% et crédits utilisables/contrôle dépenses ouvert permettent
de poursuivre. Aucun solde opaque ni crédit voisin emprunté. Les faits Git seuls sont partagés
par tuple dans un lot ; droits et connexion restent individuels, Prepare/Start revalident fraîchement.
Le daemon ne fait aucun push ni fusion de livraison. Il peut importer un commit depuis le miroir local configuré et avancer un checkout partagé propre en fast-forward avant lancement ; voir la procédure Git ci-dessous.

### Catalogue, quotas et remplacement explicite (157)

Vérifier le catalogue effectivement chargé. Cette documentation ne prouve pas
l’activation du binaire ni une disponibilité d’authentification chez le fournisseur.

| Champ | Lecture |
|---|---|
| `can_run` | Au moins une posture passe le verdict pour ce parent. |
| `constraints` | Codes et messages français ; vide si can_run, sauf l’information non bloquante provider_limit_reached_window_unknown. |
| `quota` | Fenêtres observées, ou null si rien n’est connu. |
| `checks` | binary:true, quota:"observed", auth:false. |
| `verdict_context` | cwd égal à la racine attestée, ou null, et fact_scope:"session". |
| `features` | fallback:true et fallback_max:3. |

discovery/inherit/development proviennent du même verdict que l’admission.
La garantie porte sur la famille fermée de refus du contrat, avec le même parent,
la même posture, un fait de session non limité à une demande, le même dossier
et un état inchangé. Un autre cwd, un fait scoped à request_id, un binaire
retiré ou un quota changé sortent de cette garantie. L’admission reste l’autorité.
Pour un parent SameProject sans racine, cwd:null et les booléens du catalogue
restent faux ; cela ne retire pas une admission que ses gardes autorisent dans
un projet concret. Aucune racine ni aucun droit n’est inventé. Le catalogue
reste une lecture disponible pendant la pause ; il n’appelle aucun fournisseur.
Au bord exact d'une échéance de quota, le verdict et sa projection peuvent
lire deux instants distincts. L'admission recontrôle le quota.

Quota rend windows[{window,used_percent,resets_at,exhausted}], exhausted,
limit_reached, resets_at et observed_at. Les pourcentages/heures inconnus sont
null. Une fenêtre n’est épuisée qu’avec retour futur et preuve propre : rejected
Claude stream-json, ou au moins 100 % utilisé, toute source. Un statut Codex
global atteint ne désigne aucune fenêtre : limit_reached peut être vrai sans
exhausted. Le retour global est le plus tardif des fenêtres réellement épuisées.
Les faits passés sont ignorés ; la mémoire garde huit fenêtres par agent_type,
survit à la disparition de sa présence, mais pas au redémarrage du daemon.
Des fournisseurs du même compte n’ont pas de quota partagé dans cette projection.

Pour Codex, `exhausted` décrit le quota inclus ; `launch_blocked` décrit le blocage
réel. `credits` expose les indicateurs attestés, sans interpréter un solde.
À 100 %, des crédits disponibles ou illimités permettent de poursuivre si le
contrôle de dépenses est explicitement ouvert. Une donnée absente ou invalide
n'autorise aucun crédit. Un contrôle de dépenses atteint bloque même sans fenêtre.
Les réponses initiales et `account/rateLimits/updated` conservent l'ordre source ;
une mise à jour partielle peut retirer immédiatement une ancienne autorisation.

Ces faits de compte sont liés au profil et à l'instance du wrapper. Un autre
compte ou une autre machine ne transmet aucun droit de consommer ses crédits.
Avant création distante, ce compte reste inconnu : le wrapper peut être admis,
puis la remise de mission vérifie son propre budget. Les refus d'authentification
et les autres gardes restent applicables. Le catalogue local utilise le fait
scoped du même profil/instance ; sans ce fait, le contrôle historique du profil
reste conservateur. Cette admission locale suppose le même environnement de
lancement déclaré dans le registre ; elle ne constitue pas une attestation d'un
nouveau compte. La mémoire scoped conserve au plus 4096 instances et huit fenêtres
par instance ; elle disparaît au redémarrage. Le hold160 utilise le compte enfant,
et ne qualifie pas une fenêtre épuisée lorsque ses crédits restent utilisables.

Fallback est facultatif : 1 à 3 objets fermés {agent_type,model,effort?}, ordonnés,
sans entrée vide, doublon ou cible identique à la demande. Le parent choisit
les alternatives ; Bridget ne crée ni droit ni accord humain supplémentaire.
Pour chaque cible : type/modèle/effort, préflight, politique héritée, gardes
workspace154/child_requests155, puis quota. Modèle/effort invalides ne sont jamais
masqués par un motif remplaçable de la cible demandée. Les droits du parent,
reviewer155, pause, dossier et rétention gardent leurs règles existantes.

Le remplacement commence seulement sur les neuf motifs FR013 : command_missing,
billing_guard, env_unfit, unsupported_capability, negotiation_failed,
permission_source_unavailable, permission_mapping_unavailable,
provider_confinement_unavailable, provider_quota_exhausted. settings_revision_changed,
refus de droits, workspace incompatible et child_requests incompatible de la
cible demandée ne déclenchent pas de remplacement. Pour un candidat listé,
un refus est conservé dans tried et l’admission passe au suivant.

La réponse et bridget_task_status rendent toujours la clé substitution :
{requested,selected,reason,tried}, ou null sans remplacement. Cet ajout concerne
la réponse ; les octets canoniques d'une demande sans fallback restent inchangés.
La tâche porte la cible effective ; son canonical garde
la demande originale et sa liste. Rejouer garde exactement cette substitution,
sans recalculer un quota ni sélectionner à nouveau. En worktree, Probe choisit
une seule cible/définition épinglée ; Reserve et Commit la consomment. Commit
revalide cette cible dans le dossier enfant réel et refuse sans resélection.
Les diagnostics154 et options immuables restent conservés.

Préflight refuse plus tôt command_missing/billing_guard/env_unfit/
unsupported_capability, avant création de tâche. Provider_quota_exhausted rend
detail.resets_at ; fallback_exhausted rend detail.tried si toutes les cibles
échouent. Aucune tâche ni consommation de clé pour ces deux refus. Le MCP rend
code suivi du JSON de detail. Sans fallback, les codes restent ceux du contrat,
avec les refus précoces annoncés. Aucun remplacement après admission ni reprise
sur quota dans le seul contrat157. L’opt-in160 est décrit ci-dessous.
checks.auth:false reste explicite.
Le préflight partagé passe avant le contrôle du cwd des lancements existants.
Si le cwd et l'environnement sont invalides ensemble, env_unfit peut donc
précéder cwd_gone.



Le reçu conserve `task_id`, les références de l'enfant et de la mission.
Si la réponse se perd, reprendre les mêmes arguments avec le même `request_id`.
Le rejeu retrouve la tâche existante. Modifier son enveloppe produit
`envelope_mismatch`, sans nouvelle mission. Une clé neuve crée une nouvelle mission.
Ne pas changer de clé après une issue inconnue.

`guichet_request_status` ne consulte pas les admissions natives. Une clé absente
ou expirée dans ce guichet ne prouve ni l’absence de tâche ni sa non-exécution.
Sans résultat métier durable, `applied` vaut `null` et `scope` vaut
`guichet_request`. Le champ `terminal` ne concerne que ce guichet.

Le rejeu strict de `bridget_auto_delegate`, par le même propriétaire et avec
l’enveloppe complète, retrouve la tâche déjà admise. Si l’appel initial n’avait
jamais été reçu, il peut aussi admettre la mission. Ce parcours exige donc un
mandat et un brief encore valides. Pour une recherche sans effet, lorsque seul
request_id est connu ou que le brief est périmé, faire identifier le reçu natif
par le responsable autorisé ; ne pas créer une clé neuve pour sonder son sort.


Le parent reçoit automatiquement un résultat corrélé à la mission.
`bridget_task_status` permet aussi de lire l'état durable avec `task_id`.
Un enfant actif retarde la publication du résultat de son parent.
Le résultat publié d'une ronde ne change plus. Une fin de tour ne suffit pas à le publier.
`bridget_task_cancel` annule sa tâche et ses descendants actifs.
Le catalogue annonce `mission_reply_limit_secs` (3600 secondes, le défaut),
`mission_reply_min_secs` (60) et `mission_reply_max_secs` (86 400).
`reply_timeout` est facultatif : il fixe le délai de réponse de cette mission,
en secondes entières. Sans lui, le délai reste 3600 secondes.
Le reçu donne `mission_deadline_at` après admission de la remise. Cette date brute
reste identique après rejeu ou reprise. Le temps de pause est exclu du délai métier.
L'expiration de ce délai produit `mission_reply_timeout`, puis le nettoyage.
Le transport reçoit l’échéance de la mission native, même quand elle dépasse
le délai de tour par défaut du fournisseur. Une relecture de remise ne donne
pas un nouveau budget. Les messages ordinaires gardent leur délai fournisseur.

Après un échec de délai, le statut expose `error_message` et `error_recovery`.
Une tâche `failed` ne reprend pas avec `bridget_task_continue`, même avec
keep-alive. Le rejeu de sa clé lit la tâche terminée, sans la relancer.
Attendez la confirmation d’arrêt et le rapport du dossier. Conservez les commits
et les sorties partielles, et vérifiez les calculs métier détachés. Une mission
de reprise autorisée séparément utilise une nouvelle `request_id` et un brief
qui réutilise ces sorties pour terminer seulement le travail restant.
Bridget n’annule pas les effets déjà produits et ne relance rien automatiquement.

Un délai de transport ou une attente du parent n'annule rien.

Après une panne du daemon, Bridget peut reprendre une mission `starting`,
`mission_pending` ou `working`. Il vérifie l'identité de flotte, les droits encore
valables et le temps restant. La tâche et la mission gardent leurs identifiants.
Deux reprises après redémarrage sont possibles ; la troisième échoue avec
`native_resume_exhausted`. Un résultat déjà capturé reste durable et attend la fin
des descendants avant sa remise. Rejouer la demande retrouve la même tâche.

La vue courante donne `resume_attempts`, le nombre de décisions de reprise après panne.
Ce compteur est sauvegardé avant la reprise. Un crash peut donc consommer une
tentative avant son effet ; il ne permet jamais de dépasser la borne.

## Reprise sur limite d’usage (160)

Vérifier les capacités du binaire chargé avant d’utiliser ce contrat.
Cette documentation ne prouve pas l’installation ni l’activation de 160.
La lecture T002 n’a observé aucun quota réel. Elle ne prouve ni la raison du
refus fournisseur ni l’ordre réel entre son fait de quota et son échec.

`bridget_delegate` accepte le booléen facultatif `resume_on_limit`. Au MCP,
`null`, chaîne, nombre et objet sont refusés en `InvalidParams`.
Seul `true` active la reprise. Absent et `false` la désactivent, mais forment
deux enveloppes différentes : les intervertir avec la même clé produit
`envelope_mismatch`. Sans ce champ, le contrat conserve les octets et le
comportement précédents. Le catalogue annonce `features.resume_on_limit:true`,
`resume_max_wait_secs:21600` et `resume_max_rounds:2` ; ce sont des capacités,
pas une activation automatique pour chaque mission.

Une tâche opt-in `working` peut attendre une fenêtre épuisée attestée par 157.
Le fait doit être récent pour la mission ou sa dernière attente. Le retour doit
être futur et au plus à 6 heures ; deux rondes au maximum sont conservées
même après leur solde ou un redémarrage. Le statut Codex global seul ne suffit
pas. Après un échec sans fait connu, seules les observations faites au plus
5 secondes après le début du hold sont admissibles. La résolution au tick
peut arriver plus tard ; elle utilise l’heure réelle de décision. Un fait
observé après cette borne ne qualifie pas l’échec et ne rouvre pas une tâche
échouée. Cette règle ne garantit pas l’arrivée d’un fait fournisseur à temps.
La pause 152 garde sa priorité.

Le statut ajoute `quota_wait:null` ou `{round,phase,resumes_at}`.
La tâche reste `working` ; `waiting` attend le retour plus 30 secondes et
`relaunching` attend le solde de la remise. Aucun avis d’échec pendant la
décision et l’attente ; la demande suivie reste conservée. Les rappels sont
suspendus pendant le hold et la part gelée de l’attente, jusqu’au retour + 30 s.
Un échec final opt-in utilise le seul avis durable existant. Il n’envoie pas
en plus le message direct d’échec de livraison.

La relance garde tâche, mission, fournisseur, modèle, effort, permissions
héritées et définition épinglée. Elle ne crée aucun droit supplémentaire. Elle ne réévalue pas le fallback 157. Son identité est
`limit-resume:<task_id>:<ronde>:<retour>`. La pause diffère le départ ; l’enfant
doit être connecté et libre. Seul l’ACK solde l’attente : réserver, graver ou
écrire la remise ne suffit pas. Une remise en vol reste `relaunching`.
L’ACK ne prouve pas le résultat métier ni la mémoire d’un modèle réel.

Le gel ne concerne que le délai de l’enfant. Il utilise l’union des intervalles
de pause et de quota, sans compter deux fois leur chevauchement. Le gel quota
s’arrête au retour plus 30 secondes, même si l’enfant reste absent ; son délai
peut ensuite expirer avec `mission_reply_timeout`. Le délai du parent n’est
pas prolongé. Les faits de quota 157 restent volatils au redémarrage ; les
attentes qualifiées et leurs rondes sont durables. Un hold encore ouvert
au redémarrage échoue avec son erreur d’origine et l’avis durable.

| Erreur finale | Lecture |
|---|---|
| `usage_limit` | Retour passé, à plus de 6 heures, ou deux rondes faites ; `detail.limit_reset_at` donne le retour dans la vue de statut détaillée. |
| `native_relaunch_failed` | Remise incertaine, orpheline ou non reprenable ; aucune réussite supposée. |
| `native_refusal_uncorrelated` | Après une relance, le refus ne peut pas être rattaché à l’exécution courante. |

Ces rondes quota ne consomment pas les deux reprises après panne de 152.
La reconstruction quota qualifiée reste distincte de sa reprise ordinaire.
L’annulation interdit toute relance ; une réconciliation non vérifiable garde
`cancelling`, avec `native_cancel_unverifiable:quota_relaunch`.
La corrélation temporelle ne prouve pas que le quota a causé cet échec.
Un fait admissible antérieur peut qualifier une panne sans rapport. Reprendre
la mission peut donc répéter ses effets externes. L’identité de relance, ses
bornes et l’ACK ne garantissent pas l’unicité des effets métier.
Décision et ordre durable :
/Users/moi/Nextcloud/10.Scripts/64.bridget/docs/decisions/160-reprise-sur-limite-d-usage.md.

## Contrôle humain global et plafond MCP — 158A

Ce contrat158A s’applique au binaire et au catalogue effectivement chargés.
Ce texte ne prouve pas leur activation. 158B reste spécifiée seulement :
réveils, déclencheur local, faits manqués et secrets ne sont pas livrés ici.

### Voir et arrêter les délégations

```sh
bridget control delegations
bridget control delegations --state all --limit 100 --json
bridget control delegations cancel <task_id>
bridget control halt-delegations --reason "Revue humaine"
bridget control halt-delegations --reason "Arrêt explicite" --cancel-active
bridget control resume-delegations
bridget control status
```

[Détail du contrat de l’adaptateur](adapters/t3.md#note-41).

ControlStateV1 et un acteur humain attesté sont requis. La capacité seule
n’accorde pas cette autorité ; un client agent négocié reste refusé. À requête
correctement formée, l’ordre est negotiation_required, capability_not_negotiated,
puis human_actor_required. Un alias from=humain ne suffit pas. Les mutations
halt, resume et cancel exigent un terminal interactif. Codes CLI : 0 succès,
1 refus/erreur daemon, 2 usage. Cette garde conserve la borne ADR011 : elle contrôle
les outils déclarés, pas un processus hostile du même compte.

L’arrêt est persistant et indépendant de la pause. Il refuse une nouvelle clé
bridget_delegate par delegations_halted, sans tâche ni clé consommée ; un rejeu
admis rend sa tâche existante. Le catalogue indique delegations_halted.
Status, catalogue et annulations restent disponibles. Arrêt et pause se
composent : l’arrêt est prioritaire si les deux sont posés. Resume-delegations
ne lève pas la pause ;lever la pause ne lève pas l’arrêt. Sans --cancel-active,
les tâches existantes restent intactes.

Avec --cancel-active, la première application vise les arbres actifs retenus
à cet instant. Le champ cancelled compte ces arbres ciblés AVANT le commit
du reçu ; il ne confirme pas l’arrêt de leurs processus. État et réponse sont
committés ensemble, puis l’annulation utilise human_cancel au plus une fois.
Un command_id connu rend sa réponse historique, replayed:true, sans réécrire
l’état courant ni annuler de nouveau. A arrêt/annulation, B reprise, C nouvelle
tâche, rejeu A : C reste intacte. Un crash après le commit peut laisser une
annulation inachevée ; l’humain utilise delegations cancel, sans promettre une
reprise automatique. Les 256 reçus les plus récents survivent au redémarrage.
Un identifiant plus ancien, purgé, peut être appliqué de nouveau ; la CLI crée
un identifiant neuf par geste. Ces reçus ne sont pas un historique d’audit.

### Portées des outils et enfant discovery

La table classe chaque outil par base et, au besoin, par action ou cible :
reads, writes_own_state, sends, writes_threads, delegates, publishes. Le test
exhaustif de CI vérifie outils→table, table→outils et readOnlyHint ; ce n’est
pas une obligation imposée par le compilateur. readOnlyHint est vrai seulement
pour une BASE reads. Journal a pour base sends, indice faux, même si un appel
sans to est abaissé à reads. Aucun outil MCP ne porte un contrôle humain.

Un enfant discovery peut appeler seulement reads et writes_own_state. Sa posture
effective prime sur la posture omise. Le plafond dure jusqu’à cleanup_done,
même si la tâche est terminale ou si l’enfant attend entre deux rondes. Un
appelant sans cette tâche discovery conserve sa surface d’outils existante ;
les autres droits de projet, d’identité et de portée continuent de s’appliquer.

Permis : lecture d’artefact ; thread list/show/history et read puis ack avant
la page suivante ; events types/list/sub/unsub ; handoff preview ; journal sans
to. La réponse finale automatique au parent reste permise par le wrapper.
Ruptures voulues :thread post/create/add_members/close, journal avec to,
publish_artifact, send, cancel, handoff en envoi et toute délégation sont refusés
par capability_denied, sans effet. Ne pas contourner ce plafond par la CLI ou
une autre identité. Un besoin de publication depuis discovery demande une
nouvelle spec ; le plafond n’est pas élargi pendant cette implémentation.

158A ne borne ni tokens ni tours. Reply_timeout reste la borne de temps150.
Les conditions de reprise d’un budget de tours sont dans l’ADR158 ; la mention
« budgets de tokens ou de coût (session158) » de150 est levée par cette décision.

## Réveils et faits manqués — contrat 158B prévu

Cette section décrit US5–US7. Elle ne prouve pas une livraison 158B, un test vert
ou une fonction chargée. Le reçu 158A reste distinct. Vérifier la version du
binaire et le catalogue MCP chargés avant d’utiliser ces nouvelles surfaces.
US8, secrets et HTTP restent hors implémentation.

### Programmer ou déclencher

L’outil `bridget_wake` a trois actions : `schedule`, `list`, `cancel`.
Une programmation prend `target`, `cadence` et un `label` facultatif de 2048 octets
UTF-8 au plus, sans troncature. Cible fermée : `{"kind":"self"}`,
`{"kind":"agent","id":"UUID"}` ou `{"kind":"thread","id":"UUID"}`.
Cadence : `{"kind":"interval","seconds":60}` au minimum, ou
`{"kind":"at","time":"09:00","weekdays":[1,2,3,4,5]}`. Les jours vont de 1 à 7,
sans doublon ; l’heure suit le fuseau du daemon. `list` et `cancel` portent
seulement sur les programmations de l’appelant ; cancel prend `schedule_id`.
Aucun owner, from, scope ou horodatage libre. Champs inconnus et null explicite
à la place d’une valeur facultative sont refusés.

Avec `schedule`, la sonde facultative `probe` s’exécute sur la machine du service
central Bridget (le maître). Le maître lance `argv` sans shell. Le programme et
les fichiers que la commande ouvre localement doivent être accessibles depuis
le maître. `probe.cwd` est un dossier absolu visible depuis ce même hôte. Si on
l’omet, la sonde hérite du dossier courant du démon. `target` indique qui reçoit
le réveil. Pour surveiller un dossier accessible uniquement sur un worker,
utiliser un contrôle de lecture distant déjà autorisé depuis le maître.

Chaque élément de `probe.argv` est limité à 1024 octets UTF-8. Bridget refuse
les caractères de contrôle et de formatage invisibles, dont les sauts de ligne
et les tabulations. Pour un script sur plusieurs lignes, passez à l’interpréteur
le chemin absolu du fichier sur le maître, par exemple
`["/usr/bin/python3", "/chemin/absolu/controle.py"]`.

Base de l’outil : `sends`, `readOnlyHint:false`. `schedule self` et la gestion
propre sont `writes_own_state`. Programmer vers agent ou fil reste `sends`,
même si son UUID est celui de l’appelant. Un enfant discovery peut utiliser
self et sa gestion propre, avec son origine native gelée à l’admission.
La tâche, l’instance, les ancêtres, la mission et l’exécution sont revérifiés
au gel et au départ. Sa fin de vie connue annule les futures occurrences et
solde les préparées non parties `owner_unavailable`. Une preuve disparue ou
une erreur de magasin ferme le départ ; aucun repli ordinaire, processus ou
nouvelle ronde native n’est créé.

Une création schedule n’est pas idempotente : chaque admission crée un UUID
neuf. Si la réponse est perdue, relire list avant de recommencer. Les bornes
physiques sont 16 programmations par propriétaire et 128 au total, annulées
comprises. Seules les anciennes annulées sans occurrence en attente/en vol
peuvent être retirées pour admettre une nouvelle ligne. Sinon schedule_limit.
Cancel d’une ligne connue déjà annulée rend already_cancelled. Après retrait,
son UUID refuse target_unknown ; cela ne prouve pas l’échec de son annulation.

```sh
bridget wake AGENT_CONNU --label 'Point de reprise' --id rappel-1
bridget wake UUID_DU_FIL --label 'Point de reprise' --id rappel-fil-1
bridget wake list --all
bridget wake cancel UUID_PROGRAMMATION
```

Le déclencheur CLI est unitaire, utilisable depuis un script sans terminal
interactif. La cible doit être connue ; une ambiguïté refuse. Réutiliser le
même `--id` et le même contenu au retry. ID omis : une clé neuve. Le reçu099
conserve le canon et issued_at initial pendant 7 jours, sans renouvellement.
Rejeu/collision passent avant le quota global de 60 nouveaux IDs CLI par minute
glissante ; COUNT et réservation sont transactionnels. Programmations et
appels MCP n’utilisent pas ce quota. Un reçu expiré refuse le rejeu.

Vers un fil, le script hérite le contexte réel `BRIDGET_AGENT_ID_FILE` et
`BRIDGET_AGENT_INSTANCE_ID`, avec credential, membre et projet attestés.
Sans ce contexte, refus avant réservation ; jamais de `--from` ou faux auteur.
La vue CLI globale `list --all` et l’annulation administrative utilisent
ControlStateV1 et l’acteur humain ; la mutation exige un terminal interactif.
Aucun flag administratif n’est exposé par MCP. `list` sans `--all` utilise
l’identité authentifiée et reste limité aux programmations propres.

### Temps, remise et incertitude

Pendant la pause, aucune nouvelle occurrence programmée n’est gelée. À sa
levée, un intervalle rattrape seulement sa dernière échéance due ; la prochaine
est strictement future. Une heure fixe retardée de plus de 600 s est sautée.
Une occurrence déjà préparée conserve sa grâce initiale 600 s, sans prolongation.
Une CLI unitaire expirée ne crée aucun rattrapage. Halt-delegations, même avec
cancel-active, vise les délégations et n’annule pas les programmations.

Le fuseau du daemon est annoncé par list. Heure inexistante : sautée ; heure
double, DST ou autre changement d’offset : premier instant UTC correspondant,
une seule occurrence par date civile. Domaine supporté : offsets en minutes
entières entre −24h et +24h ; sinon calendar_unavailable, aucune approximation.
Un changement de fuseau observé recalcule les échéances futures non gelées,
sans modifier les occurrences/canons préparés ou effacer leur date précédente.

Agent : aucun modèle hors ligne n’est lancé. Route, DND, capacité, pause et
circuit-breaker existant sont revérifiés au départ ; le propriétaire est son
expéditeur logique (défaut 8 échanges/180s par couple, sans quota B supplémentaire).
La notificationSystem attribue « Réveil programmé par <propriétaire attesté> »
puis le label entier. Le label est une donnée d’agent, jamais une autorité.
Prepared/deferred ne prouve pas une réception. Après départ099, ACK corrélé ou
outcome_unknown ; unknown est terminal pour cette occurrence, sans renvoi.

Fil : contribution attribuée au membre propriétaire, avec label entier et
préfixe court. Son UUID102 est gelé avant réservation099 éventuelle. Le commit
de la contribution et des intentions102 prouve la remise au fil, pas sa lecture.
Ses alertes partagées conservent les règles102 ; elles n’expirent pas à 600s.
Le reçu099 de commande CLI-fil n’est pas une remise socket vers un agent.

### Relire les faits manqués

`bridget_events` avec `action:"missed"` est Reads. Paramètres facultatifs :
`limit` et `after_seq` (séquence de fait, pas UUID ou horodatage). Owner implicite
issu de l’identité ; aucun owner libre. Pagination bornée, null explicite
refusé. Lire n’efface aucun fait et n’avance pas le seuil d’accusé de réception.

Conservation :8192 faits globaux, pending compris,64 par abonnement,7 jours.
Chaque fait structuré et chaque résumé font 16384 octets au plus. Un fait trop
gros devient une lacune datée et un compteur, sans corps ni troncature. La
provenance survit à once ; sa consommation et la sauvegarde du fait/gap sont
transactionnelles. Le worker existant garde son budget 1s et une deadline
durable observed_at+5s non renouvelée. Écriture incertaine reste write_unknown,
jamais une preuve que rien n’a été écrit. Journal_only et throttle volontaires
ne sont pas des pertes.

Les métadonnées sont bornées à 8192 propriétaires et une ligne globale fixe.
Les propriétaires avec faits ou résumé non terminal restent protégés. Si tous
sont protégés, une nouvelle attribution crée une lacune globale datée, aucune
8193e ligne. La lacune globale ne contient aucun UUID ni corps d’un autre
propriétaire. TTL/évictions ne reconstituent pas une histoire perdue.

Register confirmé et DNDlevé du même retour font un épisode, pas deux résumés.
Le gel attend tous les pending_write du propriétaire soldés à leur deadline 5s.
Puis il fige génération, canon, UUID, issued_at et cutoff. Le résumé est un
agrégat de compteurs/types/périodes/lacunes, jamais la concaténation8192 faits.
Seul ACK099 validé et corrélé avance les seuils gelés ; ni missed en lecture,
ni unknown. Un résumé préparé expire après 600s depuis son gel. Unknown terminal
n’est pas renvoyé ; une nouvelle génération attend un nouveau retour réel,
avec l’incertitude précédente annoncée. Un ACK ancien ne touche pas une
identité recréée. Un fait que le daemon n’a jamais observé n’est pas inventé.

## Espace de travail — contrat 154

Ce contrat exige un catalogue et des processus chargés qui annoncent
`workspace_strategies`. Les sources et cette documentation ne prouvent pas
l’activation de la session 154. Consulter `bridget_capabilities` avant de choisir.

Sans `workspace`, l’enfant garde le dossier partagé. Le comportement de la session 153 reste
le défaut. `{"strategy":"shared"}` demande ce partage explicitement. Ajouter
`{"strategy":"worktree","base_ref":"main"}` à `bridget_delegate` pour demander
un dossier Git distinct, si la paire de fournisseurs le permet. La posture
effective doit être `development`. Les droits hérités ne sont pas élargis.

`base_ref` est facultatif : son défaut est HEAD. Bridget résout la base en un
commit et la fige. `branch` est facultatif : son défaut est
`bridget/<8 premiers caractères du task_id>`. Une branche demandée doit être
nouvelle. Le reçu conserve `task_id`, `cwd` et `workspace` avec état, chemin,
branche et base. Garder les mêmes arguments et la même request_id sur rejeu.
Absence de workspace et shared explicite sont des enveloppes différentes.

Le dossier créé se trouve sous le dossier du parent dans `.worktrees/<task8>`.
Le dossier enfant est ce worktree, avec le décalage conservé si le parent
travaille dans un sous-dossier du dépôt. Le HEAD, l’index et les fichiers du
parent restent dans son checkout. Les modifications non commitées du parent,
les fichiers ignorés et les sous-modules non initialisés ne sont pas copiés.

Git 2.44 ou plus est requis. `.worktrees/` doit déjà être ignoré par le dépôt
(.gitignore ou info/exclude). Une règle globale ne suffit pas. Bridget ne
modifie aucun fichier de configuration. Git LFS, filtres exécutables, inclusions
de configuration, clones partiels et worktreeConfig sont refusés. Un lien
symbolique à la place de `.worktrees` est refusé. Le plafond est de 32 chemins
worktree distincts, réservations en cours comprises.

| Refus | Suite utile |
|---|---|
| workspace_requires_development | Choisir une posture de développement déjà autorisée. |
| workspace_inheritance_unavailable | Cette paire ne prouve pas les droits dans un dossier différent ; garder shared. |
| workspace_git_unsupported | Installer une version Git compatible par la voie habituelle. |
| workspace_not_git | Choisir un dossier autorisé dans un dépôt Git non nu. |
| workspace_repo_unsupported | Garder shared pour ce dépôt à configuration non prise en charge. |
| workspace_base_unavailable | Donner une référence locale qui résout un commit. |
| workspace_branch_invalid | Donner un nom de branche Git valide. |
| workspace_branch_exists | Donner une branche nouvelle, sans réécrire l’existante. |
| workspace_dir_not_ignored | Faire ignorer `.worktrees/` par le dépôt. |
| workspace_limit | Examiner et nettoyer les worktrees conservés avant une nouvelle demande. |
| workspace_creation_in_progress | Attendre puis rejouer les mêmes arguments avec la même clé. |
| workspace_path_unsafe | Examiner le chemin ; les restes éventuels sont nommés dans le refus. |
| workspace_create_failed | Examiner le refus ; les restes éventuels sont nommés et conservés. |

Les limites 149 restent applicables. Claude/GLM vers Claude/GLM avec worktree est
refusé quand l’héritage exige le même dossier. Codex vers Claude en développement
exige accès complet et approbation never selon la règle existante. Un enfant
Codex workspaceWrite ne reçoit pas de droit sur le dossier Git commun. Il peut
conserver ses modifications dans le worktree sans pouvoir les commiter.

À chaque ronde, Bridget lit les faits Git avant de publier le résultat : base,
tête, branche, nombre de commits, les 50 derniers, modifications non commitées et
tête sur la branche attendue. `bridget_task_status.workspace` porte ces faits.
Une tête détachée ou une autre branche donne head_on_branch égal à false. Les sujets
restent du texte enfant. Une imitation du préfixe d’autorité dans ce texte est
neutralisée ; Bridget ajoute son unique ligne de fin. Les faits structurés
font foi. Si la lecture Git échoue, la ligne indique « nombre de commits
indisponible » et les indicateurs concernés valent « indisponible ». Les faits
restent inconnus. La tâche ne reste pas bloquée sur cette lecture.

L’état kept signifie dossier et branche conservés. Il permet les écritures
et les rondes suivantes selon les droits hérités. Une nouvelle ronde vide les
faits courants puis les recalcule ; les résultats déjà publiés restent stables.
Un résultat avec garde 153 ne force pas l’arrêt de l’enfant. Échec et annulation
attendent l’arrêt confirmé pour rapporter tout l’arbre. Le nettoyage logique
et la purge attendent les conditions 150/153 ; aucun fichier Git n’est supprimé.

En mode shared en développement, shared_writers apparaît dans le reçu si un
autre enfant actif écrit dans le même dossier. Cet avertissement ne bloque
rien. La détection file_collision garde son comportement.

Le daemon Bridget prépare le worktree et lit son état Git. Il importe au besoin le commit exact depuis le miroir local configuré. En shared, il avance le checkout propre en fast-forward si aucune mission ne l’utilise. Il ne fait ni commit, fusion de branches divergentes, rebase, push, pull request, suppression de branche ou de worktree.
Le nettoyage appartient à l’humain ou à son agent explicitement autorisé.
Exemple pour un dépôt et un chemin issus du reçu, à adapter après examen du travail :

```sh
git -C /Users/moi/Nextcloud/10.Scripts/64.bridget worktree list
git -C /Users/moi/Nextcloud/10.Scripts/64.bridget branch --list 'bridget/*'
# Choisir le chemin exact du reçu après avoir conservé/intégré le travail.
git -C /Users/moi/Nextcloud/10.Scripts/64.bridget worktree remove /Users/moi/Nextcloud/10.Scripts/64.bridget/.worktrees/1a2b3c4d
git -C /Users/moi/Nextcloud/10.Scripts/64.bridget branch -d bridget/1a2b3c4d
```

Ces commandes humaines refusent le retrait sale ou une branche non intégrée.
Ne pas ajouter force pour contourner ce refus.

## Livraison Git entre machines

Cette procédure appartient au coordinateur et aux agents autorisés par la mission.
Elle ne donne aucune permission Git supplémentaire au daemon ni à l’enfant.

1. Le coordinateur choisit le dépôt, la référence et le dépôt distant autorisés.
   Il résout le SHA de départ et le fournit à Bridget. Le commit est récupéré automatiquement depuis le miroir local configuré sur la cible. Une synchronisation réseau n'est à préparer que si Bridget signale ce commit absent ; aucun checkout de qualification manuel n'est nécessaire.
2. Pour du code distant, il fournit `workspace.strategy="worktree"` et
   `workspace.base_ref` égal à ce SHA explicite. Le routage168 exige aussi
   `expected_base_commit` ; la CLI `delegate` le fige depuis sa source courante.
   Shared Git exige lui aussi ce SHA exact. Le défaut HEAD hérité154 reste distinct :
   il ne permet jamais une base distante implicite168. L’import depuis le miroir local est automatique, sans fetch réseau implicite. Un checkout shared propre est avancé en fast-forward avant lancement ; un dossier modifié, occupé, divergent ou sans commit disponible rend respectivement workspace_dirty, workspace_busy, workspace_diverged ou workspace_base_unavailable.
   Bridget contrôle la base et rapporte branche, tête, commits et état modifié.
3. L’enfant committe et pousse uniquement sa branche attribuée si la mission
   et ses droits l’autorisent. Il retourne les SHA produits et les preuves de tests.
   `result_available` signifie résultat disponible, pas travail intégré.
4. Un seul intégrateur vérifie les preuves et l’état propre des dépôts concernés.
   Il récupère la branche enfant, l’intègre dans la branche cible selon le workflow
   du projet, pousse le résultat et vérifie le SHA publié sur le dépôt distant.
5. Il met ensuite à jour les autres copies de travail durables concernées avec
   `git pull --ff-only`, après vérification de la branche et du dépôt distant.
   Une copie modifiée ou divergente reste conservée et signalée comme non mise
   à jour ; aucun retrait ni écrasement forcé ne contourne ce blocage.
6. Il compare les SHA attendus sur chaque machine avant le nettoyage autorisé
   des branches, worktrees et temporaires du lot. Il conserve les travaux étrangers.

[Détail du contrat de l’adaptateur](adapters/t3.md#note-42).

La vue humaine globale utilise `bridget control delegations`. Elle présente les tâches
récentes sans sélection de conversation ou de projet. La consultation ne donne
aucun droit de mutation supplémentaire.

## Demandes de l’enfant — contrat155

Le contrat155 est couvert par les tests ciblés des outils, des vues et de
la liste MCP sûre. La livraison reste distincte de ces preuves. Vérifier les
capacités et outils exposés par la session avant de l’utiliser ; ce texte
ne prouve aucune activation runtime.

### Choisir le mode

`child_requests` est facultatif sur `bridget_delegate`. Son défaut est `deny`.
`"forward"` demande une décision externe pour les seules formes Codex prises
en charge. Le mode reste figé dans la tâche et dans l’enveloppe de rejeu :
conserver la même clé et les mêmes arguments. Les autres fournisseurs sont
refusés avec `child_requests_unsupported`. Une politique incomplète ou un
relecteur autre que `user` rend `child_requests_reviewer_unsupported`.

Ajouter `"child_requests":"forward"` à l’appel de délégation d’une cible Codex
annoncée par le catalogue. Les droits du parent doivent déjà être attestés.
Aucun droit supplémentaire ou grant par mission n’est créé. La limite absolue
vaut aussi pour l’humain. `approval_policy=never` reste inchangée : `forward`
n’ouvre aucune route humaine si le fournisseur ne produit pas d’approbation.

| Demande | Route155 |
|---|---|
| `item/tool/requestUserInput` complète, corrélée, `isSecret=false` (défaut normatif) | Question au parent propriétaire attesté |
| Approbation de commande, `kind=command`, faits complets, effet courant et décision explicitement offerte | Décision humaine dans les droits figés, parent `dangerFullAccess` attesté et enfant non restreint ; `accept` une fois |
| `fileChange` | Refus `approval_method_unsupported` ; `grantRoot` non nul : `duration_unsupported` |
| `permissions`, `writeStdin`, méthode ou effet non établi | Refus fermé, sans réponse d’accord inventée |
| Tout formulaire MCP tiers, même typé, complet ou booléen | Refus `approval_method_unsupported` ; aucune preuve structurée de non-secret ou de non-approbation |

Les modes URL restent refusés. L’exception historique du formulaire vide du
serveur Bridget reste distincte ; elle ne s’étend pas aux serveurs tiers.
Une question ne monte que vers le parent direct. Le parent ne peut jamais
approuver une action et l’humain ne répond pas aux questions. Les chemins
cités ne prouvent aucun confinement et ne sont pas résolus dans le filesystem.

Le dossier fournisseur `cwd` est cité, sans lecture ni résolution filesystem.
Une chaîne est conservée entière jusqu’à 1024 octets UTF-8 et affichée avec
Debug (`{:?}`), entre guillemets et avec les contrôles/bidi visibles. Absence
ou `null` donne `facts.cwd=null` ; `facts.cwd_verified=false` dans tous les cas.
Un autre type ou une chaîne hors borne donne `details_incomplete`. La borne
1024 octets s’applique séparément à la commande et à cwd. Le budget total des
faits reste 4096 octets ; son dépassement reste un refus fermé. Aucun fallback
vers task.cwd, dossier du parent ou dossier courant n’est fabriqué. Ce dossier
cité ne prouve ni l’exécution dans ce dossier ni un confinement ou un droit.


### Répondre à une question

Lire l’avis ou `bridget_task_status`, puis reprendre les identifiants exacts.
`bridget_task_respond` accepte seulement les clés suivantes :

| Clé | Type et règle |
|---|---|
| `task_id` | Chaîne obligatoire ; tâche de l’appelant propriétaire attesté |
| `request_id` | Chaîne obligatoire ; identifiant de la demande, pas clé de délégation |
| `decision` | Chaîne obligatoire : `accept`, `decline` ou `cancel` |
| `answer` | Objet seulement pour une question avec `accept`, 8 Kio au plus ; clés égales aux identifiants proposés, valeurs tableaux de chaînes |

Tout champ inconnu est refusé. Exemple de forme d’appel, avec les identifiants
rendus par Bridget :

```json
{"name":"bridget_task_respond","arguments":{"task_id":"<task_id>","request_id":"<request_id>","decision":"accept","answer":{"<question_id>":["<réponse>"]}}}
```

Pour refuser, utiliser `decline` ou `cancel` sans `answer`. Ne pas ajouter une
identité, une permission, une décision durable ou une réponse à une approbation.
Le parent qui répond à une approbation reçoit `parent_cannot_approve`.

Le mapping Bridget est `answer[question_id]=[chaînes]`. À la frontière fournisseur,
le transport produit `answers[question_id].answers=[chaînes]`. Le parent ne doit
pas envoyer cette enveloppe fournisseur dans `answer`. `user_input` n’a aucun
refus `decline/cancel` natif : le transport écrit l’erreur JSON-RPC fermée
`child_request_refused` pour ces décisions et à l’expiration.

Une réponse réussie suit cette forme :

```json
{"version":1,"request_id":"…","state":"answered","outcome":"answered_by_parent","decision":"accept"}
```

### Délai, état et attente

La fenêtre est de 600 s pour une question Parent et de 3600 s pour une décision
Human. L’échéance ne dépasse jamais `mission_deadline_at - 30 s`. Moins de 30 s
restantes produit `deadline_too_close`. Les fenêtres ne sont pas un octroi de
droits ni le délai d’appel `wait_timeout`.

`bridget_task_status` ajoute `pending_requests` et les dix dernières issues dans
`recent_requests`, avec `delivery_state`. Les demandes Human sont visibles mais
le parent ne peut pas y répondre. Une décision historique ne prouve pas sa remise :
`none`, `pending`, `sent`, `delivered`, `void` et `unknown` distinguent son état.

Dans `bridget_task_wait`, `ready` garde seulement les tâches terminales et
`pending` les identifiants nonterminaux. La clé `pending_requests` est à la racine
du résultat wait, avec `task_id` et la projection de chaque question Parent
ouverte, non expirée et actionnable. Une demande Human seule ne rend pas la main.
`timed_out` est faux si `ready` ou `pending_requests` est non vide ; il est vrai
seulement à l’échéance wait lorsque ces deux listes sont vides.
Une question Parent déjà ouverte peut revenir immédiatement. L’attente ne
consomme aucune demande et n’a aucune mémoire persistante de waiter.

Pendant une pause, `Respond` rend `referent_paused`. Une décision humaine reçue
pendant la pause est acquittée sans exécution ni accord différé. Après reprise,
une réponse réussie concerne une nouvelle demande. Un accord invalidé n’est
jamais remis après reprise. Sans accusé fiable, une issue `unknown` n’est pas
présentée comme une annulation confirmée.

Refus utiles : `request_unknown`, `request_closed`, `request_expired`,
`answer_invalid`, `decision_not_offered`, `parent_cannot_approve`,
`native_owner_identity_mismatch` et `permission_not_inherited`. Un rejeu de
réponse identique rend l’état conservé ; une autre décision sur une demande
close rend `request_closed`. Ne pas contourner un refus par une nouvelle route.

## Rondes et brief - contrat153

Pour faire corriger un travail par le même enfant, ajouter `keep_alive_secs`
à `bridget_delegate`. Ce nombre entier va de 60 à 7 200 secondes. Sans ce
champ, le nettoyage habituel suit le résultat. Vérifier le catalogue réellement
chargé : les sources ou fichiers installés ne prouvent pas l'activation 153.

Avec cette garde, l'enfant reste disponible après l'envoi de son résultat.
La tâche reste `result_available`. `idle_deadline_at` indique la fin de la
garde, calculée dès cet envoi. Ce délai diffère de `reply_timeout`, qui borne
la réponse à chaque mission. Une lecture ou une attente ne prolonge aucun délai.

Après le résultat, ouvrir la ronde suivante avec le même `task_id` :

```json
{"name":"bridget_task_continue","arguments":{"task_id":"<task_id rendu>","request_id":"corrections-r2","task":"Corrige les deux défauts signalés et rends les preuves.","brief":{"objective":"Corriger le contrat relu","summary":"La première revue a identifié deux défauts. Applique seulement ces corrections."}}}
```

Choisir une nouvelle `request_id` pour chaque ronde. Si sa réponse se perd,
reprendre exactement cette clé et ces arguments. Le rejeu rend la vue courante
sans ouvrir une ronde de plus, même pendant la pause. Une enveloppe différente
rend `envelope_mismatch`. Ne pas changer de clé après une issue inconnue.

Une tâche admet au plus huit rondes, première mission comprise. L'enfant,
son instance, le dossier, le modèle et la posture restent les mêmes.
Chaque ronde reçoit une mission et un message de résultat distincts. La vue
de tâche et `bridget_task_wait` concernent la ronde courante. À son ouverture,
le résultat courant devient vide ; les messages de résultats déjà publiés restent
distincts. Les lectures seules ne déclarent pas la remise.

Le statut ajoute `round`, `idle_deadline_at` et `continuable`. Ce dernier
signale un résultat envoyé avec une garde encore présente. L'appel revérifie
le délai, la présence de l'enfant, la pause, le plafond et les droits. Un
indicateur vrai ne garantit donc pas l'admission de la prochaine ronde.
Une source de droits changée ou une politique actuelle différente refuse
la ronde. Aucun champ de sécurité n'est écarté pour permettre la continuation.

Pour finir, appeler `bridget_task_cancel` avec le `task_id`. Sur un résultat
disponible, la fin est durable : l'enfant est nettoyé, le statut et le résultat
sont conservés. Pendant une ronde active, l'annulation habituelle s'applique.
L'expiration, l'arrêt humain ou le nettoyage du parent terminent aussi la garde.
Un redémarrage du daemon la termine ; aucune nouvelle ronde n'est alors possible.
Un enfant inactif tient sa place, parmi les 16 par instance et 128 au total,
jusqu'à la confirmation de son arrêt.

### Après le plafond de huit rondes

Le refus `round_limit` termine les possibilités de nouvelle ronde de cette tâche.
`continuable:true` indique la garde conservée ; il ne relève pas ce plafond.

Conservez d'abord le résultat, les commits, les fichiers non suivis ou ignorés
et les paquets utiles. Depuis le parent propriétaire, fermez la garde avec
`bridget_task_cancel` sur cette tâche. Sur `result_available`, le résultat et
le worktree restent conservés. Lisez le statut après cette fermeture :
`continuable:false` seul ne prouve pas l'arrêt. `task_active` ou
`stop_unconfirmed` imposent d'attendre la confirmation ; `report_unavailable`
impose une inspection avant la suite. Aucun dossier ne doit être retiré pour
franchir ce plafond.

Après clôture confirmée, une suite couverte par le mandat existant ouvre une
nouvelle admission avec une nouvelle clé, un nouvel enfant et un brief citant
l'ancienne tâche et son résultat. Pour repartir des commits conservés dans un
nouveau worktree, rendez d'abord le SHA complet disponible dans le dépôt source
du parent. Utilisez ce même SHA dans `expected_base_commit` et
`workspace.base_ref`. Cela ne déplace pas le worktree précédent et ne copie
pas ses fichiers non suivis ou ignorés.

Ne remettez pas le compteur à zéro et ne reprenez pas l'identité de l'enfant.
Une nouvelle clé ne rouvre pas la neuvième ronde refusée. Si la suite dépasse le
mandat ou si l'arrêt et la conservation restent inconnus, une décision du
propriétaire ou de l'utilisateur est nécessaire avant une nouvelle mission.

`brief` est facultatif sur Delegate et Continue. Il suit le brouillon de
`bridget_handoff` : `objective` et `summary` sont obligatoires. Résultats,
décisions, questions, prochain pas, références et limites sont facultatifs.
Le dossier rendu fait au plus 16 384 octets, sans troncature. Un objet invalide,
un champ inconnu ou `null` est refusé. Le dossier précède la consigne dans
la même mission ; il n'envoie pas un message de passation séparé.

Rédiger ce dossier depuis son contexte autorisé. Les sources citées ne sont
pas vérifiées (`sources_not_verified`). Bridget ne les lit pas. Le journal
peut être lisible plus largement que l'enfant : aucun secret dans le brief.
Pour une correction, transmettre le delta utile et ses preuves, sans recopier
tout l'historique.

| Nouveau refus | Suite utile |
|---|---|
| `brief_invalid` | Corriger le champ indiqué ; aucune clé n'est consommée. |
| `keep_alive_out_of_range` | Choisir un entier de 60 à 7 200 à la délégation. |
| `keep_alive_not_enabled` | Cette tâche n'a pas de garde ; créer une nouvelle délégation si nécessaire. |
| `keep_alive_ended` | La garde est terminée ou l'enfant est absent ; cette tâche ne peut plus continuer. |
| `round_in_progress` | Attendre la fin de la ronde courante. |
| `result_delivery_pending` | Attendre environ une seconde, puis reprendre le même appel et la même clé. |
| `round_limit` | Préserver le travail, fermer la garde, confirmer l’arrêt, puis ouvrir une suite autorisée avec une nouvelle tâche et une base explicite. |

Le même processus ne garantit pas qu'un vrai modèle se souvienne de tous les
faits. Le contexte accumulé peut aussi renforcer un biais. Pour une contre-revue
indépendante, créer une nouvelle délégation avec son propre brief.

## Attendre un résultat ou une réponse - contrat 151

Le parent peut attendre dans le même tour, sans relire le statut en boucle.
Ce contrat exige un daemon et un serveur MCP qui prennent en charge la session 151.
Les fichiers installés seuls ne prouvent pas que ces processus ont été rechargés.

`bridget_delegate` et `bridget_send` gardent leurs reçus immédiats. Conserver le
`task_id` de la délégation, ou l'`id` de l'envoi avec `reply: true`. Appeler ensuite
l'outil d'attente correspondant. Ces outils et `bridget_task_status` sont des lectures
pures : ils ne marquent aucune livraison, ne suppriment aucun message et ne provoquent
aucun nettoyage ni aucune purge. La remise du résultat suit toujours le chemin normal.

### Attendre une ou plusieurs tâches

```json
{"name":"bridget_task_wait","arguments":{"task_ids":["<task_id>"],"wait_timeout":600}}
```

`task_ids` contient 1 à 16 identifiants distincts de tâches du parent. `wait_timeout`
est un entier en secondes, de 1 à 3600 ; son défaut est 600. Tout champ inconnu ou
type incorrect est refusé. Une tâche inconnue, purgée ou détenue par un autre parent
fait refuser tout l'appel avec `task_unavailable`.

La réponse porte `version`, `timed_out`, `waited_secs`, `ready` et `pending`.
Elle revient dès qu'au moins une tâche est `result_available`, `failed` ou `cancelled`.
`ready` regroupe toutes les tâches terminées à cet instant ; `pending` contient les
autres identifiants. Les deux listes suivent l'ordre de `task_ids`. Une tâche déjà
terminée permet un retour immédiat. Si aucune tâche ne finit avant le délai,
`timed_out` vaut `true`. Les tâches continuent : l'expiration ne les annule pas.

Un arrêt du démon peut interrompre une lecture avec `daemon_unreachable`.
Après une mutation sans accusé, le transport garde `outcome_unknown` : la commande
peut avoir été exécutée. Attendez le retour du lien, puis lisez
`bridget_task_status` avec le même `task_id`. Sans TaskID, conservez le
`request_id` d’admission et tous les paramètres pour retrouver son sort.
Ne créez pas de demande de remplacement tant que ce sort est inconnu.
La récupération bornée d’une admission garde la même clé.

Avec le client196, un échec de transport de `bridget_task_wait` déclenche une
seule relecture des mêmes tâches, avec une attente de 1 seconde. Le client refait
les contrôles d’identité, de propriété et de permissions. Un succès porte
`read_recovery` avec `cause: daemon_read_unavailable`, `initial_wait_secs` et
`recheck_wait_secs: 1`. Le constat peut être plus récent que la première lecture.
Un refus métier ou une interruption par l’hôte ne déclenche pas cette récupération.
Un second échec de transport rend `task_wait_read_unavailable` : consulter
`bridget_task_status` sur les mêmes tâches et transmettre le code, l’heure et les
identifiants au responsable si le refus persiste. La cause exacte du délai reste
inconnue tant qu’elle n’est pas mesurée. Aucune mission, ronde ou annulation n’est
rejouée. Les autres outils ne changent pas. Le client vivant doit avoir chargé
ce code ; installer un fichier ne recharge pas un ancien processus.

Pour `t3_session_unavailable` avec `binding_transport_unavailable`, `primary_absent`
ou `primary_not_live`, attendez la reconnexion du lien Bridget du fil, puis
reprenez la lecture. Une attestation `bridget_session` seule ne prouve pas le
retour de ce lien. Si le refus persiste, signalez son code et conservez la
demande. Ne changez pas les permissions et ne recréez pas la mission.
Les incohérences de preuve ou d’instance restent refusées sans ce conseil
réservé aux interruptions transitoires.

L’extension155 ajoute le retour sur une question Parent actionnable ; voir Demandes de l’enfant.

Les entrées de `ready` omettent le texte complet `result`. Le parent le lit avec
`bridget_task_status` et le même `task_id`, ou par le message de résultat.
Le statut conserve toutes ses clés existantes, dont `result` et `error`.
Il ajoute les champs suivants :

| Champ | Sens |
|---|---|
| `work_state` | `working`, `waiting_for_children`, `result_available`, `failed` ou `cancelled`. |
| `summary` | Début du résultat publié, 2048 octets au plus, avec une coupe sur une frontière UTF-8. `null` hors `result_available`. |
| `summary_truncated` | `true` si le résumé omet une partie du résultat. |
| `result_bytes` | Taille du résultat en octets, ou `null` si aucun résultat n'est conservé. |
| `detail` | `{"tool":"bridget_task_status","task_id":"…"}` pour `result_available` et `failed` ; sinon `null`. |
| `mailbox` | État calculé de la boîte de fin, ou `null` pour une tâche non terminée ou annulée. |

`queued`, `starting`, `mission_pending`, `working` et `cancelling` donnent le même
`work_state: "working"`. Les quatre autres états gardent leur nom. Le résultat
publié est figé pour cette ronde : deux lectures donnent le même résumé.

### Lire la boîte de fin et déclarer la lecture

| `mailbox.state` | Fait représenté |
|---|---|
| `pending` | Résultat ou avis d'échec prêt, encore sans envoi engagé. |
| `claimed` | Envoi engagé, sans accusé de remise prouvé. Une phase indéterminée, orpheline ou absente reste dans cet état. |
| `delivered` | Remise accusée : phase `acked` ou preuve durable `delivery_acked`. |
| `acknowledged` | Le parent a déclaré la lecture par `bridget_task_ack`. Ce fait ne prouve pas la remise du message. |

Une tâche déjà purgée par la rétention 150 n'a plus de boîte consultable.
L'outil rend `task_unavailable`, sans entrée `mailbox`.

Pour déclarer explicitement la lecture après avoir reçu le contenu :

```json
{"name":"bridget_task_ack","arguments":{"task_ids":["<task_id>"]}}
```

Cet outil accepte 1 à 16 identifiants distincts de tâches du parent, en
`result_available` ou `failed`. Il écrit `acknowledged_at` une seule fois.
La réponse sépare `acknowledged` (nouveaux accusés) et `already` (déjà déclarés),
avec `version: 1`. Une tâche non terminée ou annulée donne `task_not_ready` pour
tout l'appel, sans accusé partiel. Un identifiant inconnu ou étranger donne
`task_unavailable`. Cet accusé de lecture est informatif : aucun effet sur la
livraison, les messages, le nettoyage, la purge ou la projection Lineage.

Un résultat peut apparaître deux fois : résumé rendu par l'attente, puis message de
résultat. Le message reste envoyé même si l'attente a rendu le résumé ou a expiré.
L'accusé de lecture ne supprime pas cette copie. La rétention 150 continue à exiger
l'accusé de remise du message pour purger un arbre.

### Attendre la réponse d'un envoi suivi

```json
{"name":"bridget_request_wait","arguments":{"request_id":"<id_rendu_par_bridget_send>","wait_timeout":600}}
```

La demande provient d'un `bridget_send` avec `reply: true`. Seul son émetteur peut
l'attendre. `wait_timeout` a les mêmes bornes de 1 à 3600 secondes et le même défaut
de 600. Il ne remplace pas le `reply_timeout` de l'envoi.

La réponse porte `version`, `state`, `timed_out_wait`, `waited_secs`, `reply` et
`reply_reason` :

| `state` | Sens |
|---|---|
| `answered` | La demande est répondue. `reply` contient le résumé conservé, s'il existe. |
| `open` | Le délai de cet appel d'attente a expiré. `timed_out_wait` vaut `true` ; la demande reste ouverte. |
| `timed_out` | Le délai de réponse de la demande est passé. Cet état peut être calculé sur une ligne encore `open`, sans écriture. |
| `cancelled` | L'émetteur a annulé la demande par `bridget_cancel`. |

`reply`, lorsqu'il existe, contient `id`, `from`, `summary` et `summary_truncated`.
Son résumé garde 1024 octets de corps au plus, sur une frontière UTF-8. Il est figé
avec le premier passage à `answered`, dans la même transaction. Il ne dépend pas
du journal des messages (ledger), dont une ligne peut être remplacée.

Une demande `answered` sans résumé conservé rend `reply: null` et
`reply_reason: "reply_unavailable"`. Cela couvre le guichet, les lignes antérieures
à 151 et une enveloppe indisponible. Si le guichet clôture d'abord, une réponse de
message tardive ne remplace pas ce `null`. Hors de ce cas, `reply_reason` vaut `null`.

La réponse arrive aussi par le chemin normal d'injection. Si l'attente l'a rendue en
entier, sa copie encore en file est retirée. Un extrait garde sa copie complète, et une
remise déjà commencée peut être visible deux fois : cette limite est FR-030. Après une coupure de l'hôte, rappeler
`bridget_request_wait` avec le même `request_id`. Cet appel n'envoie aucun message.

### Délais, disponibilité et refus

Les attentes se réveillent sur les changements. Un filet interne de 5 secondes
reste borné par le temps restant ; pour une demande, par son échéance aussi.
La pause du référent laisse les attentes possibles. Le client MCP garde sa connexion
pendant `wait_timeout + 10` secondes.

Il peut y avoir 4 attentes par processus MCP et 64 dans le daemon, tâches et demandes
réunies. Les autres créneaux MCP restent disponibles pour les appels de contrôle.
Une annulation MCP ferme le socket de l'appel, y compris pendant la sonde de support.
La fermeture de l'entrée MCP (EOF) ferme les attentes avant de joindre leurs fils.
Fermeture du client, annulation MCP ou arrêt du daemon libèrent l'attente en 6 secondes
au plus. Si le daemon redémarre, l'appel échoue avec `daemon_unreachable` côté client ;
le parent peut rappeler l'attente, sans renvoyer la mission ou la demande.

Avant une attente ou un accusé de lecture, la façade sonde `DaemonIdentityRequest`
avec un budget de 3 secondes. Le daemon annonce `features: ["wait_v1"]`.
Sans `wait_v1`, un ancien daemon donne `wait_unsupported` et ne reçoit aucune trame
d'attente ou d'accusé nouvelle. Un outil absent du catalogue peut aussi signaler
un serveur MCP ancien ; une installation de fichiers ne recharge pas ce processus.

Le catalogue annonce `wait_timeout_default_secs: 600` et
`wait_timeout_max_secs: 3600`. Le réglage `tool_timeout_sec = 3700` s'applique au seul
montage Codex de Bridget. Dans un autre hôte ou montage, choisir un `wait_timeout`
inférieur au délai d'outil de cet hôte. Une coupure reste récupérable par un nouvel
appel d'attente en lecture pure.

| Refus | Cause |
|---|---|
| `InvalidParams` | Champ inconnu ou type incorrect dans les arguments MCP des trois outils. |
| `invalid_request` | Identifiants de tâche invalides, liste vide, plus de 16 éléments ou doublon ; demande invalide. |
| `wait_timeout_out_of_range` | `wait_timeout` hors de 1 à 3600 secondes. |
| `wait_unsupported` | Le daemon n'annonce pas `wait_v1`. |
| `task_unavailable` | Tâche inconnue, purgée ou détenue par un autre parent. |
| `request_unavailable` | Demande inconnue ou émise par un autre agent. |
| `wait_capacity` | Les 4 attentes du processus MCP ou les 64 attentes du daemon sont occupées. |
| `task_not_ready` | Accusé de lecture demandé pour une tâche non terminée ou annulée. |

Pour l'attente de tâches, l'ordre daemon est `invalid_request`,
`wait_timeout_out_of_range`, `wait_unsupported`, `task_unavailable`, `wait_capacity`.
La façade peut refuser sa capacité avant de valider les arguments. Les refus
n'écrivent aucun état. Les erreurs d'identité restent celles de la session 149.
La session 151 n'ajoute aucune commande CLI humaine.

## Droits du parent et de l'enfant

Le parent doit être inscrit dans Bridget avec une identité et un projet attestés.
Il ne choisit pas son identité dans les arguments des outils. L'enfant reçoit
la mission demandée et les faits natifs d'identité et de Git utiles à sa reprise.
Ces faits sont joints au premier tour. Il ne reçoit ni la conversation du parent
ni ses credentials l’adaptateur de bureau.

[Détail du contrat de l’adaptateur](adapters/t3.md#note-43).

Le catalogue indique le périmètre du dossier avec `cwd_scope` :

- `project` : le parent a une preuve de droits. La mission doit rester dans
  `cwd_root`, c'est-à-dire le dossier effectif du parent. Un dossier hors de cette
  racine est refusé (`cwd_outside_parent_project`).
- `root` : un grant humain explicite fixe la racine.
- `same_project` : parent externe avec projet attesté, sans grant. `cwd_root` vaut
  `null`. Ce parent peut inspecter ce dépôt et ses worktrees.

Un dépôt étranger reste refusé. Le dossier `.git` ne sert jamais de racine de droits.

**Posture (facultative) :**

- **Absente (cas normal) :** l'enfant hérite de la politique que le parent a prouvée.
  Bridget n'ajoute aucun droit et ne demande aucun grant. Si la cible ne peut pas
  garder cette politique, le motif figure dans `inherit_refusal` du catalogue.
- **`discovery` :** avec un parent attesté, la mission reste en lecture seule. Sans
  preuve, cette valeur suit le chemin 148 : un grant humain existant est requis,
  sinon `delegation_grant_required`.
  Avec Claude ou GLM, les seuls outils sont `Read`, `Glob` et `Grep`.
  `WebSearch`, `WebFetch` et `Bash` sont interdits. Cette posture et sa
  stratégie `commit_view` ne conviennent donc pas à une recherche Internet.
  Changer de machine ne change pas ce plafond. Vérifier la politique héritée
  et les outils de la connexion avant de confier une recherche web.
- **`development` :** avec un parent attesté, l'écriture n'est accordée que si la
  politique du parent et la cible le permettent. Sans preuve, la demande est refusée
  avec `permission_attestation_unavailable`. Le motif éventuel figure dans
  `development_refusal`.

**Ce qui passe d'un parent à une cible (149) :**

Le placement du dépôt ne prouve pas l'accès aux ressources externes du projet.
Bridget ne transfère ni données externes, ni alias SSH, ni clés. Vérifier ces
prérequis et fournir `machine_id` quand une ressource impose une destination.
Le catalogue ne certifie pas la disponibilité du web ou d'un hôte SSH.

- **Codex vers Codex :** Bridget garde la politique d'approbation, le bac à sable et le
  réseau du parent. Un parent en lecture seule ne donne pas `development`
  (`permission_not_inherited`). Un bac à sable externe est refusé
  (`provider_confinement_unavailable`).
- **Codex vers Claude ou GLM avec écriture :** seulement si le parent est en `dangerFullAccess` avec
  approbation `never`. L'enfant passe en `bypassPermissions`, dans la seule définition
  de cette mission. Un parent en `workspaceWrite` est refusé
  (`provider_confinement_unavailable`). Un parent en lecture seule donne une mission en
  mode plan, avec `Read`, `Glob` et `Grep`.
- **Claude ou GLM vers Claude ou GLM :** la mission réutilise les mêmes entrées : même
  lanceur, même profil, mêmes sources et mêmes empreintes. Le dossier de l'enfant doit
  être celui du parent. Les règles `allow` et `deny` du parent restent en vigueur.
  Bridget n'ajoute aucun bypass universel. Si une entrée change, la demande est refusée
  avec `settings_revision_changed`. Une source opaque, par exemple une politique gérée
  non observable, donne `permission_source_unavailable`.
- **Claude ou GLM vers Codex :** seulement si la politique est un bypass complet sans
  règle, ou une lecture seule limitée à `Read`, `Glob` et `Grep`.

Dans tous les autres cas, la réponse est `permission_mapping_unavailable`. Tous ces
refus arrivent avant la création de la tâche : aucun enfant n'est lancé.

Un humain peut accorder ou retirer des droits natifs à une instance avec
`bridget delegate-grant`, dans un terminal humain. Le grant porte sur l'instance,
une racine absolue et une posture maximale. Le MCP ne crée jamais ce grant.

La voie historique peut demander cette autorisation pour une lecture sans preuve
de droits du parent. Une délégation héritée d'un parent attesté n'en demande aucune.

### Nommer un conseiller

L'utilisateur peut nommer conseiller un agent qu'il a lancé lui-même. Ce conseiller
peut écrire à un autre agent en plein travail, modifier sa file, l'interrompre et
arrêter sa mission. L'agent concerné lit « Untel, conseiller de l'utilisateur ».

```sh
bridget advisor grant "$AGENT"               # les agents de son projet
bridget advisor grant "$AGENT" --scope all   # tous les agents
bridget advisor revoke "$AGENT"
bridget advisor list
```

Nommer et retirer se fait dans un terminal humain. Un conseiller ne peut ni nommer
quelqu'un ni élargir des droits, et ses sous-agents n'héritent pas du rôle. Il ne
devient pas propriétaire des missions. La pause générale le concerne aussi. Pour
arrêter une mission, il donne à `bridget_task_cancel` l'identifiant de l'agent. Le
catalogue lui indique son rôle dans `advisor_scope`. Le retrait est immédiat.

### Autoriser un client de commande

Dans un terminal sur le poste du client, vérifiez son identité et le chemin réel du
dépôt ouvert avant de donner un mandat.

```sh
bridget delegate-grant "$CLIENT" --cwd "$DEPOT" --posture discovery --operator
```

Utilisez `development` pour permettre aussi des modifications. Le plafond
s'applique à ce projet et à cette instance. Il ne donne ni accès complet ni
autorisation réseau supplémentaire. Les moteurs incapables de respecter les
restrictions sont exclus. L'option ordinaire sans `--operator` ne suffit pas.
Le catalogue indique le niveau effectif dans `operator_grant`.

Pour donner l'accès complet aux agents lancés depuis Bridget Desktop, sur tous les
projets de ce poste, présents et à venir :

```sh
bridget desktop-access full
```

Cette décision revient à une personne, dans un terminal. Un agent ne peut pas la
prendre. `bridget desktop-access off` retire l'accès et bloque les nouvelles remises.
Une mission demandée en lecture reste en lecture.

Pour retirer le mandat, utilisez la commande de révocation habituelle.

```sh
bridget delegate-grant "$CLIENT" --cwd "$DEPOT" --posture discovery --revoke
```

Avant une nouvelle remise, Bridget vérifie la même instance, le même hôte, le
même projet et la même décision. Une courte déconnexion peut être résorbée
par le retour de cette instance. Une autre instance doit être autorisée à part.
Le remplacement ou le retrait du mandat bloque les nouvelles remises. Une
demande déjà admise garde son suivi sans deuxième envoi. Après une coupure,
relisez les droits et le reçu avant toute nouvelle décision.

La révocation reste prioritaire. Elle ferme les nouvelles demandes du même agent,
même après changement d'instance, héritage compris (`delegation_grant_required`).
Seul un nouveau grant humain explicite lève ce refus durable. Elle ne transforme pas
le rejeu d'une demande déjà acceptée en une nouvelle mission.

### Secours du coordinateur pendant une mise à jour

Si le coordinateur refuse une bascule protégée faute de version de retour
compatible, conservez la version en place et les reçus. Préparez sur Linux une
seconde image de Bridget avec la fonctionnalité de compilation
`operator-recovery`. Utilisez le pilote de construction du projet. Conservez
les deux exécutables séparément.

Passez cette image à `--master-recovery-bin` lors de la livraison habituelle.
Le service précédent reste prioritaire s'il comprend les formats du candidat.
Sinon, le déployeur vérifie le mode du secours et fait contrôler son rapport
par le candidat sous le verrou. La sauvegarde et la réservation restent
obligatoires pendant les missions. Une erreur de bascule reste un échec de
livraison même après un retour réussi. La politique de retour `null` ou l'absence
de lecteur compatible interdit tout retour automatique du coordinateur. Si le
candidat échoue dans ce cas, conservez la sauvegarde et les reçus, contrôlez
le processus réellement actif et préparez une image compatible.

Si le code `operator_recovery_read_only` apparaît, vérifiez la version active
du coordinateur. Le secours vérifie les mandats enregistrés et autorise leur
révocation. Il refuse toute création ou modification de mandat. Relisez
les droits après une livraison réussie avant de décider à nouveau.

## Identité du client de bureau

[Détail du contrat de l’adaptateur](adapters/t3.md#note-44).

[Détail du contrat de l’adaptateur](adapters/t3.md#note-45).

Les options MCP humaines existantes et les désactivations restent prioritaires.
Les outils148 deviennent disponibles au chargement des nouveaux processus.
Une installation de fichiers seule ne recharge pas une session déjà ouverte.
Les comportements 149 exigent le daemon et le binaire 149 chargés. Ce guide ne
prouve pas leur activation.

Au redémarrage, Bridget réconcilie la commande, l'instance et le lien natifs depuis
les faits attestés. Une incohérence native non réconciliable fait échouer la tâche
avec `native_restart_identity_mismatch` ; le daemon poursuit son démarrage.
Cette garantie couvre un marqueur lisible. Un marqueur corrompu ou illisible garde
le refus sûr de la flotte ; sa réparation générale ne fait pas partie du contrat152.
Une incohérence de cible d'exécution ou une erreur de stockage peut encore
bloquer le démarrage. Bridget conserve ses contrôles de propriété et de clôture.
Les erreurs `parent_task_unavailable`, `native_owner_identity_mismatch`,
`native_execution_changed` et `native_execution_mismatch` exigent aussi un diagnostic
des données conservées. Ne supprimez pas les marqueurs pour forcer une reprise.
Si un wrapper natif reste vivant après le délai commun de 8 secondes, le daemon
refuse aussi de démarrer. Il conserve le marqueur et ne force pas cet arrêt.

Si le suivi durable d'une mission admise manque, Bridget ferme son exécution
avec les contrôles existants avant de rendre `request_unavailable`. Une erreur
de lecture ou de clôture reporte le traitement. Elle ne crée pas de date supposée.
Cette fermeture termine aussi la pause liée. Elle ne crée aucune reprise.

## Suivi humain et panneau Lineage

[Détail du contrat de l’adaptateur](adapters/t3.md#note-46).

[Détail du contrat de l’adaptateur](adapters/t3.md#note-47).

Statuts natifs : `queued`, `starting`, `mission_pending`, `working`,
`waiting_for_children`, `cancelling`, `result_available`, `failed`, `cancelled`. Un
statut inconnu ferme le contrat.

Preuve : l'interface web a été testée avec un daemon simulé. Aucune preuve ne couvre
le daemon réel, l'application de bureau ou une installation. Ne pas annoncer cette
fonction comme livrée.

## Délai de réponse choisi

`reply_timeout` fait partie de l'enveloppe de la demande. Rejouer la même clé avec un
autre délai produit `envelope_mismatch`. Omettre le champ et envoyer `3600` sont deux
enveloppes différentes.

Une valeur hors de 60 à 86 400 est refusée. Bridget ne la corrige pas.

Un enfant qui fixe un `reply_timeout` ne peut pas dépasser le temps restant effectif
de sa tâche parente. Ce temps exclut les pauses. Sans délai explicite, ce contrôle
reste celui du contrat149. Le suivi de la demande compte depuis l'envoi de la mission,
avec un délai explicite ou omis. Il ne compte pas le retard du lancement.
Les tâches déjà actives sans délai choisi gardent leur délai de 3600 secondes.

La date brute `mission_deadline_at` reste la date durable. Elle ne donne pas à elle
seule le temps restant après une pause. `bridget_request_wait` utilise le délai métier
effectif d'une demande native, sans changer sa date ni son état.
Le budget `wait_timeout` de l'appelant continue pendant la pause. Une demande ordinaire
garde le comportement151.

## Refus

Le refus revient dans `native_delegation_refused`, avec son code. Aucun refus ne crée
de tâche. Les cinq refus définitifs ci-dessous engagent la clé de rejeu pendant
30 jours. Tout autre refus reste sans reçu enregistré par le contrat152.

| Code | Cause |
|---|---|
| `referent_paused` | Le référent est en pause et la clé est nouvelle. |
| `control_state_unavailable` | L'état de pause est illisible : Bridget refuse plutôt que de déléguer pendant une pause possible. |
| `request_expired` | La tâche de cette clé a été purgée depuis moins de 30 jours. |
| `retention_saturated` | 4096 tâches sont conservées et aucun arbre n'est purgeable. |
| `reply_timeout_out_of_range` | `reply_timeout` est hors de 60 à 86 400. |
| `reply_timeout_exceeds_parent` | Le délai explicite d'un enfant dépasse le temps restant du parent. Sans délai explicite, aucun contrôle (comportement 149). |

Ordre des contrôles : identité, forme de la demande, bornes du délai, rejeu
(`envelope_mismatch`, `request_expired`), pause (`referent_paused`, ou
`control_state_unavailable` si l'état de pause est illisible), droits, `task_limit`,
`retention_saturated`, lignée du parent, délai de l'enfant.

`task_limit` reste pour 128 tâches actives, ou 16 enfants actifs par instance.
L'historique cumulé ne le provoque plus.

### Reçus des refus définitifs

| Code conservé | Cause |
|---|---|
| `cwd_outside_parent_project` | Le dossier demandé sort du projet autorisé du parent. |
| `cwd_unavailable` | Le dossier demandé ne peut pas être résolu. |
| `model_unavailable` | Le modèle demandé est absent du catalogue autorisé. |
| `effort_unavailable` | L'effort demandé est absent du catalogue autorisé. |
| `agent_type_unknown` | Le type demandé est inconnu du registre. |

Le rejeu de la même clé avec les mêmes arguments rend le premier refus, même si
le dossier ou le catalogue a changé. Une autre enveloppe rend `envelope_mismatch`.
Une tâche déjà admise prime sur un reçu de refus. L'entretien retire les reçus
âgés de plus de 30 jours ; un reçu reste présent à 30 jours exactement.

La pause, la saturation, un défaut d'identité ou de droits ne sont pas enregistrés
comme refus définitifs. Le registre conserve seulement `agent_type_unknown`,
jamais son texte dynamique. Ne pas changer automatiquement de clé après une panne
de transport ou une issue inconnue.

## Pause du référent - contrat152

Pendant la pause, une nouvelle clé reçoit `referent_paused`. Rejouer une clé déjà
admise rend la tâche existante. Un reçu de refus définitif garde sa réponse.
La lecture du catalogue, la lecture de statut et les attentes restent disponibles.
Une admission refusée seulement pour la pause peut être rejouée après sa levée.

Une tâche `queued`, `starting`, `mission_pending` ou `working` garde son état
et rend `suspended: true` dans sa vue courante. Lineage garde ses statuts existants.
Bridget ne lance pas un enfant retenu en file et ne remet pas une nouvelle mission.
Une interruption due à la pause ne fait pas échouer la tâche.

Le délai métier de mission et le suivi de sa demande excluent les pauses depuis
leur admission durable. Une pause avant l'envoi ne retire pas du temps au suivi.
Ce calcul survit à un redémarrage, même avant le premier passage du moteur.

À la levée, une exécution encore `interrupting` attend de devenir `interrupted`.
La reprise garde le message et la mission d'origine, puis suit leur dernière
exécution. La seule levée de pause ne consomme pas le compteur de reprises après panne.

Un lancement déjà soumis continue pendant la pause. Son délai de 300 secondes
continue aussi ; il peut donc expirer. Son enveloppe reste identique sur rejeu.
Un lancement retenu avant sa première soumission reçoit sa date d'émission à la levée.

Les résultats et avis d'échec déjà acquis peuvent encore être remis. Le nettoyage
et l'annulation restent possibles. Annuler pendant la pause empêche la mission
de reprendre à la levée.

Ces comportements demandent un daemon chargé en version152. Une installation de
fichiers seule ne prouve pas l'activation. Un agent ne redémarre pas le daemon
ou le fournisseur pour obtenir ce comportement.

## Annulation vérifiée avant les arrêts

`bridget_task_cancel` demande l'annulation de la tâche et de ses descendants.
Bridget vérifie d'abord que tous les membres sont gérés et arrêtables.
Si un membre ne l'est pas, aucun arrêt n'est exécuté et aucun descendant n'est
marqué pour annulation. La racine reste `cancelling` avec
`native_cancel_unverifiable:<enfant>`. Le contrôle sera refait depuis cette racine.

Après un contrôle complet, les descendants sont arrêtés avant le parent.
Chaque arrêt confirmé est conservé. Un nouvel essai ou une reprise après panne
ne rejoue que les arrêts sans confirmation durable.
Un arrêt peut échouer après le contrôle initial ; les confirmations déjà acquises
restent conservées et la racine reste `cancelling`.
Une erreur ou un résultat terminal déjà acquis reste conservé pendant le nettoyage.

| Erreur de reprise ou d'annulation | Lecture |
|---|---|
| `native_resume_exhausted` | Deux reprises après panne ont déjà été décidées. |
| `mission_reply_timeout` | Le délai métier hors pause est dépassé. |
| `unreachable` | Les conditions de reprise ne sont pas réunies. |
| `native_restart_identity_mismatch` | L'identité native ne peut pas être réconciliée depuis les faits attestés. |
| `native_cancel_unverifiable:<enfant>` | Annulation bloquée ; racine `cancelling`. Au précontrôle refusé, aucun arrêt. Après un échec d'arrêt, les confirmations précédentes restent conservées. |

## Rétention des tâches

Bridget garde au plus 4096 tâches. Il purge par arbre : une tâche sans parent et tous ses
descendants. L'entretien horaire purge les arbres finis depuis plus de 7 jours, 128 au
plus par passage. Si 4096 tâches sont conservées, les arbres purgeables les plus anciens
partent d'abord, même avant 7 jours. L'entretien le fait dans le même quota de 128 arbres
par passage, partagé avec la purge d'âge. Une nouvelle délégation le fait aussi : elle
retire seulement les arbres nécessaires pour repasser sous 4096, sans limite de 128.

Un arbre n'est jamais purgé dans ces cas :

- une de ses tâches est active ou son nettoyage n'est pas fini ;
- une garde reste posée ;
- un résultat ou un avis d'échec n'a pas été accusé par le destinataire ;
- un résultat d'une ronde passée n'a pas encore son accusé de remise ;
- un de ses sous-agents est connecté, routé, en cours de lancement, en cours de
  décommission ou désiré `Running`.

Avant la purge, chaque sous-agent est retiré de la flotte. Une remise indéterminée n'a
pas d'accusé : elle bloque donc son arbre. Si ces arbres remplissent la borne, la
délégation est refusée avec `retention_saturated`.

`bridget_task_ack` déclare la lecture du parent. Il ne remplace pas l'accusé
de remise du message et ne rend pas un arbre purgeable. Une réponse authentifiée
à une ancienne mission est absorbée sans modifier la tâche ni réveiller le parent.

Après une purge, `bridget_task_status` sur cette tâche rend le refus existant de tâche
inconnue (`task_unavailable`). La vue Lineage fait une lecture complète sans tâche
fantôme. Le rejeu de la clé rend `request_expired` pendant 30 jours. La clé redevient
libre au passage d'entretien qui suit ces 30 jours (1 h au plus de décalage).

## Ce qui ne change pas

- Le lancement ordinaire (`bridget spawn`), ses postures et ses protections du
  terminal humain ne changent pas. Ce guide ne remplace pas leur tutoriel.
- `bridget delegate-grant` reste une commande humaine de terminal.


### Résolution du projet distant (172)

Pour `bridget_auto_delegate`, `project_id` est facultatif. Quand il manque,
le maître retrouve une correspondance unique pour la machine, l'hôte d'origine
attesté et le dossier source. Il conserve l'identifiant résolu dans le reçu.
Le champ `project_id` désigne la clé de correspondance de Bridget. Pour lier la
mission à un lot Kairn, renseigner l’identifiant Kairn dans `roadmap_ref.project_id`
et l’identifiant du lot dans `roadmap_ref.item_id`.
Un identifiant explicite reste strict. Les refus `project_mapping_unknown`,
`project_mapping_ambiguous` et `project_mapping_mismatch` signalent une préparation
absente, ambiguë ou incohérente. Aucun projet distant nouveau n'est créé par cette
résolution. Les contrôles Git, de droits et de disponibilité restent appliqués.


### Préparation automatique du projet distant (172)

Le maître résout le projet depuis le dossier attesté du parent. Un identifiant
project_id omis ne bloque plus une correspondance connue. Un identifiant fourni
reste strict. Sur une fédération SSH installée, un dépôt Git absent est préparé
automatiquement au commit expected_base_commit, même si ce commit n'est pas
publié sur un hébergeur. Le transport réutilise les clés locales sans les copier.
Les correspondances sont publiées après préparation, relues à chaud et figées
dans l'admission. Le worker garde ses contrôles habituels avant lancement.

Il requiert Python 3 et Git sur les deux
machines, et une fédération SSH installée valide. Les échecs project_preparation_*
nomment la préparation ; ils ne deviennent pas une panne de modèle générique.
Un rejeu reprend les mêmes chemins. Les fichiers distants existants ne sont
jamais écrasés par le transfert ; le worker contrôle l'actualisation du checkout.
Comme un worktree l’adaptateur de bureau, le code transféré est celui du commit demandé.

[Détail du contrat de l’adaptateur](adapters/t3.md#note-48).


### Délai de préparation distante (172)
L'admission automatique V2 dispose d'un budget client de 600 secondes pour la
préparation Git et SSH. Les autres lectures conservent leur budget court.
Le worker annonce ReleaseLeaseV2 seulement à un maître compatible. Après Ready,
la libération reste bornée à 60 secondes avec cette capacité, à 5 secondes pour
un worker ancien. Chaque revalidation des droits demeure obligatoire.
L'adaptateur l’adaptateur de bureau tolère 10 secondes par requête HTTP d'attestation. Cela ne crée
aucune dépendance l’adaptateur de bureau pour les parents natifs Bridget.

[Détail du contrat de l’adaptateur](adapters/t3.md#note-49).

### Comprendre un refus de candidat

Consultez d'abord le sort de la demande dans detail.admission. La vue detail.probe_checks donne une vérification et une décision humaine pour chaque motif fermé distinct. Elle se limite aux candidats de cette admission. Les autres travaux autorisés suivent leur propre état.

Le motif reçu reste dans detail.reasons ; underlying_cause=unobserved signifie que sa cause plus précise n'a pas été conservée. Un refus de capacité ne prouve pas un programme absent ou un abonnement incorrect. Comparez les déclarations et les capacités réellement négociées sur la même cible. Un refus worker ResourceLimit ne précise pas la borne atteinte ; seul le motif candidat resource_limit établit une file pleine lors de la sonde, sans preuve de son état actuel.

Traitez tous les motifs avant un éventuel rejeu. La file revenue au repos ne résout pas un dossier modifié ou une garde active. Conservez clé, enveloppe et toute tâche connue. Sans état not_recorded, correction de tous les motifs et fin des appels concurrents, ne rejouez pas cette admission. Un refus durable reste clos. Aucun nettoyage, changement de cible ou nouvelle mission n'est lancé par ce guidage.

### Plafond de worktrees

Un refus candidat `code: workspace_limit` indique que Bridget atteint sa limite
de 128 worktrees Git enregistrés sous le dossier `.worktrees` du checkout cible.
Les worktrees conservés et imbriqués comptent aussi. Ce diagnostic ne signifie
ni disque plein ni modifications non commitées dans le dépôt applicatif.

Le refus expose `message` et `recovery` dans `detail.reasons[]`. Examiner les missions terminées et
conserver leurs résultats avant de retirer les anciens worktrees inutilisés.
Ne pas supprimer de travail actif ni changer la clé, la base ou le fournisseur
pour contourner le contrôle. Après nettoyage vérifié, rejouer la même enveloppe :
l’admission est réévaluée. Aucun nettoyage ni rejeu automatique. Les anciens
pairs conservent le refus générique `workspace_unavailable`.

#### Routine de nettoyage

Prévoir le nettoyage avant que le projet atteigne 96 worktrees. Le propriétaire
clôture d’abord la tâche terminée, puis intègre ou conserve ses commits. Archiver
les résultats et les preuves, y compris les fichiers ignorés : un état Git propre
ne suffit pas. Relire l’activité et l’état Git juste avant chaque retrait.
Utiliser `git worktree remove` sans `--force` et conserver la branche. Garder les
worktrees actifs, modifiés, verrouillés ou non intégrés, ainsi que les parents
qui contiennent d’autres worktrees. C’est une routine opérateur ; Bridget
n’installe aucune suppression périodique.

### Confirmation de démarrage distant (174)

Un refus `remote_start_failed:remote_release:WorkerUnavailable` ne prouve pas
que la mission n’a pas démarré. Consultez le statut et le résultat de la même
tâche. Ne l’annulez pas et ne créez pas de remplacement sur ce seul motif.
Le message distingue l’issue inconnue, la tentative d’envoi, le résultat
disponible et le nettoyage encore attendu ou terminé. Le code de transport initial est conservé ;
il ne remplace pas un résultat reçu ensuite.

### Échec du contrôle Git source

`workspace_base_preflight_failed` signale un échec du contrôle source en mode
shared ou sans mode explicite. Ses champs `detail.message` et `detail.recovery`
expliquent la distinction source/destination sans publier les erreurs système
ou Git brutes. Sur la machine du parent, vérifier que `cwd` existe et est lisible,
puis y exécuter `git rev-parse --show-toplevel` et `git rev-parse HEAD`. Un contrôle
SSH réussi sur la destination ne valide pas cette source. Corriger le chemin ou
l’accès Git en cas d’échec. En shared, le HEAD source doit égaler
`expected_base_commit`. Conserver un mode shared imposé ; ne pas déplacer un
checkout actif ni substituer un autre SHA pour passer le contrôle. Une revue
en worktree autorisée peut figer le SHA exact dans les deux champs de base.

Ce refus technique ne clôt pas une admission en cours et ne prouve pas l’absence
de tâche. Suivre toute tâche connue. Un rejeu strict garde la même clé et tous
les paramètres ; `admission_pending` signifie que la demande reste en attente.
Avant une nouvelle clé avec des paramètres corrigés, confirmer qu’aucune tâche
et aucune admission en cours ne subsistent pour l’ancienne demande. Ne pas créer
de nouvelle demande tant que son sort reste inconnu.

Pour `workspace_preflight_technical`, `detail.message` et `detail.recovery` indiquent les vérifications utiles. Le champ `cwd` désigne le dossier source sur la machine du parent appelant, pas le dossier de destination. Vérifier le dossier, l’accès Git et la référence demandée. Réconcilier la demande existante avant tout nouvel essai ; une erreur technique ne prouve pas l’absence de tâche. La réponse ne publie pas l’erreur Git brute.
Les causes connues de branche existante et de plafond atteint gardent leur propre conseil de reprise, sans changer le code d’erreur externe.


### Commit source absent ou différent

`workspace_base_unavailable` signifie que Bridget ne peut pas résoudre la base
demandée. Vérifier Git et le commit exact dans `cwd`, sur la **machine du parent**.
Sa présence sur la destination seule ne suffit pas. S’il manque à la source,
identifier le dépôt distant configuré et la branche qui le contient, puis
récupérer cette branche avec `git fetch` dans le dépôt source. Revérifier le SHA
exact. Ne pas faire de reset, avancer la branche de travail par pull ou changer
`expected_base_commit` pour contourner le refus.

`expected_base_commit_mismatch` signifie que la base résolue diffère du commit
attendu. Pour une revue figée en worktree, donner le même SHA complet à
`workspace.base_ref` et `expected_base_commit`. Une avance de `main` ne change
alors pas la base demandée. Le mode shared contrôle en revanche le HEAD source.

Suivre toute tâche existante avec `bridget_task_status`. Si aucune n’est connue,
après correction de la source, faire au plus un rejeu strict avec la même clé et
tous les mêmes paramètres. Il relit le sort existant ou retente l’admission ; il
ne rouvre pas un refus enregistré. Après confirmation du refus durable et de
l’absence de tâche, utiliser une nouvelle clé après correction. Des paramètres
modifiés exigent aussi une nouvelle clé, après confirmation que la précédente
n’a créé aucune tâche. Un refus répété seul ne prouve ni sa persistance ni
l’absence de tâche. Arrêter les essais si le sort reste inconnu. Ces refus
ne désignent pas le plafond des worktrees. Bridget ne fait aucun fetch réseau et
ne choisit pas une autre base à la place du parent.

### Cycle de vie et capacité des worktrees

Une fin de ronde ne clôture pas la tâche et ne retire pas son worktree. Si une
nouvelle ronde est nécessaire, continuer la tâche existante. Quand le travail est
terminé, lire et acquitter le résultat, clôturer cette même tâche puis examiner
le travail conservé.

Le statut ajoute `workspace.retention`, avec `code`, `message` et `recovery`.
Ces champs décrivent la tâche et son rapport Git enregistré. Ils ne constituent
ni une inspection fraîche des fichiers ni une autorisation de retrait.

| Code | Signification |
|---|---|
| `task_active` | La tâche travaille encore ou peut continuer. |
| `stop_unconfirmed` | Le nettoyage des processus n'est pas confirmé. |
| `report_unavailable` | Les faits Git enregistrés sont absents ou incomplets. |
| `changes_present` | Le rapport contient des modifications non commitées. |
| `branch_changed` | La tête rapportée n'est plus sur la branche attendue. |
| `commits_to_review` | Des commits dépassent la base ; leur intégration reste à vérifier. |
| `review_required` | Vérifier fichiers actuels, preuves ignorées, intégration et autres usages. |

Un rapport propre, un acquittement ou zéro commit n'autorise jamais une
suppression. Des fichiers ignorés par Git, d'autres fils et des changements
postérieurs peuvent encore nécessiter la conservation.

Depuis le checkout des sources Bridget, inspecter un dépôt choisi sans retrait :

```sh
python3 scripts/build.py worktrees --repo /chemin/absolu/du/projet --base-ref main
python3 scripts/build.py worktrees --repo /chemin/absolu/du/projet --base-ref main --json
```

Le rapport sépare le registre Git entier des worktrees sous le dossier
`.worktrees` du cwd choisi. Seul ce second compte décrit la capacité présentée
ici. L'avertissement commence à 96 et le plafond reste 128. Ce compte comprend
les inscriptions Git, pas les réservations de création en cours ni les dossiers
conservés sans inscription ; l'admission peut donc observer un total supérieur.
Exécuter la lecture sur la machine cible pour sa capacité. Une observation
indisponible ne signifie pas zéro.

Un `candidat_a_examiner` reste à confronter aux tâches et aux fils, puis à une inspection
fraîche avant retrait. Conserver les espaces actifs, modifiés, contenant des
fichiers ignorés, verrouillés, imbriqués ou non intégrés. Un inventaire incomplet
des processus protège les candidats. Après archivage des preuves, utiliser le
retrait Git normal sans `--force` et garder la branche. La lecture n'installe
aucun nettoyage périodique et ne modifie pas l'admission.

Choisir explicitement `{"strategy":"shared"}` quand la mission peut lire le
checkout sélectionné à la base attendue sans isolation. Choisir
`{"strategy":"worktree"}` pour isoler des modifications ou utiliser un checkout
distinct. Un refus n'autorise pas à changer de stratégie ou de SHA source.
Les chemins existants restent inchangés, y compris les worktrees imbriqués.

#### Observation bornée des processus (176)

Chaque inventaire partage un budget de commandes de 30 secondes. Les captures sont limitées à 8 Mio pour les processus et à 1 Mio par commande Git. Un registre qui dépasse 4 096 entrées est déclaré indisponible, jamais présenté comme un compte plus petit. Les entrées non examinées avant l'échéance restent protégées par `lecture_inconnue`. L'objet JSON `observation` indique les limites, le temps, les appels Git et les contrôles incomplets. Ce sont des limites de commandes et de capture, pas un quota mémoire système. Les opérations de fichiers et le rendu final peuvent ajouter du temps au budget des commandes.

Sur Linux, la lecture utilise l'autorisation non interactive existante pour `sudo -n -- /usr/bin/lsof`. Elle ne change aucun droit et ne demande aucun mot de passe. Sans cet accès, l'observation reste inconnue. Sur macOS, elle utilise l'accès local existant à `lsof`. Les deux parcours refusent les accès incomplets et les formats inconnus. Le processus appelant fait partie de l'observation.

Un avertissement de montage Linux exige une seconde lecture bornée. Tout fichier sur un montage exempté, format inconnu ou annotation d'exemption bloque encore le retrait. Un alias de montage qui recouvre la portée, un montage interne, une portée montée de façon ambiguë ou une table de montages modifiée bloque aussi le retrait. Un périphérique différent ne prouve jamais, à lui seul, qu'un montage ne peut pas exposer un fichier du projet.

Les faits Git sur la base et les commits sont réutilisés dans un seul passage. L'état de chaque worktree reste lu séparément, fichiers ignorés et non suivis compris. Cette lecture ne prouve ni propriété, ni clôture de tâche, ni verrou exclusif des fichiers. Après dépassement, le script demande TERM pour son propre groupe de commande et signale un arrêt non confirmé si nécessaire. Il n'envoie jamais KILL.

Le nettoyeur de cache exclut seulement son propre descripteur `.cargo-lock`, pendant qu'il détient ce verrou. Les autres fichiers et processus restent visibles. Une portée contenant un caractère non ASCII ou non imprimable, une barre oblique inverse ou un accent circonflexe est déclarée inconnue, car lsof peut échapper son nom. L'observation reste un instantané : un processus peut ouvrir un fichier après le contrôle.

### Vérification de remise enfant indisponible

Un refus `permission_source_unavailable` ou `delivery_check_unavailable` indique que Bridget ne peut pas vérifier les droits de remise. Il ne prouve pas une révocation. Aucune réponse positive n’a été remise. Consultez la tâche existante avec `bridget_task_status`, rétablissez la source de droits ou la configuration concernée, puis répondez seulement à une demande encore ouverte. Ne créez pas de tâche de remplacement et n’élargissez pas les droits. `provider_quota_exhausted` reste un refus distinct de quota.

Une décision `answered_by_parent` ne prouve pas la remise. Lisez séparément `recent_requests[].delivery_state`. Si un contrôle ultérieur invalide la réponse, `delivery_state` vaut `void` et `delivery_error` donne un code de diagnostic fermé. La décision enregistrée reste inchangée. Le code générique `delivery_invalidated` masque les détails privés du fournisseur. Ne répétez pas une demande déjà répondue et ne créez pas de tâche de remplacement.

### Sort de l’admission inclus dans le refus

Les refus d’admission automatique V2 contiennent `detail.admission` lorsque la demande atteint le gestionnaire d’admission. Ce champ fournit `request_id`, `state`, `task_id` (ou null), `observed_at` (secondes Unix) et `recovery`. Il décrit les enregistrements du propriétaire courant ; il ne réserve rien. Lire ce sort avec la cause du refus.

- `not_recorded` : aucune tâche, admission en cours, refus enregistré ou clé expirée trouvé. Bridget fournit la confirmation ; inutile de la demander au mainteneur. Corriger la cause puis rejouer avec la même clé et les mêmes paramètres. Pour modifier les paramètres, attendre la fin de tout appel déjà envoyé avec cette clé avant une nouvelle clé : un appel concurrent peut encore enregistrer une admission. Ne pas changer `expected_base_commit` sans autorisation.
- `pending` : l’admission existante peut encore créer une tâche. Conserver la clé et les paramètres ; ne pas créer une autre demande.
- `admitted` : suivre le `task_id` fourni.
- `refused` : un refus terminal sans tâche est enregistré. Un rejeu identique ne le rouvre pas ; une nouvelle clé exige une correction autorisée.
- `envelope_mismatch` : la clé appartient à un autre corps de demande. Le nouveau corps n’est pas admis ; relire le sort avec l’enveloppe d’origine.
- `expired` : l’ancien enregistrement a expiré. Cela ne prouve pas qu’aucun travail n’a eu lieu.
- `unknown` : l’identité, le stockage ou l’ancien enregistrement ne permet pas d’établir le sort. Conserver la clé et les paramètres ; ne pas conclure à une absence.

Cette observation ne couvre pas un appel concurrent envoyé ensuite. Une coupure avant réponse du daemon ou un refus précoce d’attestation peut ne pas fournir ce champ ; son absence ne prouve pas l’absence de travail. Aucun rejeu, aucune annulation et aucun changement de droits automatique n’est ajouté.

Un rejeu explicite V2 peut reprendre une admission `chosen` interrompue après sa décision, dans la même époque du coordinateur. Il conserve l'enveloppe et le choix enregistrés, puis relit la source Git, les droits et la cible. Une préparation déjà en cours pour le même propriétaire et la même clé rend `admission_pending`. Les états `pending` et `decision_started` ne déclenchent pas de nouvelle décision au rejeu. Une tâche déjà admise et un refus durable restent inchangés. La garde de maintenance reste fermée tant que l'admission n'est pas soldée.

Le choix validé est enregistré avant la sonde de revalidation, sous l’état `chosen`. Un refus temporaire de cette sonde ne relance pas le décideur et ne perd pas l’effort choisi. Après correction de la cause, un rejeu strict reprend seulement ce choix ; la source, les droits et la cible doivent encore être acceptés avant création de tâche. Si le refus devient durable, le reçu passe à `refused` et une même clé ne le rouvre pas. Un ancien reçu déjà bloqué en `decision_started` n’est pas réparé par cette lecture : demander au responsable la vérification du reçu et du binaire chargé, sans modifier le store ni forcer un redémarrage.


## Diagnostic local du worker (188)

La commande `bridget worker diagnose` réutilise les lectures du contrôle des droits effectué par le worker. Elle peut s’exécuter depuis un candidat vérifié sans redémarrer un service. Elle ne crée ni worker, fournisseur, slot ou tâche ; elle ne remet pas une mission. L’état du maître reste distinct.

Fournir les sept options du worker installé (`--machine-id`, `--worker-id`, `--provisioning-revision`, `--credential-file`, `--state-root`, `--registry-file`, `--master-socket`) puis le tuple admis complet (`--command-id`, `--task-id`, `--instance-id`, `--generation`). Exécuter sous le propriétaire des fichiers privés, dans le même environnement que le worker. Ne pas afficher ses variables ou son credential. Le plafond CLI des agents délégués reste appliqué.

La sortie `scope: local_read_only_recheck`, `authoritative: false` contient `check`, `stage`, `reason`, `cause` fermée, `recovery` et `human_action`. Une réussite locale ne vaut ni attestation du worker vivant ni remise métier. Un environnement différent peut changer le verdict. Un fichier modifié pendant la lecture rend `diagnostic_observation_changed` : attendre la fin de l’écriture observée puis relire le même tuple. Un reçu absent reste inconnu ; il ne prouve pas une fin de processus. Conserver la tâche, la clé de requête d’origine et tous ses fichiers. La réparation native ou une décision du responsable reste nécessaire si la source de refus ne peut pas être rétablie dans le périmètre autorisé.

Le lecteur local sans principal est réservé à l’observation sous l’UID propriétaire : aucun marqueur de filiation déléguée ni sélecteur d’identité explicite ne doit être présent. Une configuration de namespace invalide ou une identité ambiguë refuse avant les fichiers worker. Le registre lu est borné à 16 Mio.

Le diagnostic188 est limité à Linux et à un worker vivant. Il lie les options au détenteur noyau du verrou du store et à sa naissance, puis observe son environnement source en mémoire. Il ne modifie pas l’environnement du lecteur et ne reprend aucune identité. Le résultat reste une lecture locale non autoritative, distincte de la remise de mission. Un registre ambigu, une filiation déléguée ou une observation instable ferment la commande.

Le PATH du lecteur doit aussi égaler celui du worker vérifié : le contrôleur Git historique utilise les outils du processus lecteur. Une différence rend diagnostic_tool_environment_mismatch avant le contrôle métier. Seul ce réglage d’outils peut être repris explicitement ; ne copier aucune variable d’identité ni secret.

Un refus `resource_saturated` expose les mesures et seuils réellement évalués dans `detail.capacity`, si cette preuve a été conservée. Elle décrit l’instant du refus, jamais la capacité actuelle. Le code durable reste inchangé ; la preuve est ajoutée atomiquement au reçu et ne remplace pas le snapshot initial. Un ancien refus sans preuve annonce cette absence. Vérifier le refus durable sans tâche et une capacité fraîche sur la même machine avant une nouvelle clé ; aucune tâche d’autrui ne doit être arrêtée pour libérer la capacité. Le refus d’attestation du précontrôle MCP indique `stage: caller_scope` : l’opération métier n’a pas été envoyée par cet appel. Une vérification non établie reste `unknown`, sans contexte de tâche avant autorisation.

Le motif `kind:candidate/code:resource_limit` indique une capacité de contrôle indisponible. Ce code seul ne distingue pas une file pleine d’un délai de sonde épuisé. `detail.probe_capacity` conserve ce fait historique et laisse l’état actuel inconnu. Il ne prouve ni manque de mémoire/disque ni défaut d’authentification. Le motif `kind:worker/code:resource_limit` reste distinct. Pour une admission `not_recorded`, confirmer la fin de tout appel concurrent et le retour de capacité, puis rejouer uniquement la même clé et enveloppe après résolution des autres motifs. Une admission `pending` conserve son reçu et sa clé. Aucun redémarrage, annulation d’autrui ou autre cible implicite.


## Dernier refus observé côté maître (190)

Pour une tâche distante `mission_pending` dont la mission n’est pas encore remise, le statut propriétaire autorisé peut contenir `detail.dispatch_refusal`. Ce champ conserve le dernier refus réellement observé par les contrôles de remise existants. Il indique son étape, son code fermé, l’heure d’observation et une action de résolution. Quand le worker a répondu, les faits joints indiquent sa phase, sa préparation native et la présence ou la concordance des preuves attendues. Les valeurs de droits, les secrets et les messages métier ne sont pas exposés.

`scope: last_observed_master_refusal` et `authorizes_dispatch: false` sont explicites : ce fait historique n’autorise aucune remise et ne décrit pas nécessairement l’état actuel. Le cache est volatil, limité à128 tâches et lié au propriétaire, à l’instance enfant, à la mission, à la ronde et au placement. Après redémarrage, éviction ou changement de ces identités, `state: unobserved_since_start` annonce l’absence de fait corrélé. Cette absence ne prouve ni succès ni échec. Aucun nouveau contrôle réseau n’est ajouté par la lecture du statut.

L’erreur initiale de démarrage reste conservée selon son contrat existant. Le diagnostic ne modifie ni tâche, reçu, slot, garde, droits ou choix de moteur. Une trace technique fermée `bridget_dispatch_refusal190` est émise quand le refus observé change, même si les avertissements du journal ne sont pas activés. Elle ne remplace pas le statut propriétaire et n’est pas une autorité de réparation.

Conserver la tâche, sa clé et ses fichiers. Corriger seulement la source refusée dans le périmètre autorisé. Si cette source ne peut pas être rétablie, demander au responsable ou à l’utilisateur la décision précise sur les droits, la capacité ou la maintenance concernée. Ne pas créer de mission de remplacement, annuler un autre travail ou forcer une garde pour obtenir un diagnostic.


## Préparation et stockage (191)

`project_preparation_disk_full` indique un errno ENOSPC réellement observé pendant une E/S de préparation ; `project_preparation_disk_quota` indique EDQUOT. Ce sont des faits sur le stockage à cet instant, pas sur le compte fournisseur ou la capacité actuelle. `project_preparation_failed` conserve une cause précise inconnue. Le statut garde le code et donne les vérifications des volumes, inodes et quotas de stockage de la source et de la cible. Aucun stderr libre ou chemin privé n’est copié dans le refus.

Identifier les propriétaires et l’état des fichiers avant archivage ou retrait. Ne jamais déplacer un dossier de travail vivant. Une demande `not_recorded` peut être rejouée strictement, après correction et exclusion d’un appel concurrent ; une admission connue ou inconnue reste liée à sa clé. Une décision du propriétaire ou de l’utilisateur est nécessaire quand les fichiers ou le stockage dépassent le mandat de l’agent.

L’erreur `stdout Codex fermé pendant le tour` reste inchangée. Son guidage demande le stderr corrélé à la commande, à l’instance et à la génération, puis le stockage des journaux et du temporaire. Sans preuve, la cause reste inconnue. Un échec ne prouve pas l’arrêt : attendre le nettoyage natif et le rapport du dossier, conserver les sorties, puis seulement une nouvelle tâche de suite autorisée. Ni `bridget_task_continue` ni le rejeu de la clé initiale ne reprennent une tâche `failed`.

Le statut propriétaire complet ajoute `detail.provider_failure` : tâche, clé d’admission, enfant, machine, instance et, si le canon et le lien natif concordent, commande et génération. `command_identity_confirmed:false` laisse ces deux derniers champs inconnus ; aucun ancien slot ne les remplace. Transmettre cette référence au responsable pour retrouver le reçu natif puis le stderr exact. La vue résumée et un autre propriétaire ne reçoivent pas cette référence. Aucun contenu de stderr, secret ou chemin privé n’est publié. La cause générique de préparation est `unobserved`, distincte de l’état d’admission `not_recorded`.

La preuve distante de remise attend au plus30secondes pour son `Reconcile` (192). Le worker peut effectuer plusieurs lectures Git, chacune bornée à10secondes. L’ancien délai maître de5secondes pouvait expirer pendant une lecture encore admise ; une nouvelle vérification pouvait alors rejoindre la file tandis que l’ancienne continuait. Le créneau asynchrone unique et la rotation des tâches restent inchangés. Ce délai ne change ni capacité de file, permis, droits, identité, époque, critère de remise ou compteur de mission. Aucune réponse hors identité n’est admise et un digest différent reste un refus. Au-delà de30secondes, l’issue reste non confirmée ; ce changement ne garantit ni réussite ni absence de toute saturation. Il ne relance aucune demande métier refusée.

Un worker silencieux peut retenir ce créneau jusqu’à30secondes et retarder les autres preuves qui partagent ce créneau ; le tick reste non bloquant et l’ordre de rotation est conservé. Le passage à la preuve suivante attend la libération du créneau.

Une vérification distante calcule un seul rapport Git frais pour contrôler le workspace et construire sa réponse (193). Le reçu de préparation et l’ancre Git restent vérifiés. Un refus des droits ne devient jamais une preuve autorisant la remise ; le rapport technique disponible reste consultable. Aucun rapport n’est réutilisé entre deux appels. Ce changement réduit les lectures redondantes ; il ne garantit pas l’absence de saturation et ne change ni la file de huit entrées ni les critères d’admission.

## Démarrage refusé avant remise de mission

`remote_start_failed:remote_start:ResourceLimit` ne prouve ni un manque de mémoire, ni un disque plein, ni un quota du fournisseur. Sur les versions qui attestent la capacité `worker_start_recovery_v1`, Bridget distingue la file technique, le stockage de commandes et les métadonnées lorsque ce fait a été observé. Un ancien refus sans cette preuve garde une cause inconnue.

Conservez la tâche, la clé et les paramètres. Suivez le parcours de reprise rendu par Bridget. Quand il est disponible et autorisé, le rejeu strict de l’admission reprend la même tâche après vérification des droits actuels et clôture durable de l’ancienne commande avant naissance. Il ne crée ni nouvelle mission ni nouvelle ronde, et conserve le dossier. Une commande déjà enregistrée ou d’issue incertaine interdit cette reprise.

Un ancien maître ou worker peut exiger une mise à jour avant cette opération. Ne remplacez pas la mission et ne changez ni moteur, ni cible, ni droits pour contourner ce refus. Si la preuve ou l’activation manque, demandez au responsable l’opération native précise et son prérequis humain. La disponibilité de sources corrigées ne prouve pas le chargement du binaire.

### Refus après changement de cible (199)

`routing_connection_changed` conserve son code public. `detail.stage` nomme le contrôle et `detail.changes` liste uniquement les catégories constatées : définition, droits, époque de connexion du worker, mapping, projet ou contrat d’exécution. `detail.checks` donne les vérifications correspondantes. Aucun contenu de configuration, chemin privé ou empreinte n’est exposé. Le diagnostic fermé et borné est conservé avec le refus durable ; le rejeu restitue la première cause enregistrée sans nouvelle sonde ni tâche.

Un ancien refus sans ce détail rend `stage=unobserved` et une liste vide. Il faut alors faire comparer les faits par le responsable Bridget ; ni panne réseau, ni compte révoqué, ni changement de droits ne sont établis par le code seul. Une réattestation du parent ne rouvre pas un refus durable.

Si seule l’époque du worker a changé, vérifier la disponibilité native de la même machine. Pour une définition, des droits ou un mapping modifiés, vérifier la configuration attendue avec son responsable ; ne pas élargir les permissions pour contourner le refus. Après confirmation d’un refus durable sans tâche et résolution ou validation explicite du changement constaté, une nouvelle clé demande une nouvelle admission. Une issue inconnue conserve sa clé et interdit un doublon. Aucun gel ou redémarrage n’est prescrit par ce refus.

### Paramètres du parcours automatique (200)

`bridget_auto_delegate` n’accepte pas `agent_type`. Omettre ce champ ; `engine` désigne le moteur (par exemple `codex`), `machine_id` la destination, et `connection_id` une connexion précise du catalogue seulement si elle est imposée. Les axes non imposés restent libres. `agent_type` appartient au parcours explicite distinct.

Le client refuse ce champ avant connexion et le maître conserve le code public `auto_admission_invalid` avec `detail.field=agent_type`. Une correction avec la même clé n’est permise qu’avant tout reçu, après vérification de l’absence de tâche et d’autre appel en vol. Si un reçu existe, conserver son canon et suivre son état ; ne jamais présenter une enveloppe modifiée comme un rejeu strict. Conserver le SHA exact et le workspace demandés.


Pour un lancement distant annulé sans reçu de commande, un maître et un worker
compatibles peuvent fermer la commande exacte avec `FenceUnstarted`, après un
`Cancel` refusé par `UnknownExecution`. La tâche doit être `cancelling`, sans
mission émise, avec commande, instance, génération, placement et échéance connus.
Seul `StartFenced` confirme la clôture durable contre un Start tardif ; aucun
fournisseur ne démarre. Une absence de reçu, une réponse perdue ou un ancien
worker laisse l’arrêt non confirmé. Lire `error_cause` et `error_recovery` et
conserver tâche, clé et sorties. Si `worker_start_recovery_v1` manque, demander
au responsable de qualifier et charger les binaires compatibles par la
maintenance admise. Ne pas forcer de redémarrage, modifier le stockage ou créer
une mission de remplacement.

La reprise d’un Start refusé pour capacité conserve l’effort décidé, même s’il
diffère de l’effort initial du profil. L’empreinte attendue reste celle de
l’exécution admise et le worker la revalide avant Start/Release. Un refus
`routing_connection_changed` à `detail.stage=start_recovery` nomme uniquement
les catégories divergentes. Il conserve la tâche admise : après correction
ou validation du changement, rejouer strictement sa même clé et son enveloppe,
sans nouvelle mission ni modification des reçus.

## Saturation du modèle pendant un tour (204)

Le code terminal Codex: failed:cause=server_overloaded conserve une saturation du modèle attestée par le fournisseur. Il ne décrit ni la file technique Bridget, ni le disque, ni un quota de compte. Le travail partiel est conservé. Une tâche failed ne reprend ni par Continue ni par rejeu de sa clé initiale. Préservez les fichiers, attendez la confirmation native d’arrêt et le rapport du dossier, puis clôturez la garde propriétaire. Une suite autorisée utilise une nouvelle clé et une passation du travail restant après retour de capacité. Aucun changement automatique de modèle, moteur, compte ou droits. Si la saturation persiste, demandez à l’utilisateur s’il veut attendre ou autoriser une autre contrainte de modèle. Les anciens terminal Codex: failed restent de cause inconnue : demandez le diagnostic du même tour fournisseur ; ne déduisez pas la saturation du seul mot failed.

## Vérifications de démarrage et capacité technique (205)

Le maître conserve au plus une vérification de démarrage en cours par worker, avec la corrélation native existante. Un checkout Git long ne provoque plus une nouvelle vérification chaque seconde sur le même worker. Les autres machines restent suivies. Ce créneau n’est ni une mission ni une autorisation de Start ; son attente bornée ne prolonge aucun bail ou délai métier. La file conserve huit places. Un refus inbound_queue conserve sa signification historique et les mêmes prérequis de reprise de la tâche ; il peut encore provenir d’autres demandes concurrentes. Aucun rejeu de mission ni substitution ne résulte de cette régulation.

L’écriture de cette sonde garde le budget court de contrôle (1s). Seule la réponse dispose du budget couvrant le checkout ; le verrou du socket n’est pas détenu pendant cette attente. Les autres appels gardent leurs délais antérieurs.

### Refus de permissions pendant le lancement206

remote_start_failed:permission_changed conserve son code public. Le statut propriétaire rend detail.permission_change : étape, noms fermés des catégories divergentes et disponibilité de la preuve. Aucune valeur de droits ou de session n’est publiée. unobserved pour un ancien refus signifie que le détail n’a pas été conservé ; il ne prouve ni perte de droits ni panne de compte.

Conserver la tâche, sa clé et son dossier. Tant que l’arrêt, le nettoyage et le rapport du dossier ne sont pas confirmés, ne créer aucun remplacement. Une tâche failed ne repart ni par Continue ni par rejeu initial. Après clôture de la garde propriétaire et réattestation native de CE parent, une nouvelle admission autorisée utilise une nouvelle clé et la passation du travail restant. Si le refus revient dans le même tour fraîchement attesté, transmettre tâche, clé et diagnostic au responsable Bridget ; ne pas élargir les droits.

Le message distingue le refus de cette mission de l’état des autres chantiers. Il donne la prochaine action selon l’arrêt et la disponibilité du rapport. Les autres travaux autorisés suivent leur propre état ; ce refus seul ne demande pas une attente de maintenance globale. Ce conseil ne garantit pas la capacité ni l’admission d’une autre demande.

## Durée de mission et worktrees compacts (207)

bridget_auto_delegate accepte déjà reply_timeout, en secondes, de 60 à
86400 et sous la limite du parent. Le défaut est 3600 (1 h), même en posture
development. Pour une future mission longue, définir par exemple 14400 (4 h)
avant le premier appel. wait_timeout règle seulement l'attente de lecture ;
keep_alive_secs règle la garde après résultat. Aucun de ces champs ne prolonge
une mission déjà admise. Un rejeu conserve l'enveloppe exacte. Le statut expose
mission_reply_timeout_secs, la durée effective de la ronde.

Le responsable peut activer le profil natif compact-v1 avec le réglage Git
local bridget.worktreeProfile. Le dépôt doit déjà utiliser
extensions.worktreeConfig=true, après qualification de ses réglages Git.
Sans ce profil, les nouveaux worktrees gardent leur extraction complète.
Les worktrees et préparations existants ne sont jamais convertis.

Ce profil extrait les fichiers de moins de 128 Kio, les sources courantes et les
liens symboliques suivis dans Git. Les autres fichiers restent dans Git. Aucun
script du projet n'est exécuté et aucun lien vers des données partagées modifiables
n'est créé. La sélection et les réglages Git sont propres au nouveau worktree.
La carte native explique au responsable comment extraire un fichier manquant.
En lecture seule, consultez le contenu avec git show :chemin/du/fichier.
Si votre mandat autorise cette écriture, depuis la racine du worktree, rendez
disponible un fichier à la fois avec son chemin exact, sans motif ni dossier :

    git checkout-index --ignore-skip-worktree-bits -- chemin/du/fichier

Cette commande copie la version de l'index Git et refuse un chemin déjà présent.
Le refus d'un chemin déjà présent est normal, même si le fichier est identique.
Vérifiez sa nature et son contenu. N'ajoutez jamais --force. Conservez une modification, un lien ou un dossier
présent ; ne le supprimez pas pour contourner le refus.
Ne pas désactiver le profil pour recopier tout le dépôt. Les dépendances absentes
suivent la préparation habituelle du projet. Le gain dépend des fichiers du SHA
admis ; il ne garantit pas l'espace libre futur. Un rapport refuse un profil
altéré ou des drapeaux d'index qui pourraient cacher des modifications.
Les reçus natifs restent au format existant ; un ancien binaire ne vérifie pas
le manifeste compact. Conserver un binaire 207 pour les rapports et la clôture de
ces nouveaux dossiers.

## Réattestation avant démarrage et refus API (208)

Une nouvelle preuve du même fil peut renouveler le tour, la session technique et
sa révision. Après réattestation native, Bridget vérifie les mêmes droits exacts
que pour une continuation : identité fournisseur, pilote, dossier, modes et
politique complète. Un simple renouvellement technique ne ferme plus le Start.
Une preuve absente, un autre fil, une modification réelle ou une révocation
restent refusés. Les preuves native_wrapper restent strictes. Le snapshot et la
révision du permis worker admis ne sont pas réécrits.

api_error ne suffit pas à conclure à un quota, un compte invalide ou une durée
inadaptée. Le statut complet fournit detail.provider_failure pour lire seulement
le diagnostic du tour corrélé. Un programme fournisseur trop ancien peut refuser
un modèle ; sa mise à jour doit être décidée et qualifiée séparément. Une tâche
failed ou cancelled ne redémarre pas avec sa clé initiale. Préserver les fichiers
et confirmer l'arrêt et le dossier avant toute suite.


208 : après redémarrage du maître, une préparation distante admise mais non confirmée peut rester queued. Le statut expose admission_interruption/coordinator_restarted_before_prepared. Ce diagnostic est en lecture seule ; il ne prouve pas l’arrêt physique. Le propriétaire annule la tâche, vérifie sa clôture et le dossier éventuellement préparé avant toute nouvelle admission. Aucun rejeu automatique ni remplacement implicite.

### Refus de préparation distante : étape et cause

Après négociation native, le statut conserve detail.workspace_preparation avec
une étape et une cause fermées. Aucun stderr ni contenu de fichier n'est transmis.
Le code technique de l'erreur, la tâche et la clé restent conservés. Un ancien
refus sans cette preuve garde unknown : une mesure actuelle ne réécrit pas son histoire.

Le conseil indique d'abord la vérification utile sur la machine cible. Ce refus
concerne cette préparation ; les autres travaux autorisés suivent leur propre état.
Le propriétaire conserve les fichiers, annule la tâche puis vérifie sa clôture
et le dossier éventuel. Une nouvelle admission autorisée exige la correction de
la cause et une nouvelle clé. Le rejeu d'une tâche annulée ne la redémarre pas.

Si une correction dépasse les droits du responsable, le refus demande une décision ciblée de l’utilisateur sur la machine concernée, ou l’accès au diagnostic manquant. Il ne prescrit aucun arrêt global.

### SHA source et refus de périmètre

expected_base_commit est requis dans un dépôt Git, pour compilation et pour un
worktree. Seul un travail general/shared hors Git peut l'omettre. Fournir un SHA
source complet de40caractères ; en shared, il doit correspondre à HEAD source.
La source doit rester incluse dans le cwd attesté du parent. Un autre worktree
du même dépôt ou la racine Git ne donne pas automatiquement de droits supplémentaires.
Un refus origin_request_invalid historique ne suffit pas à conclure à une révocation.
Les références kind=file d'un brief exigent label, host et path absolu ;
bridget_handoff action=preview valide le format sans envoyer de mission.

Une erreur de forme ne donne pas le droit de modifier un reçu existant.
Le conseil distingue le cas not_recorded confirmé après fin de tous les appels
sans concurrence, du cas pending/admitted/refused qui conserve son canon.
Aucune ancienne mission d'issue inconnue ne doit être dupliquée pour tester un format.

### Refus de modèle expliqué au propriétaire

Un refus fournisseur de modèle reconnu donne directement sa cause, sa portée et la décision à demander à l’utilisateur dans le statut. L’agent conserve la tâche, sa clé et ses fichiers. Il ne change pas de compte, d’offre, de modèle ou de droits sans accord. Une connexion réussie ne prouve pas l’accès au modèle ; une réinstallation ou un nouveau login ne sont pas conseillés sans preuve correspondante. Les causes non reconnues et les anciens échecs restent inconnus.

Les options de flotte sont relues depuis le registre courant à chaque lecture. Un registre invalide rend le catalogue indisponible, sans réutiliser des options mémorisées. Cette lecture ne crée aucune tâche et ne vérifie pas l’accès fournisseur.

## Modèles annoncés par les serveurs (220)

`bridget_capabilities` conserve `fleet.options`, la politique déclarée. La nouvelle liste `fleet.connection_catalogues` indique séparément ce que le programme Codex a annoncé sur chaque serveur, la connexion, la date, l’âge et l’état. Un modèle annoncé hors du profil reste non admissible. L’admission, les droits, le choix humain de modèle et les tâches déjà admises ne changent pas.

Le worker est responsable de cette observation. Il utilise un processus neuf, avec son propre programme, son environnement configuré et l’identité Bridget. Il lit `account/read`, `model/list` paginé et à nouveau `account/read`. Il ne crée ni fil ni tour, ne lance aucun outil métier et n’effectue aucun login/logout. Le compte public est un nonce local opaque ; aucune adresse ou donnée d’authentification n’est publiée. L’accès payant reste `entitlement:unknown`. La date atteste une réponse du programme, **pas la fraîcheur du cache fournisseur ni l’accès effectif au prochain tour**.

Une seule sonde est autorisée par worker, hors de la file des missions. Son renouvellement vise 120 secondes par connexion, avec des contrôles séquentiels qui peuvent dépasser cet objectif en charge ou après échec, au démarrage, à la reconnexion, après un changement de configuration ou un signal non secret du fichier de connexion. Une observation expire après 180 secondes. Après échec, la prochaine sonde attend au moins 30 secondes. Un arrêt non confirmé conserve le processus et le marqueur ; aucune nouvelle sonde ne part. Les demandes explicites sont limitées à une par worker toutes les 30 secondes. Les lectures du catalogue ne déclenchent aucune sonde.

Après une connexion officielle faite hors de Bridget, un changement de métadonnées du fichier de connexion invalide la lecture. Ce signal ne prouve aucun compte. S’il manque, demander `bridget_refresh_models` avec `machine_id` puis relire une fois `bridget_capabilities` après quelques secondes. `requested` signifie demandé, jamais terminé. La commande humaine équivalente est `bridget delegate --catalogue --refresh-models --machine ID --json` ; `--observed --json` lit les faits sans relancer le contrôle. Le catalogue CLI historique sans ces options garde son format.

Les états `sign_in_required`, `unverified_peer`, `stale`, `unavailable`, `disabled` et `unsupported_provider` nomment la prochaine action. Les connexions désactivées ne sont jamais réactivées. Les autres fournisseurs n’ont pas de découverte qualifiée dans cette version ; leur catalogue déclaré reste applicable, sans accès vérifié promis. Une clé API sans identité publique reste `auth:not_verified`. Un changement d’identité observable ou de type de compte pendant la lecture refuse l’observation entière. Deux clés API ou comptes sans identité publique ne peuvent pas être distingués ; auth reste non vérifié. Un ancien worker reste non vérifié.

Un ancien client MCP peut lire ces champs additionnels dans `bridget_capabilities`, mais il ne possède pas forcément `bridget_refresh_models` avant une reconnexion complète de son connecteur. Une réattestation ne recharge pas son exécutable. Ce constat porte sur cette connexion et ce serveur ; les autres travaux autorisés suivent leur propre état. Ne pas relancer une mission d’issue inconnue pour tester le catalogue.

Le rafraîchissement de métadonnées est permis aux agents natifs attestés, y compris en lecture seule, et au client Unix de même UID qui négocie cette surface. La négociation annonce un vocabulaire, pas un droit humain. L’outil est approuvé comme état propre : aucun tour payant, login ni modification de droits. Cette décision fait partie du parcours automatique autorisé. Les connexions partageant un dossier Codex restent observées séparément, car leurs arguments et profils peuvent différer.

Le worker conserve un arrêt de sonde non confirmé après un rafraîchissement et le republie après reconnexion. Entre Hello et cette republication, le cache du maître est vide et le statut peut être not_observed : cela ne constate aucun arrêt. La contrainte probe_constraint reste affichée à côté des statuts précoces lorsqu’elle est connue. Ce diagnostic est conservé jusqu’à une observation qui le résout. Un serveur désactivé est distingué d’un worker absent : toute activation reste une décision du responsable. Sous contre-pression, une métadonnée qui n’a envoyé aucun octet est simplement différée ; une trame déjà partielle exige de reconnecter le canal après le délai borné pour éviter une ligne corrompue. Cela n’émet ni annulation ni relance de mission.

Les succès des modes CLI --observed et --refresh-models produisent du JSON, même sans --json explicite. Pour obtenir aussi les erreurs structurées, fournir --json.

Le refus local de forme workspace précise la règle avant connexion : shared accepte uniquement strategy ; base_ref et branch sont réservés à worktree et sont des chaînes si présents. Pour l'admission automatique, le SHA source reste expected_base_commit. Cet appel non envoyé ne prouve pas l'absence d'une demande antérieure de même clé : vérifier tout reçu et Task connu avant correction, sans modifier un canon déjà enregistré.

Quand detail.stage vaut catalogue_selection et detail.cause vaut no_active_declared_combination, aucune combinaison active déclarée ne correspondait aux contraintes après la politique coordinatrice. Lire fleet.options et ces contraintes ; ce fait n'est ni un refus fournisseur ni une preuve sur l'abonnement. Ne modifier aucun axe imposé sans décision utilisateur. Le rejeu suit detail.admission et exige la fin des appels concurrents ; les anciens refus sans ce détail restent inconnus.

### Choisir un emplacement pour les prochaines missions
Une correspondance de projet déjà utilisée par une tâche reste inchangée. Pour préparer un autre emplacement, le responsable ajoute une nouvelle clé de mapping et qualifie son dépôt, son identité Git et le commit demandé. Le nouveau mapping doit être identique dans les registres privés de la source, du maître et du worker avant son utilisation. La préparation existante peut créer une destination dans son espace géré ; un autre volume doit déjà être préparé et qualifié par le responsable. Aucun dossier vivant n'est déplacé.

La section racine optionnelle du registre peut ensuite sélectionner la nouvelle clé pour les admissions sans project_id : <code>{"project_preferences":{"version":1,"machines":{"cartae":["projet-b"]}}}</code>. Il peut y avoir au plus16machines et64clés distinctes par machine ; chaque clé doit déjà exister. Plusieurs correspondances ne sont départagées que si elles ont exactement la même source et les mêmes droits additionnels. Une clé explicite reste stricte. Une préférence invalide bloque seulement une sélection implicite à plusieurs correspondances, sans changer l'autorité des tâches qui utilisent encore l'ancienne clé.

Conserver la préférence et les mappings dans une publication contrôlée du registre, avec vérification de la version lue avant écriture. En cas de publication partielle, terminer les mêmes déclarations après inspection ; ne pas remplacer A, supprimer un dossier ni créer une mission de test métier. Le reçu d'admission garde le choix effectué ; changer la préférence ne le réécrit pas. Un ancien maître ignore cette section et refuse l'ambiguïté au lieu de choisir arbitrairement ; les anciennes tâches conservent leurs clés exactes.


Une absence d’observation, une donnée périmée ou un pair non négocié ne prouve pas la fin d’une sonde antérieure. Avant tout changement de version de ce serveur, faire contrôler ses marqueurs privés et ses processus par le responsable Bridget. Ne pas effacer un marqueur ni créer une mission pour diagnostiquer. Ce contrôle concerne cette observation ; les autres travaux autorisés suivent leur propre état.

### Dates et écarts du catalogue (221)

Chaque connexion conserve son contexte de serveur et son nonce de compte. Les modèles ne répètent pas ces identifiants. `last_observed_at` date la lecture du programme sur le serveur ; `received_at` date sa réception par le coordinateur. `source_age_secs` et `received_age_secs` distinguent les deux âges. L'âge de réception utilise une horloge monotone. `expires_at` est une estimation locale du budget restant, jamais une promesse du fournisseur. Une source trop ancienne, un reçu expiré ou une date trop future retire les modèles de la liste actuelle et rend une cause fermée dans `freshness_cause`.

Pour chaque modèle, `policy_effort_status` distingue `outside_policy`, `not_configured`, `not_announced` et `announced`. `declared_efforts_not_announced` et `declared_default_effort_announced` exposent les écarts du profil. « Non annoncé » ne prouve aucune interdiction du compte. Aucun modèle, effort, droit ou tâche admise n'est changé.

`account_change_detection` nomme les signaux réellement utilisés par Codex : métadonnées de connexion, de programme et de configuration, empreinte de définition et reconnexion du worker. Sans signal de fichier, seul le contrôle périodique ou explicite peut observer un changement. La cible de 120 secondes n'est pas une garantie. Les autres fournisseurs restent `unsupported` pour cette découverte.

La borne de 32 connexions par worker inclut les connexions désactivées. Un inventaire plus grand rend `connection_limit` ; demander au responsable de qualifier l'inventaire. Une demande explicite ne lance alors aucun contrôle. La suppression d'une connexion, un registre illisible ou une politique désactivée ne libèrent pas la garde d'une sonde dont l'arrêt reste incertain. Le diagnostic retenu revient avec la connexion ; un cache global indisponible ne confirme aucun arrêt. Avant toute bascule, le responsable vérifie toujours les marqueurs privés. Les autres travaux suivent leur propre état.


### Revoir un commit exact sans déplacer un dossier actif

Pour une revue en lecture seule, utiliser `bridget_auto_delegate` avec
`workspace: {"strategy":"commit_view"}`, `posture:"discovery"` et
`expected_base_commit` égal au SHA source complet. Ne pas ajouter
`base_ref` ou `branch`. Le commit doit exister dans le dépôt source.
Le dossier partagé peut avoir avancé ou contenir du travail en cours :
la vue lit le commit demandé sans déplacer HEAD, l'index ou les worktrees.

Bridget transfère les objets nécessaires vers un dépôt déjà mappé, puis crée
une vue privée partielle. Cette vue n'est pas un dépôt Git et ne crée aucun
worktree Git. Lire les fichiers présents ; pour une omission, utiliser la carte
et `bridget_read_commit_file`. La CLI automatique accepte le même objet
via `--workspace` ; `bridget_delegate` ne propose pas cette stratégie.

Le client exige `auto_delegate_v2` et
`worker_workspace_view_create_v1` du maître. La source et la destination
doivent négocier le lecteur et le créateur de vues. Un composant ancien refuse
avant sa nouvelle opération ; conserver la clé et faire charger le parcours
compatible. Aucun repli vers shared ou worktree n'est effectué.

La tâche conserve sa base, son propriétaire et ses droits. Les gardes sont
relues avant publication et lancement. À la clôture, Bridget conserve la vue
si l'arrêt, l'intégrité ou l'absence d'usage ne peuvent pas être prouvés.
Aucun privilège supplémentaire n'est demandé pour nettoyer. Les autres travaux
autorisés suivent leur propre état.

### Lire un fichier omis d'une vue de commit

La vue contient les fichiers du commit demandé et une carte des omissions. Elle
n'est pas un dépôt Git. L'outil natif `bridget_read_commit_file` crée la copie
privée d'un fichier et les marqueurs nécessaires de ce même commit, puis rend le chemin à lire. Il ne relance
pas la mission et ne modifie ni le dépôt source, ni la base, ni les droits.

L'enfant courant fournit seulement `path`, le chemin relatif exact de la carte.
Le parent fournit aussi `task_id`, l'identifiant de sa propre tâche. Aucune
identité d'exécution ou racine de preuve ne vient du demandeur. La tâche doit
rester active et posséder une vue publiée. La pause, la révocation et une ronde
périmée refusent la lecture. Le contexte est vérifié avant et après l'attente.

La CLI utilise `bridget task read-file [TASK] CHEMIN`. Après `status=available`,
lire le chemin de données rendu. Un fichier divergent n'est jamais écrasé. Si
un contrôle est encore détenu, le même chemin rejoint cette opération ; un autre
fichier attend sa fin. Un délai ou une perte de lien ne prouve pas son arrêt.
Conserver la tâche et la vue ; ne pas lancer de mission de remplacement.

Le client exige `commit_view_files_v1` du maître ; le maître exige le lecteur
`WorkspaceViewV1` du worker. Sans ces capacités, le refus précède l'envoi de la
commande nouvelle. Cette lecture ne donne pas la capacité de créer une vue.
Un lecteur seul ne permet pas l'admission : la création exige aussi les capacités décrites ci-dessus.

Le détail d’un refus de lecture peut porter cause_kind : worker pour un code du worker, ou commit_view pour une cause de la vue. Ce champ est absent sans cause observée. Il ne change pas la portée de la tâche ni les droits.


## Comptes séparés et options de modèle

Un compte géré est une connexion distincte sur sa machine. Pour voir les
connexions locales : bridget accounts list --json. Pour préparer un second
compte : bridget accounts prepare --from CONNEXION --id travail.
Le résultat est un aperçu avec son SHA ; aucun fichier ou login n'est créé.
L'utilisateur applique l'aperçu dans son terminal avec les mêmes arguments,
--expected SHA --apply. --registry CHEMIN_ABSOLU choisit un registre privé local.

Le résultat donne le programme officiel, ses arguments, le dossier privé et
les variables à retirer avant connexion. Aucune clé ou session du compte
principal n'est copiée. Le nouveau parcours Claude fixe CLAUDE_CONFIG_DIR
et ANTHROPIC_CONFIG_DIR : le second dossier isole aussi les profils Console
sans clé. Les connexions déjà configurées gardent leur fonctionnement.

Après la connexion officielle, prévisualiser bridget accounts enable --id travail,
puis appliquer avec son SHA et --apply. Ce réglage ne prouve pas l'accès à un
modèle. disable suspend les futures admissions. remove retire connexion, liste
et alias courant ; il conserve le dossier et les tâches admises. Un alias partagé
refuse le retrait. applied_local n'atteste pas une publication de flotte.

Pour Codex natif, bridget_auto_delegate accepte service_tier sur choix explicite.
La valeur doit être annoncée pour cette connexion et ce modèle, autorisée par
le profil et actuelle au départ. Aucun défaut n'est appliqué. Un choix invalide
ou non vérifiable refuse avant départ, sans changer une ancienne mission.
Un ancien client sans ce champ doit charger le client livré. Les efforts restent
séparés ; aucun contexte ou coût n'est déduit du nom du modèle et aucune option
Claude n'est traduite en niveau Codex.

connection_catalogues[].model_checks distingue modèle annoncé, non annoncé et
non vérifié. Une annonce ne garantit pas l'acceptation d'une mission. Une omission
ne prouve pas une interdiction d'abonnement. model_check_guidance donne le geste
utile, sans changement automatique de compte, de modèle ou de droits.
Les autres travaux autorisés suivent leur propre état.


## Capacité de réservation des résultats distants

Chaque worker corrigé dispose d'un budget partagé de256Mio pour reçus,
résultats réservés et vues. Une réponse réserve2Mio au maximum ; son corps reste
borné à256Kio. Les fichiers conservés, métadonnées, préparations et orphelins
comptent aussi ;4096entrées maximum. Le contrôle couvre64retours simultanés
sur un store de test. Ce chiffre ne garantit pas64admissions en production :
les autres limites du worker, du disque et des fournisseurs restent applicables.

Les anciens workers partageaient16Mio, soit au plus sept réservations sur
un store vide. remote_result_slot:ResourceLimit indique un budget de stockage
Bridget insuffisant à cet instant, pas un quota fournisseur ni un disque plein.
Le statut donne les bornes du correctif mais ne prétend pas connaître le pic
historique ou l'occupation actuelle. Confirmer la version chargée du worker.
Conserver la tâche et sa clé. Une demande échouée ne repart pas au rejeu ;
une nouvelle demande exige arrêt, nettoyage et rapport du dossier confirmés.
Les autres travaux autorisés suivent leur propre état. Ne pas purger un reçu
ou résultat vivant pour faire de la place.


La commande humaine explicite bridget federate resume --label NOM demande le démarrage de cette liaison enregistrée. Elle peut redémarrer une liaison arrêtée, y compris une unité systemd disabled, sans changer sa persistance. Aucun status ou parcours automatique ne l'appelle. Les empreintes du reçu sont revalidées ; aucun fichier n'est réinstallé. Le succès confirme seulement le processus local, pas le tunnel ni un compte fournisseur.


### Capacité des contrôles d'origine simultanés
Les lectures d'origine acceptent jusqu'à 32 contrôles en cours par worker,
avec une borne globale de 32 attentes côté maître. Chaque appel refait sa
preuve ; aucun succès voisin ne la remplace. La préparation Git garde sa capacité séparée et son verrou exclusif. Ces nombres ne garantissent pas une capacité de missions.

Un refus de capacité attesté expose origin_proof_busy dans le détail du refus
permission_attestation_unavailable. Attendre la fin des contrôles, puis relire
les mêmes task_id. Pour une opération mutante, vérifier d'abord son admission
durable avant tout rejeu strict. Ne pas créer de tâche de remplacement ni
changer les droits ou le compte. Ce refus concerne l'appel ; les autres travaux
autorisés suivent leur propre état. Sans cause attestée, elle reste inconnue.


Les préparations de projet ont une capacité séparée de16 demandes reçues
par worker. Leur verrou source reste exclusif et attend au plus30s, dans
l'échéance originale. Le verrou distant reste non bloquant. La capacité
occupée, l'attente source expirée et le verrou distant occupé ont des causes
distinctes : origin_project_preparation_busy, project_preparation_source_busy
et project_preparation_busy. Ces refus concernent l'appel. Conserver sa clé
et vérifier l'admission durable avant tout rejeu strict ; ne pas créer de
remplacement d'issue inconnue. Les autres travaux suivent leur propre état.


### Machines concernées par un refus de sonde
Les refus récents peuvent ajouter `detail.probe_targets` : machine, famille,
code et nombre de candidats refusés. Les totaux `detail.reasons` sont conservés.
Cette liste décrit les contrôles observés, pas une machine finale choisie.
Un ancien motif sans machine reste inconnu ; aucune sous-cause n'est inventée.

`workspace_diverged` en Shared compare le HEAD cible à la base demandée.
Le HEAD source identique à cette base ne suffit pas. Ne pas reculer le dossier
cible pour une revue. Pour lire un commit publié, la vue native `commit_view`
en discovery peut convenir si ce parcours est chargé. Une vue du commit ne
contient pas les modifications non commitées du parent. Les publier avant
une revue distante ; toute nouvelle enveloppe suit les règles d'admission.

`capability_unavailable` exige aussi de comparer les politiques réellement
lues par le maître et le worker : activation globale et machine, connexion,
moteur, modèle, effort et option de service. Une déclaration côté maître ne
prouve pas sa présence côté worker. Le motif historique ne distingue pas ces
gardes. Ne pas activer une politique ni élargir des droits sans mandat.


### Lecture du journal pendant la synchronisation
Le lecteur du lien natif transmet directement les commandes d'abonnement et
de désabonnement au relais de journal existant. Lire les événements déjà
enregistrés ne dépend pas de l'actualisation du fil auprès de l'application.
Les bornes d'extrait, les lacunes, les séquences et les contrôles de source
restent ceux du journal. Un extrait ne prouve pas la réussite d'une mission.
Le message historique « budget JSONL dépassé » désigne un délai expiré,
pas un dépassement prouvé du volume de l'extrait.

### Reçu de continuation

Une continuation peut répondre `mission_pending` après l’enregistrement durable
de la nouvelle ronde, avant sa remise à l’enfant. Le reçu ne prouve pas encore
`working`. La cadence native traite ensuite la remise ; son intervalle cible
n’est pas une garantie de latence. Les contrôles de droits et de commande
distante restent obligatoires avant l’enregistrement. Le client récent réserve
70 s, plus le budget d’attestation le cas échéant, pour ce contrôle et le reçu.
Les lectures ordinaires gardent leur budget. Si la réponse se perd, conserver
`task_id`, `request_id` et l’enveloppe, puis lire le même statut. Une erreur
de réponse ne prouve ni l’échec ni l’arrêt de la ronde ; ne pas renvoyer la
consigne ou créer de remplacement tant que son sort reste inconnu.

### Sondes de candidats et commandes du worker

Le worker garde une voie de lecture séparée pour les sondes V1/V2. Huit sondes
au maximum attendent (sept dans le canal et une tête datée), avec une seule
lecture physique en cours. Les huit places de commandes restent distinctes.
Le budget de sonde de45 s inclut l’attente et est contrôlé entre candidats.
Un contrôle Git déjà engagé garde son propre délai borné ; son créneau reste
retenu jusqu’à sa fin physique. Une sonde expirée en attente est refusée sans
être exécutée. Aucune nouvelle tâche ne découle d’une observation.

La reprise de lien conserve le créneau de lecture encore occupé. Un résultat
de l’ancienne époque ne vaut pas observation du nouveau lien. La CPU annoncée
peut être une moyenne depuis le dernier relevé du worker (jusqu’à10 s).
Prepare relit ses droits, sa définition et les gardes vivantes ; la photographie
utilisée par une sonde n’accorde aucun droit à modifier un dossier occupé.


### Mise à jour automatique d’un programme Codex déjà qualifié

Une version ou une empreinte différente ne demande plus de réécrire le profil
à la main. Le worker contrôle la nouvelle image dans sa voie de métadonnées,
hors missions. Il génère son schéma de protocole dans un dossier privé sans
authentification, contrôle les formes des requêtes utilisées et confirme
l’initialisation puis l’arrêt. Il n’envoie ni conversation ni demande à un modèle.
La version et l’empreinte historiques restent des faits de diagnostic.

L’image est utilisable après une preuve compatible liée à cette image et au
vérificateur Bridget courant. Les opérations restent l’intersection du profil
déclaré et de celles qualifiées. Aucun compte, droit ou modèle n’est changé.
Les autres protocoles gardent leur contrôle existant.

En attendant, le motif est program_upgrade_check_pending. Un schéma compris
et incompatible donne program_protocol_incompatible ; une lecture impossible
ou un schéma non compris donne program_check_unavailable. Le refus conserve
la clé et detail.admission. Relire après le contrôle ; un rejeu strict exige
not_recorded et la fin des appels concurrents. Les autres travaux suivent leur
propre état. Si le contrôle reste impossible, demander au responsable de vérifier
le programme et la preuve privée sur ce serveur, sans réinstallation présumée.

Cadence visée : 120 s après succès, 30 s après échec et minimum 5 s après un
signal de changement, hors durée des contrôles séquentiels. Une incompatibilité
constatée est mémorisée pour cette image et ce vérificateur. La compatibilité
structurelle ne garantit ni tous les comportements du fournisseur, ni l’accès
au modèle ou à l’abonnement. Les contrôles réels restent appliqués au lancement.


### Refus d’identité pendant une remise interne

Un envoi interne refusé indique native_sender_primary_absent,
native_sender_instance_changed ou native_sender_not_live selon le fait constaté.
Il ne demande pas de fabriquer un rattachement auxiliaire. Relire la même tâche
depuis son fil parent ; une seule attestation du tour ne prouve pas que le lien
principal est revenu. Une tâche terminale ne redémarre pas au rejeu. Les anciens
reçus qui ne contiennent pas la sous-cause restent explicitement inconnus.

ResourceLimit pendant la préparation du dossier ne prouve ni disque plein ni
quota fournisseur. Le reçu indique les vérifications manquantes sur ce worker,
les prérequis de clôture et la décision à demander au responsable. Les autres
travaux autorisés suivent leur propre état.



Premier spécialiste temporaire : request_temporary porte profile_id,
profile_revision et une delegation de forme bridget_auto_delegate. Les deux
request_id doivent être identiques. Le profil neuf du parent est figé dans le
prompt et les contraintes natives ; la définition reste conservée. La première
utilisation est réservée avant admission, sans autoactivation durable. Le sort
de la même clé se lit avec request_status. Un nouveau réemploi demande une
décision humaine ; il ne change pas la clé d'une mission d'issue inconnue.

Historique d’un souvenir : memory_versions renvoie ses révisions avec curseur numérique. L’oubli vide aussi cette vue. Il ne réécrit pas les anciens journaux ni le contexte figé d’une mission admise. Le catalogue donne les demandes natives récentes et ouvre la conversation existante pour ses contrôles de mission.


Une machine imposée par la demande ou par la politique n’est plus refusée pour CPU ou charge moyenne élevés. Ces mesures restent utiles au placement automatique ; une mémoire disponible fraîche sous le seuil reste bloquante. Les inspections worker sans effets ne consomment ni places de préparation ni bootstrap : elles gardent les contrôles d’identité, droits et dépôt, même quand les places de création sont occupées. Le code remote_prepare:ResourceLimit désigne une borne interne de préparation, pas une mesure CPU/RAM.


### Annulation avant création de tâche (272)

`bridget_cancel` avec `kind="admission"` et `id=request_id` ferme le reçu de
son propriétaire avant création de tâche. `cancelled` est durable ; les retours
concurrents ne peuvent plus créer cette tâche. `task_exists` fournit le task_id
pour le parcours propriétaire `bridget_task_cancel`, sans annulation implicite.
`not_recorded` ne crée aucune barrière contre un appel encore en précontrôle :
attendre sa fin puis vérifier la même clé. Les dossiers déjà préparés sont
conservés ; leur chemin est rendu si la création locale a précédé l’annulation.

Sans `kind`, ou avec `kind="message"`, le comportement historique reste celui
d’une demande de message suivie. Aucun aiguillage automatique entre ces portées.
L’opération d’admission exige `admission_cancel_v1` ; un ancien maître est refusé
avant transmission. Ni le rejeu d’une admission ni une clé neuve ne l’annulent.

## Graphes de tâches natifs (DAG)

`bridget_delegate_graph` permet à un agent parent de soumettre un graphe acyclique
d'étapes dépendantes (par exemple `A -> B + C -> D`) en un seul appel, sans boucle
de veille ni réveil périodique :

- **Ordonnancement automatique :** les étapes racines démarrent immédiatement ;
  les étapes aval se lancent dès que tous leurs prédécesseurs `depends_on`
  réussissent, avec les résultats amont injectés dans leur contexte de mission.
- **Politique d'échec (`on_failure`) :** définit si l'échec d'une étape annule
  les branches en attente ou laisse se terminer les branches indépendantes.
- **Notification consolidée (`notify_policy`) :** réveille le parent une seule
  fois à l'issue du graphe (ou par jalon), tout en conservant le `task_id` natif
  et les reçus de chaque étape.
- **Suivi et annulation :** `bridget_graph_status` lit l'avancement détaillé de
  chaque nœud et `bridget_graph_cancel` arrête un graphe actif et ses descendants.
- **Boucles de convergence bornée par étape (`convergence`, spec 313) :** le DAG
  global reste strictement acyclique, mais toute étape peut déclarer un bloc
  optionnel `convergence: { verify, max_iterations (2..=5, défaut 3), stop_on_stagnation (défaut true) }`.
  - Le producteur est gardé vivant (`keep_alive_secs >= 900`, borné à `7200`) et
    rejoué au tour `k >= 2` via `Continue` (repli automatique sur une admission
    `AutoDelegateV2` ancrée sur le dernier commit si `Continue` est refusé).
  - Le commit produit est propagé au vérificateur (`expected_base_commit` /
    `worktree.base_ref`). Le vérificateur doit terminer par une ligne JSON fermée
    `{"verdict":"approve"|"revise"|"escalate","reason":"...","blocking_points":["..."]}` ;
    toute absence de verdict JSON valide échoue en mode *fail-closed* (`verdict_unparseable`).
  - Arrêt automatique dès `approve` (débloque les étapes aval), `escalate`,
    stagnation (commit identique ou empreinte SHA-256 normalisée identique des
    `blocking_points` deux tours de suite à partir du tour 2), ou plafond
    `max_iterations_reached`.
  - `bridget_graph_status` expose `convergence_state` (itération courante, phase,
    issue et historique détaillé par itération) ; le client MCP pré-valide
    localement `steps`, les cycles DAG et `convergence` avant connexion sans
    consommer `request_id`.
- **Convergence adaptative, portes déterministes, escalade, replis et métriques Time-Machine (spec 314) :**
  - **Porte déterministe 0 jeton (`convergence.gate`) :** `{ argv, timeout_secs (5..=300, défaut 120) }` exécutée directement sans shell dans le worktree attesté du producteur (local ou worker distant via `RunDeterministicGate`) avant `verify`. Exige la posture `development` (parent et étape) ; échoue en mode *fail-closed* (`gate_unavailable`) si le commit manque ou si le worktree est sale ou muté. Sur code retour ≠ 0 ou timeout, court-circuite le vérificateur LLM (`gate_saved_verifier_calls += 1`) et renvoie la sortie bornée au producteur.
  - **Anti-oscillation et escalade de modèle bornée (`convergence.escalation`) :** détecte les cycles `A -> B -> A` (commits et empreintes bloquantes déjà vus dans le palier) et autorise une unique escalade vers un palier 1 (`engine`, `model`, `effort`, `machine_id`, `extra_iterations` `1..=3`, plafond global `<= 8`) via nouvelle session `AutoDelegateV2` ancrée sur le dernier commit. Un verdict vérificateur `escalate` court-circuite toujours cette escalade vers le parent/humain.
  - **Vérificateur orthogonal (`convergence.different_provider: true`) :** privilégie un moteur fournisseur sain différent de la famille du producteur pour `verify`, avec repli gracieux si indisponible.
  - **Branches de repli conditionnelles (`steps[j].when`, `when_outcomes`) :** `all_succeeded` (défaut), `any_failed` ou `on_outcome` (`failed`, `stagnated`, `max_iterations_reached`, `escalated`, `gate_unavailable`, `verdict_unparseable` ; jamais `cancelled`). Incompatible avec `on_failure: "cancel_graph"`. Les replis non déclenchés passent `skipped_condition_not_met` (un graphe nominal reste `completed`) ; un repli réussi expose `fallback_recovered: true` et `counts.fallback_steps_completed`.
  - **Métriques SQLite durables et rétention Time-Machine multi-paliers :** enregistrement atomique (même transaction SQLite que le graphe), puis auto-agrégation et purge périodiques dans `maintain_retention` (`raw -> daily -> monthly -> purge`, plus plafond `max_raw_rows` et purge des graphes terminaux notifiés). Consultables et configurables via `bridget graphs metrics` et `bridget graphs metrics-policy`.

## Résilience quota par défaut, bascule automatique et Cursor ACP

- **`resume_on_limit` actif par défaut en délégation automatique et graphes :**
  `bridget_auto_delegate` et les étapes de `bridget_delegate_graph` activent
  `resume_on_limit: true` par défaut (passer explicitement `false` pour
  désactiver). Lorsqu'une fenêtre de quota observée se réinitialise sous six
  heures, Bridget met l'enfant en attente puis relance automatiquement la même
  mission (jusqu'à deux rondes quota), sans consommer les reprises après panne.
- **Bascule quota et évitement proactif des comptes épuisés :** déclarer
  `quota_fallback_authorized: true` (ou activer `BRIDGET_AUTO_QUOTA_FALLBACK=1`
  sur le daemon) dispense d'ouvrir une question humaine bloquante (`bridget_ask_user`)
  lorsqu'une mission échoue sur `usage_limit` (`automatic_restart: false`), afin
  que le parent puisse relancer immédiatement sur un autre compte ou moteur à
  droits constants. En amont, le placement automatique (`bridget_auto_delegate`)
  croise les faits `provider_limits` (y compris les refus Codex persistés après
  sortie de l'enfant) avec le cache 0-jeton `usage-quotas.json` rafraîchi en
  arrière-plan pour écarter directement les connexions épuisées et scorer les
  comptes par quota restant réel.
- **Nettoyage des orphelins (`BRIDGET_REAPER_MODE=cleanup`) :** active le
  nettoyage contrôlé des processus orphelins confirmés selon les gardes du daemon.
- **Cursor ACP :** Cursor CLI (`agent`) est pris en charge comme moteur de
  délégation natif aux côtés de Codex, Claude Code, Antigravity et GLM lorsqu'il
  est installé et déclaré dans le catalogue de flotte.
