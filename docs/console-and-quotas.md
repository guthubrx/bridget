# Web Console and Zero-Token Quotas

[English](console-and-quotas.md) · [Français](console-and-quotas.fr.md) · [Documentation](README.md)

Bridget includes a local web console (`bridget ui`) and a zero-LLM-token quota probe (`bridget usage` / `bridget_usage`) to watch live task graphs and convergence loops, inspect subscriptions (including previously observed inactive accounts), manage accounts across SSH-federated machines, update provider CLIs across the fleet and configure host updates from one interface.

## Launch the local web console

```sh
bridget ui             # Open the default console view
bridget ui activity    # Open directly on Live Activity & Task Graphs
bridget ui usage       # Open directly on Quotas & Subscriptions
bridget ui accounts    # Open on Accounts across machines
bridget ui machines    # Open on SSH Machines & CLI deployment
bridget ui settings    # Open on Fleet Settings, Appearance & Update policies
```

The console binds exclusively to `127.0.0.1`, issues an ephemeral session token passed via the URL fragment (`#bt=...` immediately stripped into `sessionStorage`), preserves the active view (`?view=...` + `localStorage`) and quota filter across page reloads, provides a collapsible vertical icon rail (`60px` compact or expanded with live machine status), and centralizes **System**, **Light**, and **Dark** themes under **Settings**.

---

## Live Activity & Task Graphs (`bridget ui activity`)

![Bridget Web Console — Live Activity, Task Graphs & Convergence in dark theme](assets/console-activity-dark.png)

- **Logarithmic DAG & convergence timeline**: every graph step renders as a card whose width scales logarithmically with its duration, connected by dependency and conditional (`Plan B` / `si échec`) edges.
- **Color = status, motif = phase**: solid bars mark code production, pill ticks mark zero-token deterministic **Gate** checks, diagonal hatches mark orthogonal cross-provider **Verification**, and amber hatches highlight **Revisions** resolved on a later iteration. Hovering any segment opens an opaque detail card with exact timing, commit, verifier verdict and blocking points.
- **Anchored step inspector & Replay**: click any node to inspect its iterations, gate command, tokens, estimated cost, prompt/result excerpts and shared blackboard entries; toggle **Replay** to scrub through recorded timeline milestones, or open **? Légende** on the same bar.
- **Combinable chip filters, sorting & search**: filter workflows by combining chips (`Multi-nœuds`, `En cours`, `Échecs`, `Graphes`, `Unitaires`, engine selector, global search `⌘K`), remove active chips individually (`×`), and sort by recency, activity, duration or cost. Human cancellation is available directly from the header for active graphs and standalone tasks.

---

## Quotas & Subscriptions (`bridget ui usage` / `bridget usage`)

![Bridget Web Console — Quotas & Subscriptions in dark theme](assets/console-usage-dark.png)

Accounts are grouped by vendor and deduplicated across machines that share the same credentials:

- **Chronological pacing gauges**: every active 5h and 7d window displays its exact start and end dates/times, a `Maintenant` cursor along the window timeline, a hatched blue zone when usage lags behind schedule (`~XX % perdus`), and an amber overshoot zone when usage runs ahead (`à sec ~Xh avant`). Columns stay aligned (`5h` left, `7d` right; left stays empty when a plan has no 5h window), and multi-account vendor headers display a price-weighted remaining percentage when subscriptions have different monthly tiers.
- **Zero-waste arbitrage & 2026 provider plan presets**: click any plan badge (`Forfait ? ✎`) to pick a 2026 preset in one click (Codex `Free` to `Pro 500`, Claude `Pro` / `Team` / `Max 5x` / `Ultra`, Antigravity `Gratuit` to `AI Ultra 200`, Cursor `Free` to `Ultra`) or enter a custom monthly rate. In `Auto · Zéro gâchis` mode, Bridget scores accounts using real pacing lag, required hourly burn rate, expiring 5h windows, banked resets and monthly plan weight (applied before scoring), damping accounts already running ahead so lagging accounts catch up. On Antigravity, the `Gemini` and `Claude/GPT` pools are routed independently; in open auto-delegation, the yield score also balances across providers.
- **Model quality tiers & empirical guardrails**: a collapsible **Paliers de modèles & garde-fou qualité** panel is available directly on the Quotas screen (filtered by provider tab) and in Accounts to classify models into `Palier 1 · Élite`, `Palier 2 · Courant`, or `Palier 3 · Éco` and view 30-day first-pass / iteration guardrails.
- **Codex**: queries the local `codex app-server` protocol (`account/rateLimits/read` and `account/read`) with zero LLM tokens consumed. Displays remaining 7-day quota, hourly delta, reset countdown with short date for windows over 24 h, account email, plan badge, and banked manual resets with their expiration dates.
- **Antigravity**: runs isolated per-profile `/usage` probes (`agy -p /usage`) so multiple Antigravity accounts on the same host never leak state into each other, reports independent **Gemini** and **Claude/GPT** 5h/7d windows, and deduplicates by account email across connected machines.
- **Claude**: reads the local account status (`claude auth status`) and runs a zero-token OAuth usage probe (`GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1`) deduplicated to one request per unique account email with a 5-minute cache. Displays exact **5h** and **7d** remaining percentages along with banked manual resets and expiration dates.
- **Remembered inactive accounts (`Hors session active`)**: when you switch accounts on a provider, Bridget remembers the last observed quota snapshot and reset timestamps for up to 14 days so you can track when an inactive account refills, with one-click **Connecter** to switch back. Windows whose `resets_at` has elapsed automatically display as `100 % · réinitialisé` without extra network calls. Inactive remembered accounts are strictly isolated from routing decisions, capacity totals and low-quota alerts.
- **Cursor & GLM**: displays live connection status, editable plan badges, isolated profiles, and explicit locked macOS keychain detection (`keychain_locked`) with an interactive unlock flow inside the remote SSH login modal (see "Remote Mac keychain").
- **Machines matrix**: maps every host in the federation against each provider so you can see which account runs where and click any cell to connect or switch accounts.

### CLI and MCP commands

```sh
bridget usage                        # Compact terminal summary (uses 5-minute cache)
bridget usage --refresh              # Force fresh zero-token probes across hosts
bridget usage claude                 # Filter by provider (codex, claude, antigravity, cursor, all)
bridget usage --html > quotas.html   # Standalone HTML report
bridget usage --json                 # Structured JSON payload for scripts
```

Inside a registered agent session, the `bridget_usage` MCP tool exposes the same cached snapshot (`format`, `provider`, `refresh`) without spending model tokens.

---

## Accounts & Isolated Profiles (`bridget ui accounts`)

![Bridget Web Console — Accounts across machines in light theme](assets/console-accounts-light.png)

- **Connected identities summary & multi-machine view**: see one row per provider account across all machines (`Comptes connectés`), inspect connected, unauthenticated, disabled, or offline entries, and jump straight to credentials needing login via **Actions requises**.
- **Grouped multi-server OAuth login**: select individual rows or use per-provider shortcuts (`Codex partout`, `Claude partout`, `Antigravity partout`) to sign in or switch accounts across multiple machines in sequence from one flow.
- **Dedicated isolated profiles**: create isolated per-provider accounts (`Compte dédié (isolé)`) alongside primary accounts and toggle them on or off for fleet routing with a preview step before modifying the guarded registry.

---

## SSH Machines & CLI Deployment (`bridget ui machines`)

![Bridget Web Console — SSH Machines & CLI Deployment in dark theme](assets/console-machines-dark.png)

- **Fleet inventory**: inspect OS, architecture, Bridget daemon/worker version, SSH reachability, and installed provider CLIs (`claude`, `codex`, `agy`, `agent`) with upstream version checks.
- **Fleet-wide & per-client CLI updates**: trigger official CLI installation or updates per host, across all outdated clients (`Tout mettre à jour`), or targeted by provider across all reachable servers (`Par client (tous serveurs)`), with checkbox selection and live progress output.
- **Federation lifecycle & macOS keychain diagnostics**: add or remove SSH workers (including offline cleanup of local federation entries) and detect locked or auto-locking macOS keychains on remote hosts with targeted remediation.

---

## Fleet Settings (`bridget ui settings`)

The **Settings** tab centralizes:

- **Appearance**: switch between **System**, **Light**, and **Dark** themes.
- **Per-host Bridget updates**: switch each machine between `auto`, `manual`, or fleet `default`, trigger a check, or start a verified release installation. See [Automatic updates](automatic-updates.md).
- **Fleet automation (`automanaged.json`)**: enable or disable periodic official CLI updates and additive model catalog synchronization across reachable hosts.
- **Routing policy**: pause or resume routing per machine or per connection and adjust `compilation_capacity` with preview confirmation.

---

## Privacy and Credential Boundaries

- **Local-only credential reads**: OAuth tokens and API keys are read strictly on the host that owns them; they are never logged, persisted in cache files, or transmitted over SSH.
- **Loopback isolation**: `bridget ui` listens only on `127.0.0.1` and never opens a public HTTP port.
- **Bounded cache**: usage snapshots are cached for 5 minutes and store only aggregate percentages, reset timestamps, and display labels.

## Remote Mac keychain

macOS locks the keychain separately for each SSH connection. Unlocking it once is not enough: the next connection finds it locked again.

The "Keep the password on this Mac" option is off by default. Bridget checks the password, then writes it on that Mac in `~/.config/bridget/keychain-password` (mode 0600) and reads it at the start of its sign-in and usage connections. The password is never stored on the machine that drives the fleet, in a log or in process arguments.

Limitation: the file is plain text. Anyone or any program acting as your user on that Mac can read it. Use this option only on a Mac encrypted with FileVault.

"Forget keychain password", in the machine details, deletes the file. If the session password changes, Bridget drops the old one and asks again.
