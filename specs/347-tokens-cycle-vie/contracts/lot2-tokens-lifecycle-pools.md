# Contrats d'interface : Lot 2 (BR-347-TOKENS-CYCLE-VIE)

## 1. Outil MCP `bridget_tool_schema`

### Schéma d'entrée
```json
{
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "description": "Mot-clé optionnel filtrant nom et description des outils Bridget."
    },
    "names": {
      "type": "array",
      "items": { "type": "string" },
      "description": "Jusqu'à 8 noms exacts d'outils dont lire le schéma complet."
    },
    "include_schema": {
      "type": "boolean",
      "description": "Inclure inputSchema complet dans chaque entrée retournée."
    }
  },
  "additionalProperties": false
}
```

## 2. Commandes RPC Bridget Desktop (`preload.cjs` et `main/network.mjs`)

### 2.1 `editThread({ id, patch })` (extension rétrocompatible)
- `patch` accepte désormais `snoozedUntil` (`number | null`, horodatage ms `>= 0`, plafonné à `now + 366 jours`, `0` ou `null` pour lever la veille) en plus de `title`, `archived`, `favorite`.
- Réponse : objet `thread` enrichi de `snoozedUntil` (nombre ms) et `serverFreeze` (`{ synced: boolean, dormant?: boolean, notice?: string }` lorsque `archived` change).

### 2.2 `context({ id, limit?, maxCharsPerItem?, totalBudget?, messageOffset?, textOffset?, snapshot?, beforeId?, detailed? })`
- Sans `detailed: true` (appels existants `await api.context({ id })`) : retourne directement la chaîne formatée bornée (`<= totalBudget`), préservant 100 % des appelants existants (`composer.mjs`, `picker.mjs`).
- Avec `detailed: true` : retourne `{ text, totalMessages, includedMessages, messageOffset, textOffset, snapshot, nextBeforeId, nextTextOffset, hasMoreMessages, hasMoreText, maxCharsPerItem, totalBudget }`.

## 3. Configuration `routing_policy` (`agents.json` / démon Bridget)

```json
{
  "routing_policy": {
    "machine_policies": {
      "poste-a": {
        "enabled": true,
        "max_concurrent_missions": 2,
        "telemetry": {
          "memory_available_min_percent": 20
        }
      }
    },
    "concurrency_pools": {
      "serveurs-contraints": {
        "max_concurrent": 3,
        "min_available_memory_percent": 22,
        "machines": ["poste-a", "poste-b"],
        "workloads": ["general", "compilation"]
      }
    }
  }
}
```

Reprendre le même `snapshot` pour parcourir les messages. Utiliser `nextBeforeId` comme `beforeId` pour remonter plus loin, ou `nextTextOffset` comme `textOffset` pour la suite du texte. Le serveur limite les deux recherches au fil demandé.
