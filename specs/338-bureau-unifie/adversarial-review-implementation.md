# Contre-revue du bureau en fonctionnement

Le 21 décembre 2026, agent 13724, fournisseur Anthropic via Bridget. Mission a77c8b95-88ac-46cd-b0db-c79da90e67c7, demande br-338-revue-finale-20261221-a. Lecture indépendante limitée à dix minutes. Question posée. Un rattachement peut-il ouvrir une demande non prouvée, élargir les droits, compter deux fois une consommation ou perdre un brouillon pendant l'aller-retour ?

Verdict APPROVE_WITH_CHANGES. Le lecteur a contrôlé le contrat et une partie du code, sans exécuter les essais, sans accès aux profils. Les vérifications suivantes ont été exécutées dans le dossier du bureau. Les cinq nouveaux essais ont échoué sur la version présentée puis réussi après les changements. L'essai existant du journal a aussi été renforcé.

| Objection | Vérifiée comment | Retenue | Raison |
|---|---|---|---|
| Réponse désordonnée ou enrichie par un poste | Pair de test renvoyant une permutation, une réponse trop courte, un objet, un champ supplémentaire ou un identifiant incorrect | Oui | Exiger une réponse par mission dans l'ordre et des champs typés. Conserver les mesures seules sinon. |
| Deux périodes en concurrence | Lectures distantes de sept et trente jours lancées ensemble | Oui | Enchaîner les lectures et partager la même sélection. Relire au retour d'un poste absent. |
| Confusion entre refus et admission | Sortie en erreur, puis réussite dans un autre tour et témoin avec réponse manquante | Oui | Le refus ne peut ni désigner le tour ni rendre la vraie demande ambiguë. Une sortie absente reste distincte. |
| Références de tout le parc et droit implicite | Deux propriétaires connus sur trois, essai en retirant successivement les droits de part et d'autre. Aucun droit de gestion avec la seule lecture. | Oui | Limiter les références et exiger un accord explicite. Le portail vérifie l'appareil, le pair vérifie le poste. Aucune délégation des droits de l'appareil. |
| Surnom personnel dans le relevé | Surnom, adresse et nom générique de test | Oui | Limiter le relevé global aux catégories neutres. Les choix détaillés restent dans le catalogue du projet. |
| Repère périmé | Ajout après lecture d'une deuxième question et d'un deuxième journal. Relecture de la cible d'origine. | Oui | Contrôler le tour entier au clic et retirer les repères périmés en cas de changement. Aucun déplacement du repère sur une autre question. |
| Format ancien | Relevé sans liste de missions | Oui | Indiquer la mise à jour requise en langage courant. |

Sur le même extrait de contrôle comportant 1 513 missions, les deux chemins de rapprochement retrouvent les mêmes résultats pour les 1 513 entrées. Le test contenant un propriétaire absent vérifie séparément l'exclusion de ses références. Aucune des sept objections n'a été écartée. La révocation, la résolution de deux saisies et le retour au bon passage sont couverts par les essais sur appareils de test. L'activation et les vérifications sur les installations réelles sont distinctes.
