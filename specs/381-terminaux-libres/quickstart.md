# Quickstart 381 : Vérification rapide

## 1. Tests Rust ciblés (daemon)
```bash
TMPDIR=/tmp CARGO_TARGET_DIR=/Users/moi/Nextcloud/10.Scripts/64.bridget/target \
  python3 scripts/build.py cargo --local --fast test -p bridget-daemon --lib desktop_cli_terminal
```

## 2. Tests Desktop Node et linter
```bash
cd apps/bridget-desktop && npm run lint && node --test test/terminaux-libres.test.mjs
```

## 3. Vérification en condition réelle
1. Lancer ou repérer un terminal CLI actif (`bridget codex` ou `bridget claude`) dans un dossier non déclaré dans le Bureau.
2. Ouvrir le Bureau Bridget (sur Mac ou via le portail web mobile) : le terminal apparaît dans « À classer ».
3. Cliquer dessus : la conversation s'ouvre immédiatement dans l'espace « Terminaux », sans fenêtre modale, avec l'historique en direct visible.
4. Envoyer un message : l'envoi part sans erreur `cross_project_reason_required` et la réponse s'affiche dans le fil.
5. Optionnel : clic droit / `...` -> « Classer dans un projet… » déplace le fil et tout son historique dans le projet choisi.
