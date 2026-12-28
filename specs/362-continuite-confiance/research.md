# Décisions et hypothèses

- Les essais de la 1.4.100 et du candidat 1.4.109 montrent un refus de reprise traité différemment. La simulation a effectué deux préparations de pièce. Vérifier l'unicité de la remise et la réutilisation sécurisée du contenu sur une même destination.
- Dans Actions, la remise en tête et la fermeture du refus sont séparées. Tester une coupure entre les deux. Une demande durable doit garder son identité même si une tentative technique exige une nouvelle clé. Voir [AWS, Making retries safe](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/) et [RFC 9110, section 9.2.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2).
- Une machine ou un rôle ne suffit pas à identifier un destinataire. Les forks ont déjà un identifiant local. Lier le registre uniquement sur preuve, jamais par nom. En cas de conflit préserver les historiques indépendants.
- Le traceur local borne les échantillons. Conserver l'effectif et les échecs séparément. Ne pas soustraire des horloges de postes différents. [Mesures de messagerie OpenTelemetry](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-metrics/).
- L'interface a déjà une file et un éclair. Un bouton ciblant un autre agent ne doit pas devenir une interruption du fil parent. Vérifier l'identité avant de simplifier.
- Le déploiement exige un état réel par cible. Les coûts, performances sous charge et compatibilités distantes restent à mesurer. Les dépendances non disponibles restent bloquantes pour la garantie concernée.
