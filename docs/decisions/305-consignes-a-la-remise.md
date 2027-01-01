# 305. Consignes des messages directs à la remise

Décision retenue. Un terminal peut rester ouvert pendant plusieurs versions du service. Le serveur fixe désormais les deux consignes courtes lors de la remise. Le terminal choisit celle qui correspond à son mode et construit lui-même l’adresse vérifiable. Aucun second appel réseau. Les deux chaînes ajoutent quelques octets au transport, seule la consigne utile est lue par le modèle.

Un programme ancien ignore ce champ facultatif. En cas de retour à un serveur ancien, de version de consignes inconnue ou de texte invalide, le terminal utilise sa règle locale. Cette compatibilité porte sur le texte des messages directs. Les changements de code du terminal exigent encore une reprise de la session.

Une reconnexion relève du journal de fonctionnement. Elle ne constitue jamais une demande adressée à un agent.
