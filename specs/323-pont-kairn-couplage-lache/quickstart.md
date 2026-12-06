# Quickstart : Spec 323 (Pont Kairn a couplage lache)

## 1. Utiliser `roadmap_ref` dans une delegation ou un graphe (Lot V1-A)

```json
{
  "request_id": "mon-graphe-1",
  "title": "Implementation lot Kairn",
  "roadmap_ref": {
    "project_id": "bridget",
    "item_id": "spec323-lot1a-roadmap-ref-liens",
    "url": "https://roadmap.cartae.app/?project=bridget&item=spec323-lot1a-roadmap-ref-liens"
  },
  "steps": [...]
}
```

## 2. Activer la presence ephemere et le cache taxonomie (Lots V1-B et V2)
Le pont reseau est strictement **opt-in** :
- Soit via le fichier client deja utilise par la CLI `roadmap` : `~/.config/roadmap/client.json` (`{"url": "https://roadmap.cartae.app", "token": "rdm_..."}`).
- Soit via variables d'environnement `ROADMAP_URL` et `ROADMAP_TOKEN`.
- Note exploitation : sur `cartae`, `/home/moi/.config/roadmap/client.json` est actuellement absent ; tant qu'aucun jeton n'est depose sur `cartae`, `bridget-core` reste silencieusement en mode `disabled` (zero appel reseau).

## 3. Produire le rapport cout reel Bridget vs Kairn (hors-ligne)

```bash
python3 /Users/moi/Nextcloud/10.Scripts/64.bridget/scripts/kairn-cost-report.py \
  --db /home/moi/.cache/bridget-core/bridget.db \
  --format markdown
```
