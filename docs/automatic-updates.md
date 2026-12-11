# Automatic updates

Bridget checks the latest stable release of the official guthubrx/bridget GitHub repository. The default is on. The Android Settings switch controls the phone and the registered Mac/Linux hosts. A disabled choice survives restarts. A disconnected phone keeps a dated, pending host choice; it does not claim the server received it.

## Release contents

A release uses one strictly increasing version, for example 0.6.0, and these assets:
- bridget-0.6.0-darwin-arm64.tar.gz, containing bridget-0.6.0-darwin-arm64/bridget;
- bridget-0.6.0-linux-x86_64.tar.gz, containing bridget-0.6.0-linux-x86_64/bridget;
- bridget-android.apk, signed with the installed application's signing key or an Android-verified successor.

The release API supplies each asset's SHA-256 digest and exact size. Missing digests or platform assets stop installation. Drafts, prereleases, arbitrary URLs, build identifiers and older versions are not update candidates. Publishing main alone does not publish an update. Publish all verified assets before making a release latest. A GitHub account able to replace releases remains part of the distribution trust boundary.

## Android

JobScheduler checks approximately every six hours, subject to Android battery/network scheduling. Opening the app also checks when due. The automatic path downloads into private storage, verifies size/digest/package/version/signing lineage and uses PackageInstaller. It waits while the app is visible or an operation is running. Android may require permission to install from Bridget and a system confirmation; the app exposes both. It never grants itself these permissions.

Switching off stops future automatic work and attempts to abandon an uncommitted automatic installation. An installation already committed to Android may finish. A failed version is not automatically committed repeatedly. Manual check and installation remain available. Association, conversations, drafts and receipts are not cleared. Android does not perform an automatic downgrade.

## Mac and Linux

The stable executable link is `~/.local/bin/bridget`. The embedded updater runs as a user service with Python3.9 or later: `bridget updates watch`. Its private `BRIDGET_HOME/update-host.json` contains `host` and `services`. Linux accepts the legacy roles core/mobile/worker and explicit Bridget unit names,
such as bridget-worker-ksstore.service. macOS also accepts com.bridget.worker.monordinateur.
No unrelated service name or command is accepted. Supervised services execute the stable link. Configuration contains no downloaded command.

[Adapter contract details](adapters/t3.md#note-50).

A per-host file lock permits one updater. Metadata is checked every six hours and an existing prepared candidate is reconsidered every minute. Downloading does not stop missions. Native activation obtains a common, durable 180-second barrier. Active or uncertain missions, admissions and commands defer activation. New deliveries receive update_in_progress while the barrier is held. A second host cannot activate concurrently.

The updater atomically switches the executable link, restarts only configured Bridget services, and verifies their loaded executable and the core version. A failed activation restores the prior link and checks the services again. A lost reply after the final release of the barrier never triggers a late rollback. Interrupted activation is reconciled before a further attempt. Recovery also requires the barrier; it never restarts services underneath new work.

Services and data use the existing OS account. The phone needs the explicit update-management grant and federation-wide access. Agent connections cannot use the mobile administrative role. The installation administrator grants this permission with bridget updates grant DEVICE in a terminal. The ordinary device scope is preserved.

Commands:
- bridget updates status: policy and dated host states;
- bridget updates check: request a new check;
- bridget updates auto on or off: persist the policy;
- bridget updates install 0.6.0: explicitly request that exact advertised version, including when automatic mode is off;
- bridget updates once: one host pass;
- bridget updates watch: persistent host watcher.

An exact manual target cannot silently select a different release. Turning automatic mode off also clears a queued manual target.

## Loaded clients and cleanup

[Adapter contract details](adapters/t3.md#note-51).

Only update-owned version directories are removed automatically, after a complete open-file inventory. The active executable, the rollback executable, other live versions, unrelated installations, evidence and unknown inventories are preserved. Build intermediates remain subject to scripts/build.py. Keep one verified rollback; do not erase a worktree or pending task to make an update possible.

The first rollout must install the update-capable binary and configure the watchers through the normal controlled deployment. The updater does not grant itself an exception to bootstrap an old daemon. See the session 179 delivery receipt for actual installed/active versions and any deferred component.

The update-management grant is stored in the private update policy, separately from legacy mobile device scopes. Revocation and expiry are still checked on every request. An older binary can therefore read the unchanged device scope after rollback.

A downloaded file is not an active version. An existing MCP process keeps its loaded code until a supported remount. Preserve session credentials. A different build ID alone does not prove that the daemon is older.

## Check provider clients before activation (209)

The candidate exposes bridget clients check, with --json for a structured report. It inspects local configured programs only, without authentication, model access checks or missions. registry_file identifies the namespace registry, or the default native worker registry when the former is absent. A custom installation can select its private registry through BRIDGET_CLIENTS_REGISTRY=/absolute/path/agents.json. This selection changes no file.

This release supports Claude Code2.1.280+ and Codex0.162.1+. The Claude floor follows the attested model rejection in208; the Codex floor follows the child-request reference schema in155. These are Bridget support floors, not guarantees for all future models.

Before stopping services, replacing links or activating, the installer and updater query **the candidate**. An old installed client yields client_update_required; an unavailable check yields client_check_unavailable. The report identifies the host, program, observed and required versions, and the required decision. Update status preserves it under client_compatibility. A missing client remains unavailable; it does not prevent installing Bridget alone.

Consent to Bridget updates does not authorize provider-client updates. Request separate consent, use the existing official installation mechanism, preserve accounts and models, rerun the check and qualify an authorized real launch. This check installs or upgrades no provider program. Opaque launchers and unreadable versions remain unverified. Existing tasks continue; only candidate activation on the affected host is suspended. A legacy candidate without this command remains unverified.

The versioned support policy records each floor’s provenance. Before reserving maintenance, the installed validator checks the candidate report against the full local inventory. Future floors may increase but cannot fall below known support floors; each client row must match the advertised policy exactly. If a probe ignores TERM, probe_stop_unconfirmed includes its PID. No SIGKILL is sent; automatic probes stay suspended until an explicit decision and a new bridget updates check.

Migration: the historical public0.6.3 package lacks this port. Manual installation preserves its historical behavior with an explicit warning, without claiming provider-client compatibility; --source installs current sources with the check. This path never overrides a refusal from the new check or a future package missing the port. Updater209 refuses unverifiable candidates before activation.

The OS host and machine_id remain distinct. A dedicated worker registry with one provisioned identity uses that identity for its inventory even when the OS host differs; no DNS-name equivalence is guessed. An unavailable scope stays unverified.


### Retained formats and manual installation

Before replacing the program, the current installer requests the candidate's
format report. The installed reader validates it with a fresh nonce and the
exact image digest. A missing command, oversized report, unreadable format or
changed image refuses installation before provider programs, profiles and
services. Keep tasks and receipts. The maintainer must qualify and load a
compatible reader; deleting data to force activation is not a recovery path.

The view reader supports incomplete preparations, pending files, fenced
recovery and retained references. It requires this format even while its own
view creation remains disabled. A rollback image must support those same
states. The historical0.6.3 package without this check retains only its first
installation path; it cannot replace a current controller. This check verifies
neither provider accounts nor model access.

An installed reader without the validation command blocks this manual installation. Use the native updater to qualify the initial reader; do not replace the program by hand. The installer source cache may already have been downloaded; no provider, profile or service setting has changed when formats are refused.

## Android publication gate

Publish Android through `scripts/publish-android.py`. It checks the APK package,
version name/code and verified signing certificate against the previous official
APK before uploading. The inspected private copy is the copy uploaded. A reused
older APK cannot be attached under a newer tag. No installation check is relaxed.

```sh
python3 scripts/publish-android.py --version 0.7.1 \
  --apk /absolute/path/to/signed/bridget-android.apk \
  --reference-apk /absolute/path/to/previous-official.apk \
  --build-tools /absolute/path/to/android-sdk/build-tools/35.0.0 --publish
```

Without `--publish`, this only verifies. Keep the reference APK outside Git.
The reference must come from the previous official publication, not from an
unverified local build. The tool keeps the current certificate; a future key
rotation requires its own qualification. It replaces only the APK and checksum.
Keep the existing Firebase application configuration when building.

For the existing Android 28+ signing lineage, signing uses V3 with
`--rotation-min-sdk-version 28 --v1-signing-enabled false
--v2-signing-enabled false --v4-signing-enabled false`. Reuse the production
keystore and the lineage which retains the historical permission capability.
Never generate a replacement signing key to fix a publication mismatch.

If assets of an existing tag were corrected, select **Check for updates** again
before downloading: this refreshes the digest cached by the application.
Do not uninstall the application to resolve a bad published package.

The production certificate fingerprint is pinned in the publication gate too.
A local reference signed by another key cannot authorize that key. Upload has a
600-second bound; after upload, both public digests and sizes must match before
success. Interrupted uploads remain unconfirmed and must be inspected first.
Use --verify-published to check an existing publication without uploading again.

## Federation coverage (224)

The same policy controls all participating hosts. Status includes every machine
known to the master, even without an update report. A missing report is
not_reported; a report older than three minutes is stale. Both remain visible
with the last observation date and a next action. They do not prove an update
service is installed or that the machine is offline.

Configure each host once through the local CLI, using its existing Bridget units:

    bridget updates setup --host ksstore --service bridget-worker-ksstore.service
    bridget updates setup --host ksstore --service bridget-worker-ksstore.service

Run each command on the named host. This installs and starts only its user update
watcher. It does not start or restart a worker or change the common policy.
A different existing configuration is refused, never replaced silently.
Mac/Linux service identities belong to private local configuration; they never
come from a release download or a phone request.

Then run bridget updates check and bridget updates status from any participating
host. Each watcher reads the shared policy, publishes its own state and performs
the existing verified activation when its safety checks permit it. Check does
not mean activation is complete. Updates remain serialized by the common barrier.
Windows is currently a client platform, not a native worker/update host.

Setup uses the same local update lock and refuses while a watcher or activation
owns it. It never removes a lock to proceed. An operator changing an existing
configuration must stop only the idle watcher through its native service first,
back up the configuration and use the existing atomic writer under that lock.
Setup releases the lock before starting a new watcher.

Android publication validation also supports an exact draft found through the
bounded official release list when its tag does not exist yet. assets_verified
only confirms the files; public_verified stays false until the release is public.
An uncertain upload is inspected with --verify-published before any new upload.

## Per-host update modes and fleet automation (`bridget ui settings`)

Each host in the federation can override the global automatic-update default
with an explicit per-host mode (`auto`, `manual`, or `default` to inherit the
fleet policy), stored in `updates-host-modes.json` and editable directly from
the **Settings** tab of `bridget ui` (see [Web Console & Quotas](console-and-quotas.md)).

The same **Settings** tab also manages `automanaged.json` (mode `0600`,
propagated to reachable hosts):

- **Official CLI updates (`cli_updates`):** periodically updates installed
  provider CLIs through their official installers without interrupting active
  missions.
- **Additive model sync (`model_sync`):** adds newly published provider models
  to fleet registries strictly additively, preserving existing entries and
  routing constraints.
