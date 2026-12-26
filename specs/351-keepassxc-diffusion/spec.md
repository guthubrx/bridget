# Utiliser un secret sans le mettre dans une conversation

Je veux utiliser depuis le Bureau un mot de passe ou une clé que je conserve déjà dans mon coffre sur le Mac. Je dois savoir qui peut l'utiliser, pour quelle action et sur quel ordinateur. Je dois pouvoir partager l'écran du Bureau sans montrer des données personnelles.

## Parcours à vérifier

1. Au premier lancement, le coffre est fermé. Je choisis ma base chiffrée sur le poste propriétaire et la déverrouille. Je retrouve une entrée dans un groupe et peux la réutiliser sans redonner le mot de passe pendant cette session. Verrouiller et arrêter le service retirent toute possibilité de nouvel usage. Le coffre personnel ne fait jamais partie d'un essai.
2. Depuis le compositeur, je tape `/secret` ou je colle une clé. Je peux isoler un jeton détecté, le garder temporairement, l'enregistrer avec mon accord ou l'abandonner. La conversation et le brouillon contiennent seulement du texte ordinaire et, si nécessaire, une mention neutre. Je n'envoie rien en ouvrant le sélecteur. Une erreur de détection ne doit pas rendre le champ inutilisable.
3. Je contrôle la cible et l'action, puis je confirme une fois. Le poste autorisé reçoit directement de quoi agir. La valeur ne va ni au modèle, ni dans l'historique, ni dans la base du Bureau, ni dans les journaux. Les sorties de la commande sont filtrées avant leur présentation. Après perte de réponse, le Bureau ne répète rien de lui-même.
4. Si je viens d'un autre appareil, je dois être autorisé pour la session. Le serveur du portail ne détient pas le mot de passe du coffre. Une session expirée, une cible différente, une nouvelle conversation, un poste non reconnu, le verrouillage et une révocation ferment les accès concernés.
5. Le mode Diffusion s'active dans la barre supérieure. Les textes sensibles, identités, pièces, chemins et quotas disparaissent immédiatement sur toute la surface du Bureau, y compris les tuiles et fenêtres ouvertes ensuite. Je peux retrouver ma vue et mon brouillon en quittant ce mode.

## Limites à dire à l'utilisateur

L'application ne peut pas identifier une valeur ordinaire comme un mot de passe sans indication de la personne. Le caviardage ne protège pas contre un destinataire malveillant choisi volontairement, un appareil déjà compromis, un autre logiciel ou l'historique du presse-papiers de la machine. Un secret déjà remis à un service externe ne peut pas être retiré de ce service par le bouton Verrouiller.
