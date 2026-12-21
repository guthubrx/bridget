# Contre-revue du plan

Le 21 décembre 2026 à 06 h 08 (Paris). Revue indépendante Bridget, autre fournisseur, lecture seule sur le poste source, mission c769df3a-e8e7-4a98-b6dd-9b9579feedd9, demande br334-plan-20261221-review-v1, première ronde. Décision APPROVE_WITH_CHANGES. Le compte rendu original est conservé par Bridget. Aucune autre mission de revue du plan lancée.

## Vérification des sept objections

1. Réception après le gel. Justifiée. La liaison conserve déjà une boîte durable par identité de projet. Une réponse arrivée tard n'écrira pas dans le profil en transit. La conserver dans cette boîte et sa copie entrante non affectée, sans relancer le destinataire.
2. Annonce de deux identités. Le bureau s'annonce par projet, et non par profil. L'identité de profil voyage seule. Ne pas transférer la clé de projet. Interdire toute action depuis le profil retiré, y compris au redémarrage. Le contact extérieur est distinct.
3. Écriture tardive. Contrôler dans la transaction l'état et la génération, y compris avant le vrai envoi et pour les écritures de fond. Un gel ou un retour invalide l'ancienne génération.
4. Clés distinctes des clients. Store.begin contrôle déjà la version et la cible et consomme le brouillon dans la transaction qui crée le reçu. Garder la clé client durable, pour retrouver une réponse perdue. Tester deux clés sur la même version, une seule peut la consommer. Une délégation séparée conserve sa propre clé. L'unicité ne dépend pas d'une durée de conservation réseau.
5. Bifurcations. Conserver l'association par fil cible et événement source. Ne pas supprimer de contenu déjà enregistré si la source est modifiée. Une relecture ne change pas l'ordre des messages locaux.
6. Import sur une copie. Interdit. Limiter l'écriture au poste propriétaire actif et à la version observée.
7. Retour. Remplacer la copie retirée uniquement à la réception d'un instantané complet et vérifié. Refuser toute fusion par nom. Conserver l'état précédent dans la sauvegarde de passation.

Autres points retenus : pas de reprise forcée, retrait authentifié entre pairs, relecture après coupure, conflit de saisie explicite, limite de cache et révocation, aucun secret exporté de configuration. L'original d'une conversation peut contenir des informations sensibles tapées par son auteur. Pas de réplication automatique de toutes les archives ni d'envoi à un fournisseur. La confirmation d'une passation précise l'étendue de la copie. Le droit d'accorder des permissions à une application reste local.
