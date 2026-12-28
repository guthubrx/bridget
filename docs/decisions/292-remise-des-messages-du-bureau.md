# 292. Remise des messages du Bureau

Statut proposé, programme 362 en qualification. Aucun changement de production.

## Constat

Deux Bureaux fictifs reliés à un même moteur privé ont reproduit trois défauts. La lecture du journal retardait la demande. Le second envoi volontaire du même texte, avec une clé différente, était refusé. La neuvième demande de texte distinct au même destinataire était refusée dans la fenêtre de trois minutes. Ces essais ne permettent pas d'attribuer une erreur passée à un de ces mécanismes.

## Décision

Le maître réserve chaque demande avant la distribution. Il vérifie l'enveloppe d'origine pour traiter une répétition de clé. Une nouvelle clé désigne un nouveau geste lorsque la présence du Bureau est attestée et que la demande relève de ce parcours. Les réponses automatiques, les délégations, les graphes, les anciennes commandes sans réservation et les identités incertaines conservent leurs protections. Un champ déclaratif ne peut pas suffire.

Le Bureau garde une limite par paire de présences sur une seconde, avec le plafond configuré du moteur. Les agents gardent leur fenêtre habituelle. Le contrôle de destination, du projet, de la mission, des permissions, de la quarantaine et de la capacité reste obligatoire. Aucune modification du délai ou du nombre de tentatives de rejeu.

La liaison réserve un lecteur pour consulter les reçus et les tâches. Il accepte quatre lectures en attente. Il refuse explicitement les lectures supplémentaires et celles qui ont attendu plus de deux secondes. Chaque réponse porte la référence de sa demande. Les commandes et les accusés conservent leur ordre. Le Bureau écarte un état antérieur à une intervention. Le repère facultatif du journal attend au plus 50 ms avant de laisser partir le message. Une réponse tardive ne décale jamais la première opération retenue.

## Conséquences et limites

Une lecture peut se terminer après une écriture. Elle ne constitue pas un ordre de relance. La perte du repère peut limiter le détail aux dernières opérations disponibles et doit rester visible. La séparation des lectures ne supprime ni une attente dans le maître ni un délai de fournisseur. Une présence du Bureau suit la même frontière de confiance que l'attribution de l'auteur humain. Les clients anciens et les commandes automatiques ne gagnent aucun droit. Requalifier les limites sur les deux transports avant activation.
