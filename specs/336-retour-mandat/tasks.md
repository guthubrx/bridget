# Tâches de correction

- [x] T001 Refus en mode secours et visibilité dans la politique de formats. Critère 1.
- [x] T002 Qualification du secours et contrôle sous verrou. Critères 2 et 4.
- [x] T003 Retour protégé sur échec de démarrage et essai isolé de la bascule. Critères 2 et 3.
- [x] T004 Vérification du chemin ordinaire, des refus et des droits. Critères 1 à 4.

## Correspondance vérifiée

1. Dans `crates/bridget-daemon/src/daemon/native_delegation.rs:11663`, la variante de secours refuse le mandat avant toute écriture. Le scénario de `daemon/native_delegation_tests.rs:31416` vérifie la lecture d'un droit existant, le refus d'une extension, les plafonds et la révocation. Les contrôles de formats sont dans `storage_compatibility.rs:149` et `:377`.
2. Dans `scripts/deploy-fleet.py`, `deploy_one_host` choisit le précédent compatible ou le secours. Le verrou protège `qualify_recovery` et `intact`. Les contrôles de `scripts/tests/test_deploy_fleet.py:301` portent sur la modification de l'image, les formats, le lecteur ordinaire et les modes d'accès.
3. Dans `build_activation_script`, le retour emploie la seule cible qualifiée et vérifie le processus. Le même essai combine les missions, la réservation, la panne, le retour et le cas sans lecteur qualifié.
4. Les essais ciblés sur Linux passent dans les deux variantes. Neuf contrôles concernent le secours. Dix contrôles concernent la version ordinaire, dont la révocation concurrente pendant une consultation distante. Les dix-neuf contrôles du déployeur passent en environnement isolé. Aucune panne n'a été provoquée sur le service utilisé.
