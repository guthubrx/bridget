# Native delegation

[English](delegation-native.md) · [Français](delegation-native.fr.md) · [Documentation](README.md)

## Resume a closed mission’s conversation

Check `features.resume_task_id` in `bridget_capabilities`. Once the child has stopped, call `bridget_delegate` or `bridget_auto_delegate` with a new `request_id`, the next instruction and the previous `task_id` in `resume_task_id`. Use the same `cwd` and workspace strategy, either `shared` or `worktree`. For automatic routing, pass the current project HEAD in `expected_base_commit`. If cleanup removed the checkout, Bridget restores it at the same path on the retained branch, preserving its commits. The closed task keeps its result. The new task starts at round 1.

Only the owner can resume the conversation. The project, machine, connection, engine and model stay fixed. The advisor role follows the agent at admission, including a wake-up with fallback context. Only one mission can use the conversation at a time. Neutral readers and commit views are excluded. Local session identifiers are retained for up to 90 days and longer while in use. The engine may discard its history sooner.

After seven days, extended retention covers up to 512 tasks with confirmed session storage, including their descendants, subject to the overall limit. For a recovered worktree, check `workspace.salvage` in the task status for the Git reference and whether changes were restored. If the branch has advanced, compare the snapshot before continuing.

Check `session_resumed` in the receipt and then in `bridget_task_status`. A value of `null` means pending, `true` confirms a resume and `false` means no resume. If the engine cannot resume, Bridget refuses or fails with `resume_session_missing` before sending the instruction. To allow a fresh session, include `resume_fallback_context` in the request (65,536 UTF-8 bytes combined with `task`). Only then does Bridget prepend that context to the instruction for a fresh session. The engine receives this text. Avoid secrets.

Claude may confirm the conversation ID after the first instruction. Until then, `session_resumed` stays `null`. An ID mismatch fails the task with `resume_session_missing`. Once sent, the instruction is never repeated on a fallback thread. See [decision 288](decisions/288-reprise-conversation.md).

For other refusals, check ownership and eligibility (`resume_task_unavailable`), shutdown and other active missions (`resume_task_active`), the original account and model (`resume_route_unavailable`) or the presence of the shared directory or worktree branch (`resume_workspace_missing`). If the path or branch no longer matches the recorded worktree (`workspace_path_unsafe`), check the Git worktree list before retrying. Bridget leaves an occupied directory untouched. To retrieve a receipt after disconnection, replay the exact arguments including the context.

## Continue admitted work — version 0.8.8

A newly admitted mission keeps its authority after its originating conversation
turn ends. Recovery uses the same task. Native cancellation and revocation still
apply. New missions and new rounds require current authority; historical tasks
are not promoted when read.

Keep the exact request key and arguments after a disconnect. An early registration
failure may recover within its original deadline. Once recorded, read the receipt
of the same request. A new key can duplicate work. Task status and cancellation
remain available by key independently of a large retained history.

Placement checks tools in recognized commands and the effective child profile.
A profile without a shell is not a broken model. Read commands may run under a
read-only policy; known build writes require a profile that permits those writes.
Explicit human constraints remain applied. Bridget does not install tools to
satisfy them.

Already authorized local folders need no second mirror. A non-Git source may serve
a general/shared mission when native file authority covers it. Remote execution
still requires a verifiable mapping. Views and worktrees no longer fail solely
at 32 GiB or 128 folders. Physical storage and bounded metadata still matter;
an available-space check does not reserve disk against concurrent writes.



In bridget_capabilities, providers and their can_run verdicts describe only the origin machine named in providers_scope. A local refusal does not establish that a server lacks the program. For automatic remote delegation, read fleet.options and use its exact machine_id, engine and model. These options are declared and enabled; eligibility=not_checked means admission must still check permissions, preparation and access. Do not invent a machine alias for a missing option. Do not restart a task with an unknown outcome to refresh this catalogue.

Bridget owns its task engine. It creates and stores native tasks through its CLI
and MCP contracts. Manage each existing task through the engine that created it.

## A short workflow

From a registered parent agent:

```sh
bridget delegate --catalogue --json
bridget delegate 'Review the tests and report concrete risks.'
bridget task wait '<task_id>' --timeout 120 --json
bridget task status '<task_id>' --json
bridget task ack '<task_id>' --json
```

Use the official `bridget_auto_delegate` MCP tool for automatic fleet admission.
Let Bridget choose every unspecified machine, engine, connection, model and
effort. Preserve explicit user constraints. `bridget_delegate` is the explicit
native-provider interface; it is not a substitute for an unavailable automatic
admission path.

A shape example for automatic remote admission is below. Replace placeholders
with the real attested source path and full source commit before use:

```json
{
  "request_id": "contract-review-01",
  "task": "Read the contract and report defects with evidence. Do not modify files.",
  "cwd": "/absolute/path/to/project",
  "machine_id": "worker-machine-id",
  "posture": "discovery",
  "workspace": {"strategy": "shared"},
  "expected_base_commit": "<full_source_commit>"
}
```

Choose the source and destination separately. `cwd` is the absolute source
directory on the calling parent's machine. `machine_id` selects the destination;
it does not change what `cwd` means. For example, a parent on macOS targeting a
Linux worker must keep its macOS source path. Bridget maps that path to the worker.

`expected_base_commit` must contain the complete Git object ID: exactly 40
hexadecimal characters (SHA-1). Abbreviated IDs and branch names are refused before
admission. For Shared, resolve HEAD in the source directory. For Worktree, resolve
`workspace.base_ref` there (HEAD when absent). Preserve the recorded request and
its result before correcting a refused call; never change an admitted envelope.

The exact schema and available combinations come from the loaded MCP catalog.
A documented feature is not evidence that an old process has loaded it.

For direct messages, `project_unknown` in `project_warnings` is an advisory,
not a refusal. `in_flight` does not confirm that the child has processed the
message. After a native task has returned its result, use
`bridget_task_continue` for another round only if its status is continuable.

## Identity, permissions and catalog

The parent needs a live attested identity and project. It cannot choose its
identity in tool arguments. An agent launched as plain `codex` is not registered
just because Bridget tools appear in its configuration. Use the wrapper or the
host's supported attestation path.

`bridget_capabilities` describes the current parent and declared providers.
The CLI catalog can also be read by a human without creating an agent:

```sh
bridget delegate --catalogue
bridget delegate --catalogue --machine worker-machine-id --json
```

`--machine` filters catalog reading; `--machine-id` constrains a mission.

| Catalog field | Meaning |
| --- | --- |
| `can_run` | At least one posture passes the current verdict for this parent. |
| `constraints` | Reasons that limit availability; some quota information is advisory. |
| `checks.binary` | Binary check result. |
| `checks.auth:false` | Provider authentication was **not tested**. |
| `quota` | Observed windows, or unknown. |
| `verdict_context` | The attested context and scope used for this view. |
| `cwd_root`, `cwd_scope` | Authorized directory scope, not an arbitrary Git root. |
| `delegations_halted` | Human global admission control. |

The admission verdict remains authoritative. Catalog and admission are comparable
only with the same parent, posture, directory, scope and unchanged state.
A catalog cannot prove that a new remote account has credentials or credit.

Posture omitted means inherit the parent's proved policy. `discovery` restricts
the child to read-only work. `development` permits writing only if the parent
and target can preserve the policy. Omission is not a grant.

- Codex to Codex preserves approval, sandbox and network policy.
- Codex to Claude/compatible write execution requires a compatible full-access
  parent with approval policy `never`; `workspaceWrite` cannot be silently
  widened to full access.
- Claude/compatible inheritance requires matching observable launch/profile
  settings and the supported directory relationship. Changed settings are refused.
- Unsupported policy mappings fail closed with the relevant permission or
  confinement code.

A discovery child may have file-reading tools without a shell. Do not make
`git rev-parse` a mandatory read-only recipe step unless that child actually
has shell access.

`cwd_scope:project` uses the effective authorized root. `root` denotes an
explicit human grant. `same_project` can denote an externally attested project
without a grant; it does not invent a writable root. An unrelated repository
remains outside scope.

Legacy unproved discovery may require `bridget delegate-grant` from a human
terminal. Attested inherited delegation does not require an additional grant.
MCP never creates human grants, and revocation remains authoritative.

The user can appoint an agent they launched themselves as an advisor with
`bridget advisor grant "$AGENT" [--scope project|all]`, from a human terminal. An
advisor may steer, interrupt and reorder the queue of agents in scope, and stop their
missions by passing the agent ID to `bridget_task_cancel`. It cannot appoint others,
widen permissions, own missions or bypass the general pause, and its sub-agents do
not inherit the role. Use `bridget advisor revoke "$AGENT"` to remove it at once.
The catalogue reports `advisor_scope`.

Run `bridget desktop-access full` in a human terminal to give agents started from
Bridget Desktop full access to every current and future project on that host. Agents
cannot take this decision. `bridget desktop-access off` revokes it and stops new
dispatches. Missions requested as read-only stay read-only.

A registered operator client needs an explicit project mandate on its own host.
Verify its identity and the canonical repository path in a human terminal.
Run `bridget delegate-grant "$CLIENT" --cwd "$REPO" --posture discovery --operator`
for read access or use `development` for changes within the project. The catalogue
reports `operator_grant`. Network access and unrestricted execution are excluded.
Use `--revoke` in place of `--operator` to revoke. A replacement invalidates pending
dispatches tied to the previous decision. Admitted requests keep their original receipts.
After a disconnect, verify the grant and the receipt before taking another action.

## Fleet selection and accounts

Five constraints are independent: engine, model, machine, connection and effort.
A connection is an account/environment on one machine, not a model. Model and
effort names must match the declared catalog. If a provider has no effort control,
do not invent a default such as medium.

`workload` is `general` by default or `compilation` explicitly. There is no
keyword-based workload inference. `project_id` selects an authorized remote
mapping; when omitted, unique mapping resolution and supported automatic
preparation apply.

The routing policy uses admissibility and bounded facts, then optional configured
decision-service/lightweight selection, then deterministic scoring. Decision
levels may only choose admissible combinations. They do not perform the mission
or gain tools, account access or permissions.

Private policy includes `enabled`, `automatic_axes`, `fixed_values`,
`connections`, `model_catalog` and `machine_policies`. Decision budgets are
bounded; stale telemetry stays unknown. Turning off an optional decision service
does not authorize an undeclared provider or silent V2-to-V1 downgrade.

Quota observations are scoped to the actual provider profile/instance.
Included quota at 100% does not necessarily mean Codex cannot run: usable
attested credits and an open spending control can permit it. Unknown credit
does not. Another account's balance cannot authorize this one.

The explicit native interface can accept an ordered `fallback` list of one to
three distinct `{agent_type,model,effort?}` alternatives. It applies only to
documented replaceable pre-admission reasons, not permission widening, workspace
changes or every failure. `substitution` records requested/selected targets,
reason and attempts. Exact replay keeps that choice. No fallback is inferred
after a task has been admitted.

## Request identity and task state

Keep the request key, complete arguments, task ID, child/mission references and
decision receipt. If the response is lost, inspect or replay the **same request**.
A new key can create another mission. Changing the source commit or any other
argument under a known key yields `envelope_mismatch`.

The CLI `delegate` freezes the expected source commit itself. It does not accept
`--expected-base-commit`. MCP automatic admission and the technical
`auto-delegate` path accept `expected_base_commit` explicitly.

Native states include `queued`, `starting`, `mission_pending`, `working`,
`waiting_for_children`, `cancelling`, `result_available`, `failed` and
`cancelled`. Read `work_state`, `error`, `error_message` and
`error_recovery` together with `status`. Historical preparation failures can
retain a queued status while the projected work state is failed.

A transport timeout is not proof that the provider never received a mission.
In particular, an uncertain remote Release can later reconcile to a real result.
Do not cancel, duplicate or replace it solely from the initial error text.
The message follows the evidence for that same task: unknown start, recorded
delivery attempt, available result, or pending/completed cleanup. The initial transport code
is retained; it does not override a later result.

A published result is immutable for its round. A turn ending alone does not
publish one. Active descendants can delay a parent's result. A result does not
mean commits were merged, deployment succeeded or the child process is stopped.

## Workspaces and exact Git revisions

Omitted `workspace` keeps the shared-directory behavior.
`{"strategy":"shared"}` requests it explicitly; these are different envelopes.

A separate worktree can use:

```json
{"strategy":"worktree","base_ref":"<full_source_commit>","branch":"review/contract-01"}
```

The base defaults to HEAD if omitted. A requested branch must be new; otherwise
the default is `bridget/<task-id-prefix>`. The child checkout is created under
`.worktrees/<task-id-prefix>`, preserving an authorized subdirectory offset.

For Shared Git, `expected_base_commit` is the source checkout HEAD.
For Worktree, it is the resolved `workspace.base_ref` commit, which can differ
from the parent's current branch. A same-named branch on the remote host cannot
replace the frozen SHA. Uncommitted files, ignored files and uninitialized
submodules are not copied.

Creation prerequisites are checked **on the target**. They include a supported
Git version (2.44+ for the documented worktree path), a non-bare repository,
safe paths and a repository-local ignore rule for `.worktrees/`.
A global ignore alone does not qualify. Unsupported executable filters,
configuration includes, partial-clone/LFS arrangements or target
`worktreeConfig` can be refused. Source-side `worktreeConfig` alone does
not establish that the remote target is unsupported.

The catalog's supported posture/provider/workspace combination is authoritative.
Discovery worktree support must not be inferred for every provider pairing.
A workspace-write child may modify files but lack permission to commit to the
common Git directory.

### Automatic remote preparation

On an installed SSH federation, the helper can prepare a missing repository
at the requested committed revision without requiring publication to GitHub.
It needs Python and Git on both machines. It reuses local SSH keys without
copying them.

Mappings are published after preparation, reread and frozen in admission.
The worker rechecks identity, permissions, Git state and availability.
A linked checkout uses the common repository for project identity and its real
checkout for revision/preparation. It must not advance the main checkout merely
because a child worktree uses another commit.

Transfers use a Git bundle. For diverged histories, a locally known common
ancestor is usable as an exclusion only after remote presence is confirmed.
The receiver verifies prerequisites again before import. If no usable common
base is established, a full-history bundle can still be necessary.

An existing checkout is not overwritten by transfer. A clean, unoccupied Shared
checkout can fast-forward during worker Prepare. Dirty, busy or divergent
checkouts are refused. A missing commit can be imported from an already
configured local mirror; unavailable objects remain a prerequisite failure.

Automatic V2 admission has a 600-second client budget for preparation. Helper
timeouts identify their operation, such as SSH, bundle export/verification/import
or worktree creation. A timed-out creation with an incomplete receipt must be
reconciled before retry: absence of a task ID is not proof that nothing happened.

### Workspace receipts and cleanup

The receipt records base, branch, path and state. Result inspection adds HEAD,
commit count, recent commits (up to 50), dirty state and whether HEAD is still
on the expected branch. A failed inspection leaves facts unavailable; it does
not invent a clean checkout.

`kept` means files and branch remain. It does not mean a task is active.
A new round refreshes current workspace facts; older published results remain
unchanged. `shared_writers` warns about another active writer without blocking it.

Bridget does not commit, push, merge divergent branches, rebase, create a PR or
delete the user's worktree. Integrate and preserve authorized work before
removing a clean, unused checkout and deleting a merged branch. Do not force
past a dirty/unmerged refusal.

| Refusal | Useful next step |
| --- | --- |
| `workspace_git_unsupported` | Check the target Git version. |
| `workspace_not_git` / `workspace_repo_unsupported` | Inspect the actual target repository and supported configuration. |
| `workspace_base_unavailable` | Establish that the exact commit is available. |
| `workspace_branch_exists` | Choose a new branch only for an authorized new request. |
| `workspace_dir_not_ignored` | Add a repository-local ignore for `.worktrees/`. |
| `workspace_dirty` / `workspace_busy` / `workspace_diverged` | Preserve existing work; resolve that concrete condition. |
| `workspace_limit` | Review retained worktrees; do not delete active work. |
| `project_mapping_unknown` / `ambiguous` / `mismatch` | Inspect the attested source and target mapping. |
| `project_preparation_*_timeout` | Inspect the named phase and durable preparation receipt. |

The historical worktree path reserves at most 32 distinct paths, including
in-progress reservations.

## Deliver work across machines

1. Choose the authorized repository, source commit and target. Supply the exact SHA.
2. Let supported preparation establish that revision and report its actual checkout.
3. Let the child commit/push only its assigned branch when the mandate permits it.
4. Have one integrator inspect results, fetch and integrate the child branch,
   then push and verify the published SHA.
5. Update other durable clean copies with a verified fast-forward. Preserve
   dirty or divergent copies instead of forcing them.
6. Clean only resources confirmed unused after work and evidence are retained.

[Adapter contract details](adapters/t3.md#note-38).

## Wait, read and acknowledge

```json
{"name":"bridget_task_wait","arguments":{"task_ids":["<task_id>"],"wait_timeout":600}}
```

A task wait accepts 1–16 distinct owned task IDs and an integer timeout of
1–3600 seconds (default 600). An unknown, purged or foreign task refuses the
whole call. The result separates `ready` and `pending` in input order and
reports `timed_out` and `waited_secs`.

Wait returns for a terminal result or an actionable parent question.
A timed-out wait **does not cancel the task**. Ready entries omit the full
result; read it through `bridget_task_status` or the result message.

A daemon shutdown can interrupt a read with `daemon_unreachable`. After an
unacknowledged mutation, the transport keeps `outcome_unknown`: the command may
have run. Wait for the connection to return, then read `bridget_task_status`
with the same `task_id`. Without a task ID, retain the admission `request_id`
and all arguments to recover its outcome. Do not create a replacement request
while the original outcome is unknown. Existing bounded admission recovery
keeps the same key.

With client196, a transport failure from `bridget_task_wait` triggers one new
read of the same task IDs, with a 1-second wait. Identity, ownership and permission
checks run again. Success includes `read_recovery` with
`cause: daemon_read_unavailable`, `initial_wait_secs` and `recheck_wait_secs: 1`.
This observation can be newer than the first read. Native denials and host
cancellation do not trigger recovery. A second transport failure returns
`task_wait_read_unavailable`: read `bridget_task_status` for the same tasks, then
report the code, time and task IDs to the maintainer if it persists. The exact
latency cause remains unknown until measured. No mission, round or cancellation
is replayed. Other tools are unchanged. The running client must have loaded this
code; installing a file does not reload an old process.

For `t3_session_unavailable` with `binding_transport_unavailable`, `primary_absent`
or `primary_not_live`, wait for the thread's Bridget link to reconnect and retry
the read. A `bridget_session` attestation alone does not prove this link is back.
If the refusal persists, report its code and retain the request. Do not change
permissions or recreate the mission. Credential and instance mismatches still
refuse without this transient recovery advice.

Status includes a bounded `summary` (2048 UTF-8 bytes), `summary_truncated`,
`result_bytes`, the detail-tool reference and completion `mailbox`.

| Mailbox state | Fact |
| --- | --- |
| `pending` | Result/failure notice prepared, not dispatched. |
| `claimed` | Dispatch engaged; delivery not proved. |
| `delivered` | Transport acknowledgment proved. |
| `acknowledged` | Parent explicitly declared reading it. |

```json
{"name":"bridget_task_ack","arguments":{"task_ids":["<task_id>"]}}
```

ACK accepts terminal results/failures, not cancellations or unfinished tasks.
It writes the read declaration once and returns `acknowledged` / `already`.
It does not change message delivery, cleanup or retention. Reading and waiting
alone write no acknowledgment. A result can appear both in a wait response and
as its normal message.

For a tracked message sent with `reply:true`:

```json
{"name":"bridget_request_wait","arguments":{"request_id":"<send_request_id>","wait_timeout":600}}
```

Only the sender can wait. `open` plus `timed_out_wait:true` means the wait
expired while the request stays open. `timed_out` means the request's response
deadline passed. `answered` can contain a 1024-byte summary; an older/unavailable
reply can instead report `reply_unavailable`. `cancelled` reflects explicit
request cancellation. Wait never resends the request.

There are at most four waits per MCP process and 64 in the daemon. The
`wait_v1` capability is required. Keep the chosen wait below the host tool
timeout. After a daemon/connection failure, repeat the read-only wait rather
than resubmitting work.

## Continue the same child

Request `keep_alive_secs` at admission (60–7200) to retain a child after its
result. `idle_deadline_at` begins when that result is sent. A read does not
extend it.

```json
{
  "name":"bridget_task_continue",
  "arguments":{
    "task_id":"<existing_task_id>",
    "request_id":"contract-correction-round-2",
    "task":"Correct the two reported defects and return verification evidence.",
    "brief":{
      "objective":"Correct the reviewed contract",
      "summary":"The first round identified two defects. Apply only those corrections."
    }
  }
}
```

Use a new request key for a **new round**, then keep it and its arguments
unchanged on retry. At most eight rounds are allowed. Child, instance,
directory, model and posture remain. Each round has a distinct mission/result.
The current result becomes empty when the next round opens; prior results
remain in their messages.

`continuable:true` is not a promise that a later call will pass fresh checks.
The guard, child presence, rights, pause and round limit are rechecked.
Compatible the desktop adapter provider-session renewal does not change task ownership; a
different permission policy still fails. A terminated execution cannot be
revived merely by changing its request key.

[Adapter contract details](adapters/t3.md#note-39).

`brief` requires objective and summary, with optional findings, decisions,
questions, next steps, references and limits. The rendered brief is bounded
to 16,384 bytes without truncation. Cited sources are not read or verified by
Bridget. Send the useful correction context rather than an entire transcript.

After the final result, cancel that task to close its guard. The result and
workspace remain. Guard expiry, parent cleanup or daemon restart can also end
continuation. A retained child occupies capacity until its stop is confirmed.

Common refusals: `keep_alive_not_enabled`, `keep_alive_ended`,
`round_in_progress`, `result_delivery_pending`, `round_limit`,
`remote_execution_ended`, `remote_execution_unconfirmed`,
`permission_not_inherited`. Use their specific recovery message; do not
interpret all of them as a request for broader rights.

### After the eight-round limit

`round_limit` prevents another round on that task. `continuable:true` describes
the retained guard; it does not override the limit.

Preserve the result, commits, untracked and ignored files, and useful packages.
The owning parent then closes the guard with `bridget_task_cancel`. On
`result_available`, the result and worktree remain. Check status after closure:
`continuable:false` alone does not prove that execution stopped.
`task_active` or `stop_unconfirmed` require stop confirmation;
`report_unavailable` requires inspection before proceeding. Do not remove a
directory to pass the limit.

After confirmed closure, a follow-up within the existing mandate uses a new
admission, request key and child. Its brief cites the previous task and result.
To start a new worktree from retained commits, first make the full commit
available in the parent's source repository. Use the same SHA for
`expected_base_commit` and `workspace.base_ref`. This neither moves the old
worktree nor copies its untracked or ignored files.

Do not reset the round counter or reuse the child's identity. A new key cannot
reopen the refused ninth round. If the scope changes or stop/preservation is
unconfirmed, obtain the owner's or user's decision before a new mission.

## Child questions and approvals

`child_requests` defaults to `deny`. `forward` supports only declared
Codex request forms and is frozen in the task envelope. It does not enlarge
permissions or make an approval-policy `never` provider ask for approval.

A structured, non-secret user-input request goes to the direct parent.
Supported command approvals go to an attested human within the frozen policy.
The parent cannot approve actions. Unsupported file changes, permission grants,
stdin requests or third-party MCP forms are refused.

```json
{
  "name":"bridget_task_respond",
  "arguments":{
    "task_id":"<task_id>",
    "request_id":"<child_question_id>",
    "decision":"accept",
    "answer":{"<question_id>":["<answer>"]}
  }
}
```

Answers map question IDs to string arrays and are limited to 8 KiB.
`decline` and `cancel` omit `answer`. The provider envelope is generated by
the transport; do not submit it in place of Bridget's answer object.

Parent questions have up to 600 seconds; human decisions up to 3600 seconds.
Neither may exceed the mission deadline minus 30 seconds. Too little remaining
time returns `deadline_too_close`. Status exposes pending questions and recent
outcomes; a decision recorded does not prove it was delivered.

During pause, responding is refused. An invalidated approval is not replayed
after resume. A quoted `cwd` is unverified display data, not proof of confinement.

## Deadlines, pause, cancellation and retention

`reply_timeout` is an integer from 60 to 86,400 seconds, default 3600.
Omission and an explicit default are different envelopes. A child's explicit
deadline cannot exceed its parent's effective remaining time.

The mission deadline begins with admitted mission delivery, not provider startup.
The transport receives this native mission deadline, including when it exceeds the provider's default turn timeout. Re-reading a delivery does not grant a fresh time budget. Ordinary messages keep their provider timeout.

Business time excludes qualifying pause/quota intervals; a caller's wait budget
continues. A raw `mission_deadline_at` alone is therefore not always the
effective remaining duration.

During pause, new admissions are refused but exact replays, catalog, status and
waits remain available. Tasks can report `suspended:true` without changing
native state. A previously submitted startup can still reach its startup
deadline. Results already acquired and cancellation remain possible.

Ordinary crash recovery retains task/mission identity and permits at most two
recorded resume decisions. It does not make an ended guard continuable or
erase uncertain delivery.

After a deadline failure, status includes `error_message` and `error_recovery`.
A `failed` task is not continuable, even if keep-alive was requested. An exact
admission replay reads that task; it does not restart it. Wait for stop confirmation
and the workspace report, retain commits and partial outputs, and check for detached
business processes. A separately authorized recovery mission needs a new request ID
and an explicit brief to reuse those outputs and finish only the remaining work.
Bridget does not roll back effects or restart production automatically.

Cancellation checks that all descendants are managed and stoppable before
stopping them, descendants first. An unverifiable precheck stops none.
Confirmed stops remain durable if a later stop fails. A task can stay
`cancelling` with `native_cancel_unverifiable`; that is not confirmed cleanup.

For a cancelled remote launch that has no command receipt, a compatible master
and worker can close the exact command with `FenceUnstarted` after `Cancel`
returns `UnknownExecution`. This requires a cancelling task with no mission
issued and a known command, instance, generation, placement and deadline. Only
`StartFenced` confirms durable closure against a late Start; no provider is
started. An absent receipt, lost reply or old worker leaves cleanup unconfirmed.
Read `error_cause` and `error_recovery`; retain the task, request key and outputs.
If `worker_start_recovery_v1` is unavailable, ask the maintainer to qualify and
load compatible binaries through admitted maintenance. Do not force a restart,
edit storage or create a replacement mission.


Capacity limits are 128 active tasks and 16 active children per instance.
Retention is at most 4096 tasks, purged by complete root trees. Age maintenance
targets trees older than seven days, up to 128 per hourly pass; capacity pressure
can remove eligible older trees sooner.

Active tasks, incomplete cleanup, guards, missing result-delivery acknowledgments
and live fleet instances prevent purge. A read ACK is not a delivery ACK.
After purge, status returns `task_unavailable`; the request key returns
`request_expired` for the retained 30-day tombstone period.

Some definitive admission refusals also persist for 30 days:
`cwd_outside_parent_project`, `cwd_unavailable`, `model_unavailable`,
`effort_unavailable`, `agent_type_unknown`. Exact replay returns the
recorded refusal. Pause and transient permission failures have distinct rules.
Never infer no admission solely from a missing first response.

## Optional usage-limit recovery

`resume_on_limit:true` opts in; absent and false remain off and are different
envelopes. A qualifying observed exhausted window must reset in the future,
within six hours. At most two quota rounds are retained. A global Codex limit
flag without supporting window facts is insufficient.

Status reports `quota_wait` with `waiting` or `relaunching`.
The same task, mission, provider, model, effort, definition and inherited
permissions are retained. Fallback is not rerun. A dispatch reservation is
not an ACK, and an ACK is not business success.

The quota wait overlaps pause intervals without double-counting. It stops
freezing child business time at reset plus 30 seconds; parent time is not
extended. Cancellation prevents recovery. Final errors include `usage_limit`,
`native_relaunch_failed` and `native_refusal_uncorrelated`.
Temporal quota correlation is not proof that quota caused the failure;
repeating work can repeat external effects.

## Human controls

```sh
bridget control delegations
bridget control delegations --state all --limit 100 --json
bridget control delegations cancel '<task_id>'
bridget control halt-delegations --reason 'Human review'
bridget control halt-delegations --reason 'Stop new and active work' --cancel-active
bridget control resume-delegations
bridget control status
```

These use attested human authority; mutations require an interactive terminal.
An agent cannot gain it by declaring a human name. Halting admissions is
durable and distinct from pause. Without `--cancel-active`, existing tasks
remain. Resuming admissions does not lift pause.

A cancellation count records targeted trees, not stopped processes.
Command replay returns its prior receipt without cancelling later tasks.
Catalog/status/cancellation stay available while admission is halted.

Discovery children can use only their allowed read/own-state MCP surface.
Sending, publishing, thread writes and further delegation remain refused.
A shell or another identity is not a workaround.

## Wakes and missed facts

Check the loaded capabilities before use. `bridget_wake` supports
`schedule`, `list` and `cancel`. Targets are self, an agent UUID or a thread
UUID. Intervals start at 60 seconds; calendar schedules use daemon-local
`HH:MM` and distinct weekdays 1–7. Labels are at most 2048 UTF-8 bytes.

The optional `probe` runs on the machine hosting the Bridget coordinator.
It runs `argv` without a shell. The program and any files it opens locally
must be accessible from the coordinator. `probe.cwd` is an absolute directory
visible from that same machine and defaults to the daemon's working directory.
`target` selects the wake recipient. To monitor a directory that is only
accessible on a worker, use a remote read check already authorized from the
coordinator.

Each `probe.argv` entry is limited to 1024 UTF-8 bytes. Bridget rejects control
and invisible formatting characters, including line breaks and tabs. For a
multiline script, pass the interpreter the absolute path to the script on the
coordinator, for example `["/usr/bin/python3", "/absolute/path/check.py"]`.

Schedule creation is not idempotent: if its response is lost, list before
creating another. Limits are 16 schedules per owner and 128 total, including
retained cancelled entries. Scheduling self can be own-state work for a
discovery child; targeting an agent/thread remains a send.

CLI one-shot wakes use an explicit stable ID on retry. They do not launch an
offline model. Prepared/deferred states do not prove delivery. Unknown delivery
is not automatically resent. Thread receipt proves a contribution, not reading.

Pause delays future scheduling; an interval catches up only its latest due
occurrence. A fixed time more than 600 seconds late is skipped. Nonexistent
local times are skipped; repeated times use the first matching UTC instant
once per calendar date. Delegation halt does not cancel wake schedules.

`bridget_events` with `action:"missed"` reads retained facts using optional
`after_seq` and `limit`. It neither deletes facts nor advances acknowledgment.
Retention is bounded (8192 global facts, 64 per subscription, seven days);
oversized facts and evictions produce explicit gaps rather than invented text.

Return summaries aggregate counts/types/time windows and gaps, not full private
event bodies. Only a correlated delivery ACK advances a prepared summary's
threshold. Facts never observed cannot be reconstructed.

## Diagnose a refusal without duplicating work

Keep the complete receipt outside public Git. Distinguish:

- **Before admission:** no task ID, but a lost response can still leave an
  unresolved durable request.
- **Preparation:** missing Git objects, unsafe/dirty checkout, mapping or storage
  failure. `StoreUnavailable` alone does not prove disk full.
- **Startup/reservation:** an admitted task may exist without a delivered mission.
- **Release:** a lost acknowledgment can coexist with provider execution.
- **Continuation:** expired guard, ended execution and changed permissions are
  separate conditions.

Use status and the recorded recovery instruction. Preserve worktrees and unknown
outcomes. Do not manufacture another mission, change provider or widen rights
to make a refusal disappear.

### Understanding a candidate refusal

Read the request outcome in detail.admission first. The detail.probe_checks view gives a verification and a human decision for each distinct closed refusal code. It applies to the candidates of this admission. Other authorized work follows its own state.

The observed code stays in detail.reasons. underlying_cause=unobserved means that the more specific cause was not recorded. A capability refusal does not prove a missing program or an unsuitable subscription. Compare the declared settings and the capabilities actually negotiated on the same target. A worker ResourceLimit does not identify which limit was reached. Only the candidate resource_limit establishes a full inbound queue at probe time, without proving its current state.

Resolve every reason before considering a replay. A drained queue does not resolve a dirty workspace or an active guard. Preserve the key, envelope and any known task. Replay requires not_recorded, every cause corrected and all concurrent calls finished. A durable refusal stays closed. This guidance performs no cleanup, target change or replacement mission.

### Worktree count limit

A candidate refusal with `code: workspace_limit` means Bridget reached its limit
of 128 registered Git worktrees under the target checkout's `.worktrees` directory.
Retained and nested worktrees count too. This is not a disk-space diagnosis or
a claim that the application repository has uncommitted changes.

The refusal includes `message` and `recovery` in `detail.reasons[]`. Inspect completed missions and
preserve their results before removing unused worktrees. Do not delete active
work or change the request key, base commit or provider to bypass the check.
After verified cleanup, replay the same envelope; admission is re-evaluated.
Bridget does not clean or replay automatically. Older peers retain the generic
`workspace_unavailable` response.

#### Cleanup routine

Plan cleanup before the project reaches 96 worktrees. The task owner first closes
the completed task, then integrates or preserves its commits. Archive generated
outputs and evidence, including ignored files: a clean Git status alone is not
enough. Recheck task activity and Git state immediately before each removal.
Use `git worktree remove` without `--force` and retain the branch. Keep active,
modified, locked or unmerged worktrees, and parents containing other worktrees.
This is an operator routine; Bridget installs no periodic deletion job.

### Source Git preflight failure

`workspace_base_preflight_failed` reports a failed source check in shared mode
or when no workspace mode is supplied. Its `detail.message` and `detail.recovery`
explain the source/destination distinction without exposing raw system or Git
errors. On the parent's machine, check that `cwd` exists and is readable, then
run `git rev-parse --show-toplevel` and `git rev-parse HEAD` there. A successful
SSH check on the destination does not validate this source. Correct the path or
Git access if this fails. In shared mode, the source HEAD must equal
`expected_base_commit`. Keep any explicitly required shared mode; do not move
an active checkout or substitute another SHA to pass the check. An authorized
worktree review can instead pin the exact SHA in both base fields.

This technical refusal does not close an ongoing admission or prove that no
task exists. Follow any known task. An identical retry keeps the same key and
all parameters; `admission_pending` means the request is still pending. Before
using a new key with corrected parameters, confirm that neither a task nor an
ongoing admission remains for the previous request. Do not create a new request
while the outcome is unknown.

For `workspace_preflight_technical`, `detail.message` and `detail.recovery` explain the next checks. The `cwd` argument identifies the source directory on the calling parent’s machine, not the destination directory. Check the directory, Git access and the requested reference. Reconcile the existing request before retrying; a technical error does not prove that no task exists. Raw Git errors are not exposed in this response.
Known branch-exists and worktree-limit causes receive their own recovery advice, while the outer error code stays unchanged.


### Missing or mismatched source commit

`workspace_base_unavailable` means Bridget could not resolve the requested base.
Check Git and the exact commit in `cwd` on the **parent's machine**. Availability
on the destination alone is insufficient. If the source lacks the commit,
identify the configured remote and branch containing it, then fetch that branch
into the source repository. Verify the exact SHA again. Do not reset, pull a new
base into the working branch, or change `expected_base_commit` to bypass refusal.

`expected_base_commit_mismatch` means the resolved base differs from the expected
commit. For a frozen worktree review, set `workspace.base_ref` and
`expected_base_commit` to the same full SHA. A moving `main` then cannot change
the requested base. Shared mode instead checks the source HEAD.

Follow any existing task with `bridget_task_status`. If none is known, after
fixing the source perform at most one identical retry with the same key and all
parameters. This retrieves the existing outcome or retries admission; it does
not reopen a recorded refusal. Once a durable refusal and absence of a task are
confirmed, use a new key after correction. Changed parameters also require a
new key after confirming the previous request created no task. Repeated refusal
alone does not prove either durability or absence of a task. Stop retrying if the
outcome remains unknown. These are source checks, not worktree capacity
failures. Bridget does not fetch from the network or choose another base for you.

### Worktree lifecycle and capacity

A completed round does not close its task or remove its worktree. If you need
another round, continue the existing task. When the work is finished, read and
acknowledge its result, close that same task, then inspect the retained work.

Task status adds `workspace.retention` with `code`, `message` and `recovery`.
These fields describe the task and its recorded Git report; they are not a fresh
filesystem scan or permission to remove a directory.

| Code | Meaning |
|---|---|
| `task_active` | The task is running or can still continue. |
| `stop_unconfirmed` | Process cleanup has not been confirmed. |
| `report_unavailable` | The recorded Git facts are missing or incomplete. |
| `changes_present` | The report contains uncommitted changes. |
| `branch_changed` | The reported HEAD is not on the task's expected branch. |
| `commits_to_review` | Commits exist beyond the base; integration must be checked. |
| `review_required` | Check current files, ignored evidence, integration and other users. |

A clean report, an acknowledgement or a zero commit count is never a deletion
approval. Files ignored by Git, other threads and later edits may still matter.

From the Bridget source checkout, inspect a chosen repository without deleting
anything:

```sh
python3 scripts/build.py worktrees --repo /absolute/path/to/project --base-ref main
python3 scripts/build.py worktrees --repo /absolute/path/to/project --base-ref main --json
```

The report separates the full Git register from worktrees under the chosen
directory's `.worktrees` folder. Only the latter is the capacity scope shown here.
The warning threshold is 96 and the limit is 128. This observation counts Git
registrations, not in-flight creation reservations or unregistered retained
directories; admission may therefore observe a larger total. Run it on the
destination machine for destination capacity. An unavailable observation is not
a count of zero.

A `candidat_a_examiner` still needs task/thread ownership checks and a fresh inspection
before removal. Preserve active, modified, ignored, locked, nested and unmerged
work. An incomplete process inventory keeps candidates protected. Use Git's
normal removal without `--force`, after archiving evidence; retain the branch.
The inspection command does not create a cleanup schedule or change admission.

Choose `{"strategy":"shared"}` explicitly when the job can safely read the
selected checkout at the required base without isolation. Choose
`{"strategy":"worktree"}` when edits must be isolated or the job needs a separate
checkout. A failed admission does not authorize switching strategies or changing
the source SHA. Existing paths remain unchanged, including nested worktrees.

#### Bounded process observation (176)

Each inventory shares a 30-second command budget. Captures are limited to 8 MiB for process observation and 1 MiB per Git command. A register above 4,096 entries is rejected as unavailable; it is never reported as a smaller count. Entries not examined before the budget expires remain protected as `lecture_inconnue`. The JSON `observation` object reports limits, elapsed time, Git calls and incomplete checks. These are command and capture limits, not an operating-system memory quota. Filesystem operations and final output can add time beyond the command budget.

On Linux, observation uses the existing non-interactive authorization for `sudo -n -- /usr/bin/lsof`. It changes no permissions and asks for no password. Without that access, observation remains unknown. On macOS it uses existing local `lsof` access. Both paths reject incomplete access and unknown record formats. The calling process is included.

A Linux mount warning requires a second bounded observation. Every file on an exempt mount, unknown record or exemption annotation still blocks removal. Overlapping bind aliases, nested mounts, ambiguous scope mounts and a changed mount table also block removal. A different device alone is never proof that a mount cannot expose a project file.

Git base and commit facts are reused only within one pass. Working-tree status is read separately, including ignored and untracked files. No ownership, task closure or exclusive filesystem lock is inferred. After a timeout, the script requests TERM for its own command group and reports an unconfirmed stop when applicable. It never sends KILL.

The cache cleaner excludes only its own `.cargo-lock` descriptor while holding that lock. Other files and other processes remain visible. A scope containing non-ASCII or non-printable characters, a backslash or a caret is reported as unknown because lsof can escape its name. Process observations remain snapshots: a process can open a file after the check.

### Child answer verification unavailable

A child-answer refusal with `permission_source_unavailable` or `delivery_check_unavailable` means that Bridget could not verify delivery authority. It does not establish a revocation. No positive answer was delivered. Read the existing task with `bridget_task_status`, restore the relevant permission source or configuration, and answer only a still-open request. Do not create a replacement task or widen permissions. `provider_quota_exhausted` remains a separate quota refusal.

A decision recorded as `answered_by_parent` is not proof of delivery. Read `recent_requests[].delivery_state` separately. If a later check invalidates the answer, `delivery_state` is `void` and `delivery_error` gives a closed diagnostic code. The recorded decision stays unchanged. A generic `delivery_invalidated` hides any private provider detail. Do not repeat an answered request or create a replacement task.

### Admission state included in a refusal

Automatic V2 admission refusals include `detail.admission` when the request reaches the admission handler. It contains `request_id`, `state`, `task_id` (or null), `observed_at` (Unix seconds), and `recovery`. This is an owner-scoped observation of the existing records, not a new reservation. Read this state together with the cause of refusal.

- `not_recorded`: no task, in-progress receipt, stored refusal, or tombstone was found for that key. Bridget supplies the confirmation; no maintainer lookup is needed. Correct the cause and replay the same key and parameters. Before changing parameters and using a new key, wait for every previously submitted call with this key to finish: a concurrent call can still record an admission. Do not change `expected_base_commit` without authorization.
- `pending`: the existing admission can still create a task. Keep the same key and parameters; do not create another request.
- `admitted`: follow the supplied task ID.
- `refused`: a terminal refusal without a task is stored. Identical replay does not reopen it; use a new key only after the authorized correction.
- `envelope_mismatch`: this key belongs to a different request body. The new body was not admitted; read the outcome using the original envelope.
- `expired`: the previous record has expired. This does not prove that no work happened.
- `unknown`: identity, storage, or the legacy record could not establish the outcome. Preserve the key and parameters; do not infer absence.

The observation does not cover a concurrent call submitted later. Transport failures before a daemon response and early attestation failures may have no `admission` field; absence of this field is not proof of absence of work. No automatic retry, cancellation, or permission change is introduced.

An explicit V2 replay can resume a `chosen` admission interrupted after its decision, within the same coordinator epoch. It preserves the recorded envelope and choice, then rechecks the Git source, permissions and target. An ongoing preparation for the same owner and key returns `admission_pending`. Replaying `pending` or `decision_started` does not start a new decision. An admitted task and a durable refusal remain unchanged. Maintenance remains blocked until the admission is settled.

The validated choice is stored as `chosen` before its revalidation probe. A temporary probe refusal neither reruns the decision maker nor loses the selected effort. After the cause is corrected, an identical replay resumes that choice only; source, permissions and target must still pass before task creation. A terminal refusal is stored as `refused` and identical replay does not reopen it. Reading a legacy receipt already stuck in `decision_started` does not repair it: ask the maintainer to check the receipt and loaded binary, without editing the store or forcing a restart.

## Réparer le dossier déplacé d'une tâche — contrat185

Ce parcours exige la capacité `task_workspace_repair_v1` du maître,
`workspace_repair_v1` du worker et un wrapper compatible. Il ne constitue pas
une preuve d'activation sur une installation existante.

Le parent propriétaire utilise `bridget_task_repair_workspace` avec `task_id`,
`request_id`, `target_cwd` et `expected_head` (SHA complet du HEAD conservé).
`target_cwd` désigne la racine réelle du worktree sur la machine d'exécution.
Le worker vérifie le dépôt, sa branche et le décalage du dossier de travail.
Le déplacement doit déjà être terminé ; Bridget ne déplace ni ne supprime les fichiers métier.

La tâche doit être gardée et au repos après remise du résultat. La réparation
ne crée aucun tour métier. Elle ferme les remises, vérifie les droits, arrête le
seul fournisseur détenu sous borne et reprend sa conversation native attestée.
Un arrêt incertain, un autre fil ou une politique différente interdit la suite.
Les canons de naissance et l'historique restent conservés.

Commande équivalente :
```sh
bridget task repair-workspace TASK_ID /srv/projets/exemple/dossiers/tache --expected-head SHA_COMPLET --request-id CLE_STABLE --json
```

Lire `workspace_repair.phase` et `workspace_repair.code` au statut. Un résultat
`published` permet une continuation distincte. Une phase en cours exige de
conserver la même clé et tous les paramètres pour réconcilier l'opération.
Un refus enregistré se relit sans nouvel effet. Après un refus confirmé sans
effet, une décision corrigée peut utiliser une nouvelle clé sur la même tâche.
Il n'y a aucun remplacement de mission.

Le contrôle ordinaire de continuation ne suit pas un lien symbolique pour
contourner un déplacement. Un ancien wrapper peut refuser avec
`workspace_repair_child_upgrade_required` : installer un binaire ne met pas à
jour son code chargé. Une migration ciblée admise reste alors nécessaire ;
aucun redémarrage de service ni changement direct de base n'est implicite.

La première version accepte une migration publiée par génération et huit
tentatives au plus. Les adaptations non qualifiées refusent sans démarrer une
conversation neuve. Sans inventaire avant le déplacement, l'exhaustivité de
cette copie antérieure reste inconnue ; la réparation conserve les fichiers qu'elle vérifie.


## Local worker diagnostic (188)

`bridget worker diagnose` reuses the worker permission recheck reads. A verified candidate can run this command without restarting any service. It creates no worker, provider, slot or task and dispatches no mission. Master state remains separate.

Supply the installed worker’s seven options (`--machine-id`, `--worker-id`, `--provisioning-revision`, `--credential-file`, `--state-root`, `--registry-file`, `--master-socket`) and its complete admitted tuple (`--command-id`, `--task-id`, `--instance-id`, `--generation`). Run as the private files’ owner, using the live worker’s environment. Do not print its variables or credential. Delegated CLI restrictions still apply.

The output has `scope: local_read_only_recheck`, `authoritative: false`, `check`, `stage`, `reason`, a closed `cause`, `recovery` and `human_action`. A local pass is neither a live worker attestation nor proof of mission dispatch. Different environments may change the verdict. A file changed during the read yields `diagnostic_observation_changed`: wait for the observed write to finish and read the same tuple again. A missing receipt remains unknown and does not prove process termination. Preserve the task, original request key and all files. Use native repair or request an owner decision if restoring the refused source exceeds the authorized scope.

An unbound local reader only observes files under their owning UID: no delegated lineage marker or explicit identity selector may be present. Invalid namespace configuration or ambiguous identity refuses before worker files are read. Registry input is limited to 16 MiB.

Diagnostic188 requires Linux and a live worker. It binds the supplied options to the kernel owner of the store lock and its process birth, then observes its source environment in memory. It never changes the reader environment or adopts an identity. The result remains a non-authoritative local read, distinct from mission delivery. Ambiguous registry context, delegated lineage or unstable observations close the command.

The reader PATH must also equal the verified worker PATH: the existing Git controller uses the reader process tools. A mismatch returns diagnostic_tool_environment_mismatch before the business check. Only this tool setting may be selected explicitly; never copy identity variables or secrets.

A `resource_saturated` refusal exposes the measurements and limits actually evaluated in `detail.capacity`, when retained. This evidence describes the refusal time, never current capacity. The durable code is unchanged; evidence is added atomically without replacing the initial snapshot. Legacy refusals explicitly report missing evidence. Confirm a durable refusal without a task and fresh capacity on the same machine before a new key; do not stop other owners’ tasks. An MCP preflight attestation refusal reports `stage: caller_scope`: that call has not dispatched the business operation. Unverified checks remain `unknown`, without task context before authorization.

A `kind:candidate/code:resource_limit` reason means that probe control capacity was unavailable. This code alone does not distinguish a full queue from an exhausted probe deadline. `detail.probe_capacity` preserves that historical fact and leaves current capacity unknown. It proves neither low memory/disk nor an authentication failure. `kind:worker/code:resource_limit` remains distinct. For `not_recorded`, confirm completion of concurrent calls and restored capacity, then replay only the same key and envelope after resolving other reasons. A `pending` admission keeps its receipt and key. No implicit restart, cancellation of other owners’ tasks or change of target.


## Last master dispatch refusal (190)

For a remote `mission_pending` task whose mission has not yet been issued, an authorized owner status may contain `detail.dispatch_refusal`. This field retains the last refusal actually observed by the existing dispatch checks. It contains the stage, a closed code, observation time and recovery guidance. When the worker answered, attached facts describe its phase, native readiness and the presence or match of expected proofs. Policy values, secrets and business messages are not exposed.

`scope: last_observed_master_refusal` and `authorizes_dispatch: false` are explicit: this historical fact authorizes no dispatch and may no longer describe current state. The volatile cache holds at most128 tasks, bound to the owner, child instance, mission, round and placement. After restart, eviction or an identity change, `state: unobserved_since_start` reports missing correlated evidence. Absence proves neither success nor failure. Reading status adds no network check.

The initial startup error remains under its existing contract. This diagnostic changes no task, receipt, slot, guard, permission or engine choice. A closed technical event `bridget_dispatch_refusal190` is emitted when the observed refusal changes, even if warning logs are disabled. It does not replace owner status or authorize repair.

Preserve the task, request key and files. Restore only the refused source within the authorized scope. If this is impossible, ask the owner or user for the specific decision on permissions, capacity or maintenance. Do not create a replacement mission, cancel other work or force a guard to obtain diagnostics.


## Preparation and storage (191)

`project_preparation_disk_full` records an ENOSPC errno actually observed during preparation I/O; `project_preparation_disk_quota` records EDQUOT. These are storage facts at that time, not provider account or current capacity facts. `project_preparation_failed` keeps the precise cause unknown. Refusals retain the code and guide checks of source and target volumes, inodes and storage quotas. No free-form stderr or private path is copied into the refusal.

Identify file owners and task state before archiving or removal. Never move a live working directory. Replay a `not_recorded` request strictly only after correcting the cause and excluding concurrent calls. A known or unknown admission stays bound to its key. Ask the owner or user for a specific decision when files or storage exceed the agent mandate.

The error `stdout Codex fermé pendant le tour` is preserved. Guidance requests stderr correlated to the command, instance and generation, then journal and temporary storage checks. Without evidence, the cause remains unknown. Failure does not prove process termination: wait for native cleanup and the workspace report, preserve outputs, then use only an authorized follow-up task. Neither `bridget_task_continue` nor replay of the initial key resumes a `failed` task.

Full owner status adds `detail.provider_failure`: task, admission key, child, machine, instance and, only when the canonical command and native link agree, command and generation. `command_identity_confirmed:false` leaves the last two fields unknown; an old slot never replaces them. Give this reference to the responsible operator to locate the native receipt and exact stderr. Summary views and other owners do not receive this reference. No stderr content, secret or private path is published. Generic preparation cause is `unobserved`, distinct from admission state `not_recorded`.

The remote dispatch proof waits at most30seconds for its `Reconcile` (192). A worker may perform several Git reads, each bounded to10seconds. The former5second master timeout could expire while an allowed read was still running, allowing another proof request to enter the queue. The single asynchronous slot and task rotation are unchanged. This timeout changes no queue capacity, permit, permission, identity, epoch, dispatch criterion or mission counter. A foreign identity remains rejected and a different digest still refuses dispatch. Beyond30seconds the outcome remains unconfirmed; this change guarantees neither success nor freedom from all saturation. It never retries a refused business request.

A silent worker may hold this slot for up to30seconds and delay other proofs sharing it; the tick stays nonblocking and rotation order is preserved. The next proof waits for the slot to become available.

A remote check computes one fresh Git workspace report for both validation and its response (193). The preparation receipt and Git anchor remain checked. A permission refusal never becomes dispatch authorization; an available technical report is still returned. No report is reused across calls. This removes redundant reads without guaranteeing freedom from saturation or changing the eight-entry queue or admission criteria.

## Start refused before mission delivery

`remote_start_failed:remote_start:ResourceLimit` does not prove low memory, a full disk, or a provider quota. Versions that attest `worker_start_recovery_v1` distinguish the technical queue, command store and metadata when the cause was observed. A historical refusal without that evidence keeps an unknown cause.

Keep the task, request key and original arguments. Follow the recovery guidance returned by Bridget. When supported and authorized, strict admission replay resumes the same task after checking current permissions and durably closing the previous command before any birth. It creates no new mission or round and preserves the workspace. An existing command receipt or an uncertain execution blocks this recovery.

An older master or worker can require an upgrade first. Do not replace the mission or change the engine, target or permissions to bypass the refusal. If evidence or activation is missing, ask the maintainer for the exact native operation and its human prerequisite. Corrected sources do not prove that the running binary has loaded them.

### Refusal after target facts change (199)

`routing_connection_changed` keeps its public code. `detail.stage` identifies the check and `detail.changes` contains only observed categories: definition, permissions, worker connection epoch, mapping, project or execution contract. `detail.checks` supplies the corresponding checks. No configuration content, private path or digest is exposed. The closed, bounded diagnostic is stored with the durable refusal; replay returns the first recorded cause without another probe or task.

An older refusal without this detail returns `stage=unobserved` and an empty list. Its facts must be compared by the Bridget maintainer. The code alone establishes no network outage, revoked account or changed permission. Reattesting the parent does not reopen a durable refusal.

If only the worker epoch changed, verify native availability on the same machine. For changed definitions, permissions or mappings, confirm the expected configuration with its owner; do not broaden permissions to bypass the refusal. After a durable refusal without a task is confirmed and the observed change is resolved or explicitly validated, a new key requests a new admission. An unknown outcome retains its key and prohibits duplication. This refusal prescribes no halt or restart.

### Automatic admission parameters (200)

`bridget_auto_delegate` does not accept `agent_type`. Omit it; `engine` selects the runtime (for example `codex`), `machine_id` selects the destination, and `connection_id` selects a specific catalog connection only when required. Unspecified axes remain free. `agent_type` belongs to the separate explicit path.

The client rejects this field before connecting, and the coordinator keeps the public `auto_admission_invalid` code with `detail.field=agent_type`. Parameters may be corrected under the same key only before any receipt, after checking that no task or concurrent call exists. If a receipt exists, preserve its canonical contract and follow its state; never describe a changed envelope as a strict replay. Keep the requested exact SHA and workspace.

Recovery of a capacity-refused Start preserves the chosen effort, including
a choice different from the profile default. The expected digest is the
admitted execution definition, revalidated by the worker before Start/Release.
A `routing_connection_changed` refusal with `detail.stage=start_recovery`
reports only closed change categories. The admitted task stays preserved:
after correction or approval of the change, replay its exact key and envelope;
do not create another mission or edit receipts.

## Model capacity failure during a turn (204)

The code terminal Codex: failed:cause=server_overloaded preserves a provider-attested model capacity failure. It establishes neither a full Bridget queue, a full disk nor an account quota. Partial work is retained. A failed task cannot resume through Continue or replay of its initial key. Preserve files, wait for native stop confirmation and the workspace report, then close the owner guard. An authorized follow-up uses a new key and an explicit handoff of remaining work after model capacity returns. No automatic model, engine, account or permission change. If saturation persists, ask the user whether to wait or authorize another model constraint. Legacy terminal Codex: failed keeps an unknown cause: request the diagnostic for that same provider turn; do not infer saturation from failed alone.

## Start monitoring and technical capacity (205)

The coordinator keeps at most one start-monitor request in flight per worker through the existing correlated round-trip. A long Git checkout no longer causes another monitor request every second on that worker. Other machines remain monitored. This slot is neither a mission nor Start authorization; its bounded wait extends no lease or business deadline. The queue still has eight entries. An inbound_queue refusal keeps its historical meaning and the same task recovery prerequisites; other concurrent requests can still cause it. This regulation performs no business replay or substitution.

This probe retains the short control-write budget (1s). Only its response gets the checkout-sized wait; the socket lock is not held during that wait. Other calls keep their previous deadlines.

### Permission refusal during remote launch206

The public code remains remote_start_failed:permission_changed. Owner status includes detail.permission_change: stage, closed change categories and evidence availability. No permission or session values are published. For an old refusal, unobserved means details were not recorded; it proves neither revoked access nor an account outage.

Keep the task, request key and workspace. Do not replace it while stop, cleanup or workspace reporting is unconfirmed. A failed task resumes through neither Continue nor replay of its original request. After owner guard closure and native reattestation of THIS parent, a newly authorized admission uses a new key and an explicit handoff of remaining work. If refusal recurs in the freshly attested turn, send task, key and diagnostic to the Bridget maintainer; do not widen permissions.

The message separates refusal of this mission from other work. It names the next action based on confirmed stop and report availability. Other authorized work follows its own state; this refusal alone does not ask for a global maintenance wait. This guidance guarantees neither capacity nor admission of another request.

## Mission duration and compact worktrees (207)

bridget_auto_delegate already accepts reply_timeout, in seconds, from 60 to
86400 within the parent's limit. The default is 3600 (1 h), including the
development posture. For a future long mission, set e.g. 14400 (4 h) before
the first admission. wait_timeout only controls result-reading waits;
keep_alive_secs controls retention after the result. None extends an admitted
mission. Replays preserve the exact envelope. Status exposes the effective round
duration as mission_reply_timeout_secs.

The repository administrator may opt into native compact-v1 using the local
Git setting bridget.worktreeProfile. The repository must already use
extensions.worktreeConfig=true after its Git settings have been qualified.
Without that profile, new worktrees keep their full checkout. Existing worktrees
and preparations are never converted.

The profile checks out files smaller than 128 KiB, common source files and tracked
symbolic links. Other files remain in Git. No project script runs and no shared
mutable data links are created. Selection and Git settings belong to the new
worktree. Its native context explains how to materialize a missing file.
In read-only mode, inspect content with git show :path/to/file.
If your mandate permits this write, from the worktree root, make one missing
file available at a time using its exact path, not a pattern or directory:

    git checkout-index --ignore-skip-worktree-bits -- path/to/file

This copies the Git index version and refuses an existing path. That refusal
is expected even for an identical file; inspect its type and content. Never add
--force. Keep any existing edit, link or directory; do not remove it to bypass
the refusal. Do not disable
the profile to copy the entire repository. Missing dependencies use the project's
usual preparation. Savings depend on files in the admitted commit and do not
guarantee future free space. Reports reject altered profiles or index flags that
could hide edits. Native receipts keep their existing format; older binaries do
not check the compact manifest. Keep a 207 binary for reports and cleanup of
these new worktrees.

## Reattestation before release and API refusals (208)

A new native proof of the same thread may renew its turn, technical session and
revision. After native reattestation, Bridget checks the same exact permission
ceiling used for continuations: provider identity, driver, directory, modes and
the complete policy. Technical renewal alone no longer rejects Start.
Missing proof, another thread, actual changes or revocation remain refused.
Native wrapper proofs stay strict. The admitted snapshot and worker permit
revision are not rewritten.

api_error alone does not establish quota, invalid credentials or an unsuitable
duration. Full status provides detail.provider_failure to inspect only that
correlated turn's diagnostic. An older provider program may reject a model;
updating that program requires a separate authorized, qualified action. A failed
or cancelled task does not restart with its original key. Preserve files and
confirm shutdown and workspace state before any authorized follow-up.


208: after a coordinator restart, an admitted but unconfirmed remote preparation can remain queued. Status exposes admission_interruption/coordinator_restarted_before_prepared. This read-only diagnostic does not prove that worker execution stopped. The owner cancels the task and verifies native closure and any prepared directory before a new admission. No automatic retry or implicit replacement.

### Remote preparation refusal: stage and cause

After native negotiation, status retains detail.workspace_preparation with a
closed stage and cause. No stderr or file contents are transmitted. The technical
error, task and request key are retained. An older refusal without this evidence
keeps unknown; a current measurement does not rewrite its history.

Guidance starts with the useful check on the target machine. This refusal affects
this preparation; other authorized work follows its own state. The owner preserves
files, cancels the task, then verifies native closure and any workspace. A new
authorized admission requires correction of the cause and a new key. Replaying
a cancelled task does not restart it.

If a correction exceeds the operator's authority, guidance asks for a targeted user decision on the affected machine, or access to missing diagnostics. It does not prescribe a global stop.

### Source SHA and scope refusals

expected_base_commit is required inside Git, for compilation, and for a worktree.
Only general/shared work outside Git may omit it. Supply a full40character source
SHA; shared requires the source HEAD. Source cwd must remain inside the parent's
attested cwd. Another worktree of the same repository, or the Git root, does not
automatically grant broader rights. An old origin_request_invalid does not prove
revocation. File references in a brief require label, host and an absolute path;
bridget_handoff action=preview validates the format without sending a mission.

A shape error does not permit changing an existing receipt. Guidance distinguishes
not_recorded after all calls end with no concurrency, from pending/admitted/refused
whose canon is retained. Never duplicate an uncertain mission to test formatting.

### Model refusal explained to the owner

A recognized provider model refusal exposes its cause, scope and the user decision directly in task status. The agent preserves the task, request key and files. It does not change the account, plan, model or permissions without consent. A successful login does not establish model access; reinstalling or signing in again is not advised without matching evidence. Unrecognized causes and historical failures remain unknown.

Fleet options are read from the current registry on each catalogue request. An invalid registry makes the catalogue unavailable without reusing cached options. This read creates no task and does not verify provider access.

## Models reported by servers (220)

`bridget_capabilities` keeps the declared policy in `fleet.options`. The separate `fleet.connection_catalogues` list reports what each server’s Codex program returned, with connection, read time, age and state. Models outside the configured profile remain inadmissible. Admission, permissions, human model selection and admitted tasks are unchanged.

The worker owns freshness. A new process uses the worker’s configured program and environment with Bridget’s own identity. It reads `account/read`, paginated `model/list`, then `account/read` again. It creates no thread or turn, runs no task tool and performs no login/logout. Public account scope is a random local nonce; addresses and authentication data are never published. `entitlement` stays `unknown`. The timestamp proves a program response, **not provider-cache freshness or access on the next turn**.

One probe per worker runs outside the mission queue. Renewal targets 120 seconds per connection, with sequential checks that may exceed this target under load or after failures, at startup, reconnection and after configuration or non-secret authentication-file metadata changes. Public observations expire after 180 seconds. Failures back off for at least 30 seconds. An unconfirmed process stop retains custody and its marker and blocks new probes. Explicit refresh requests are limited to one per worker every 30 seconds. Catalogue reads never start probes.

After an official external login, authentication-file metadata may invalidate the observation. This signal does not prove account identity. If absent, call `bridget_refresh_models` with `machine_id`, then read `bridget_capabilities` once after a few seconds. `requested` means requested, not completed. The human command is `bridget delegate --catalogue --refresh-models --machine ID --json`; `--observed --json` only reads facts. The historical CLI catalogue format is unchanged without these options.

`sign_in_required`, `unverified_peer`, `stale`, `unavailable`, `disabled` and `unsupported_provider` provide specific next actions. Disabled connections are never enabled automatically. Other providers have no qualified discovery adapter in this version; their declared catalogue remains usable without a verified-access claim. API keys without a public identity remain `auth:not_verified`. A changed observable account identity or account type rejects the entire observation. Two API keys or accounts without public identity cannot be distinguished; auth remains unverified. Old workers remain unverified.

Older MCP clients can display additive capability data but may need a full connector reconnection to load `bridget_refresh_models`. Reattestation does not reload their executable. This concerns this connection and server; other authorized work follows its own state. Never replay an unknown-outcome mission to test a catalogue.

Metadata refresh is available to attested native agents, including read-only tasks, and a same-UID Unix client negotiating this surface. Negotiation declares vocabulary, not human authority. The tool is approved as own state: no paid turn, login or permission change. This is part of the authorized automatic workflow. Connections sharing a Codex directory remain separately observed because their arguments and profiles may differ.

The worker retains an unconfirmed probe stop across refresh and republishes it after reconnection. Between Hello and republication the master cache is empty and may show not_observed; that proves no stop. A known probe_constraint is displayed alongside early statuses. This diagnostic is kept until a resolving observation. Disabled machines are distinguished from absent workers; activation remains an owner decision. Under backpressure, metadata with no bytes sent is deferred; an already partial frame requires a bounded channel reconnection to avoid corrupting the stream. It sends no mission cancellation or relaunch. Successful observed and refresh CLI responses print JSON, including without an explicit `--json`. Pass `--json` for structured errors too.

A local workspace shape refusal explains the rule before connecting: shared accepts only strategy; base_ref and branch belong to worktree and must be strings when present. For automatic admission, the source SHA remains expected_base_commit. This unsent call does not prove that an earlier request with the same key is absent: check every known receipt and Task before correcting parameters, without changing a stored canonical request.

When detail.stage is catalogue_selection and detail.cause is no_active_declared_combination, no active declared combination matched the constraints after coordinator policy filtering. Read fleet.options and those constraints; this fact is neither a provider refusal nor subscription evidence. Do not change imposed axes without a user decision. Replay follows detail.admission and requires concurrent calls to have ended; older refusals without this detail remain unknown.

### Choose a location for future tasks
Keep any project mapping already used by a task unchanged. To prepare another location, the operator adds a different mapping key and qualifies its repository, Git identity and requested commit. The new mapping must be identical in the source, master and worker private registries before use. Existing preparation can create a destination in its managed space; another volume must already be prepared and qualified by the operator. No active directory is moved.

The optional registry root section can then select the new key for admissions without project_id: <code>{"project_preferences":{"version":1,"machines":{"cartae":["project-b"]}}}</code>. It accepts up to16machines and64distinct existing keys per machine. Multiple matches are resolved only when they share the exact source and additional-directory authority. An explicit key remains strict. An invalid preference blocks only an implicit selection with multiple matches, without changing the authority of tasks that still use the old key.

Publish preferences and mappings through a controlled registry update, checking the previously read version before writing. After partial publication, inspect and finish the same declarations; do not replace A, delete a directory or create a business test task. An admission receipt keeps its original choice. Changing the preference does not rewrite it. An old master ignores this section and rejects ambiguity instead of picking arbitrarily; existing tasks retain their exact keys.


A missing or stale observation, or a peer without the negotiated capability, does not prove that an earlier probe stopped. Before changing this server’s version, have the Bridget owner check its private markers and probe processes. Do not erase a marker or create a mission to diagnose it. This check concerns this observation; other authorized work follows its own state.

### Catalogue dates and differences (221)

Each connection retains its server context and opaque account nonce. Model entries do not repeat these identifiers. `last_observed_at` dates the program read on the server; `received_at` dates its receipt by the coordinator. `source_age_secs` and `received_age_secs` distinguish both ages. Receipt age uses a monotonic clock. `expires_at` is a local estimate of the remaining budget, never a provider promise. An old source, expired receipt or excessive future timestamp removes models from the current list and provides a closed `freshness_cause`.

For each model, `policy_effort_status` distinguishes `outside_policy`, `not_configured`, `not_announced` and `announced`. `declared_efforts_not_announced` and `declared_default_effort_announced` expose profile differences. Not announced does not prove an account restriction. No model, effort, permission or admitted task is changed.

`account_change_detection` names the signals actually used by Codex: authentication, program and configuration metadata, definition digest and worker reconnection. Without a file signal, only periodic or explicit checks can observe a change. The 120-second target is not a guarantee. Discovery for other providers remains `unsupported`.

The 32-connection limit per worker includes disabled connections. A larger inventory reports `connection_limit`; ask the responsible operator to qualify it. An explicit request then sends no check. Removing a connection, an unreadable registry or a disabled policy does not release custody of a probe whose stop is unconfirmed. Its retained diagnostic returns with the connection; an unavailable global cache proves no stop. Before any version switch, the operator must check private markers. Other work follows its own state.


### Review an exact commit without moving an active checkout

For a read-only review, use `bridget_auto_delegate` with
`workspace: {"strategy":"commit_view"}`, `posture:"discovery"`, and
`expected_base_commit` set to the full source SHA. Do not add
`base_ref` or `branch`. The commit must exist in the source repository.
The shared checkout may have advanced or contain ongoing work: the view reads
the requested commit without moving HEAD, the index, or existing worktrees.

Bridget transfers the required objects to an existing mapped repository, then
creates a private partial view. The view is not a Git repository and creates
no Git worktree. Read the available files; use the omission map and
`bridget_read_commit_file` for omitted files. The automatic CLI accepts
the same object through `--workspace`; `bridget_delegate` does not offer
this strategy.

The client requires the master's `auto_delegate_v2` and
`worker_workspace_view_create_v1` features. Source and destination must
negotiate both the view reader and creator. An old component refuses before
its new operation; keep the request key and have the compatible path loaded.
There is no fallback to shared or worktree.

The selected code files can total up to32GiB (previously512MiB). Git inventories
and view manifests can each total up to64MiB. The entry bound remains65536.
Export and audit helpers have a30-minute operation deadline; mission deadlines
and Git control operations retain their own budgets. The view still requires
real free space, exact object hashes and the authorized identity. A measured
refusal reports its closed object kind, observed lower bound and exact maximum.
A legacy or unmeasured refusal does not invent these values. New large views
require readers advertising workspace.commit_view.large.v2 and
worker.store.capacity.v3; an old512MiB reader is not a valid rollback.
The public map can total up to256MiB. Closed-reference reads stream only its
manifest; disk-space checks include the public map. View reservation readers
use the same64MiB manifest bound as their writer. The reader floors also require
worker.view.reservation.v2 and workspace.commit_view.notice.v2. Version232
readers cannot serve as a rollback for these corrected reservations.

Inventory commands (`ls-tree` and `ls-files`) receive60seconds only when their
caller selects the inventory budget. Short Git controls keep10seconds. A
`bridget_workspace_git_timeout` event records a closed operation, normalized
command, budget, elapsed time, retained stream sizes and stop state. It never
records raw arguments, repository paths or Git diagnostic text. Old journals
may lack the exact command; do not infer it from `compact_plan` alone.

A cancelled view preparation remains scheduled for native conservation even
when no workspace was published. A recovered worker can therefore acknowledge
that same binding without restarting the task.

For the confirmed legacy reservation-capacity quarantine only, the administrator
can use `bridget worker recover-view-capacity` with the normal seven explicit
worker options. Stop the worker and preserve its store first. The command
requires its existing exclusive lock, provisioned identity, full valid native
inventory, a matching oversized unadopted reservation and no live or unknown
producer. It backs up the enrollment and lifts that quarantine only. It does
not rewrite receipts, remove markers, start processes or replay a task. Other
quarantines remain refused; retain their evidence and diagnose their own cause.


The task retains its base, owner, and permissions. Guards are rechecked before
publication and launch. On closure, Bridget keeps the view when it cannot
prove termination, integrity, or absence of use. Cleanup adds no privilege.
Other authorized work follows its own state.

### Read an omitted file from a commit view

A view contains files from the requested commit and a map of omissions. It is
not a Git repository. The native `bridget_read_commit_file` tool creates a
private copy of a file and the required markers from that same commit and returns its data path. It does
not restart the mission or change the source repository, base or permissions.

The current child supplies only `path`, the exact relative path from the map.
The parent also supplies `task_id` for its own task. The caller supplies no
execution identity or proof root. The task must remain active and own a
published view. A pause, revocation or obsolete round refuses the read. Context
is checked before and after waiting.

The CLI uses `bridget task read-file [TASK] PATH`. After `status=available`, read
the returned data path. Divergent files are never overwritten. While a check is
still owned, the same path joins that operation; another file must wait. A
timeout or lost connection does not prove process termination. Keep the task
and view; do not create a replacement mission.

The client requires the master's `commit_view_files_v1` feature; the master
requires the worker's `WorkspaceViewV1` reader. Without them, the refusal occurs
before sending the new command. Reading grants no view creation capability.
A reader alone does not permit admission: creation also requires the capabilities described above.

A file-read refusal may include detail.cause_kind: worker for a worker code, or commit_view for a view cause. This field is absent without an observed cause. It changes neither task scope nor permissions.


## Separate accounts and model options

A managed account is a separate connection on its machine. Read local connections
with bridget accounts list --json. Prepare a second account with
bridget accounts prepare --from CONNECTION --id work.
The result is a preview with a SHA: no file or sign-in is created.
The user applies the same arguments in their terminal with --expected SHA --apply.
--registry ABSOLUTE_PATH selects a private local registry.

The result identifies the official program, its arguments, the private directory
and environment variables to remove before sign-in. It copies no credential or
session from the main account. Managed Claude accounts set both CLAUDE_CONFIG_DIR
and ANTHROPIC_CONFIG_DIR. The second directory also isolates keyless Console
profiles. Existing connections are unchanged.

After official sign-in, preview bridget accounts enable --id work, then apply
with its SHA and --apply. This does not prove model access. disable stops future
admissions. remove removes the connection, list and current alias, preserving
the directory and admitted tasks. A shared alias prevents removal.
applied_local does not attest fleet publication.

Native Codex requests accept an explicit service_tier through bridget_auto_delegate.
The program must currently advertise the value for this connection and model,
and the profile must allow it. No default tier is applied. An invalid or
unverifiable choice refuses before launch without changing admitted tasks.
Older clients without the field must load the delivered client. Existing efforts
remain separate. Names never imply context or cost. Claude options are never
translated into Codex tiers.

connection_catalogues[].model_checks distinguishes advertised, not advertised and
unverified models. Advertisement does not guarantee mission acceptance. Omission
is not proof of a subscription restriction. model_check_guidance gives the next
action without switching the account, model or permissions.
Other authorized work follows its own state.


## Remote result reservation capacity

Updated workers share a2GiB budget across receipts, reserved results and views.
This preserves reserve capacity when a view intent grows from8MiB to64MiB.
A result reserves up to2MiB; its body remains limited to256KiB. Retained files,
metadata, workspace reservations and orphan files also count. The entry limit
remains4096. A focused regression covers64simultaneous result reservations.
This does not guarantee64production admissions: worker, disk and provider
limits still apply.

Older workers shared16MiB, at most seven reservations on an empty store.
remote_result_slot:ResourceLimit names insufficient Bridget store capacity
at that instant, not a provider quota or a full disk. Status exposes the updated
bounds without inventing historical peak or current occupancy. Confirm that
the worker loaded the update. Preserve the task and request key. A failed
request is not restarted by replay; a new request requires confirmed stop,
cleanup and workspace report. Other authorized work follows its own state.
Never delete a live receipt or result to free capacity.


The explicit operator command bridget federate resume --label NAME requests activation of that saved link. It can start a stopped link, including a disabled systemd unit, without changing its persistence setting. Status and automatic workflows never call it. Receipt hashes are revalidated; no file is reinstalled. Success confirms only the local process, not tunnel connectivity or provider authentication.


### Concurrent origin checks
Workers accept up to 32 origin reads in flight; the coordinator retains at most
32 pending origin checks overall. Each call verifies its own proof. A nearby
successful call never substitutes for it. Git project preparation retains its separate capacity and exclusive lock. These bounds do not guarantee mission concurrency.

An observed capacity rejection exposes origin_proof_busy in the
permission_attestation_unavailable refusal details. Wait for current checks to
finish, then read the same task_id values. Before strictly replaying a mutation,
check its durable admission first. Do not create a replacement task or change
accounts or permissions. The refusal concerns this call; other authorized work
follows its own state. Without an observed cause, the cause remains unknown.


Project preparation has a separate limit of16 received requests per worker.
The source registry lock remains exclusive and waits up to30s within the
original deadline. The destination lock remains nonblocking. Capacity,
source lock timeout and occupied destination lock have distinct causes:
origin_project_preparation_busy, project_preparation_source_busy and
project_preparation_busy. These refusals concern this call. Keep its key and
check durable admission before a strict replay; never replace unknown work.
Other authorized work follows its own state.


### Machines associated with a probe refusal
Recent refusals may include `detail.probe_targets`: machine, reason family,
code and rejected candidate count. The `detail.reasons` totals are unchanged.
This list describes observed checks, not a final execution choice.
A historical reason without a machine stays unknown; no subcause is inferred.

In Shared mode, `workspace_diverged` compares the target HEAD to the requested
base. A matching source HEAD is insufficient. Do not rewind the target for a
review. To inspect a published commit, the native discovery `commit_view`
path may be suitable when loaded. It does not include the parent's uncommitted
edits. Publish those edits before a remote review; any new envelope must follow
the admission rules.

For `capability_unavailable`, also compare the policies actually read by the
master and worker: global and machine activation, connection, engine, model,
effort and service option. A master declaration does not prove a worker
declaration. Historical reasons do not distinguish these gates. Do not enable
a policy or extend permissions without authorization.


### Reading the journal during synchronization
The native connection reader sends subscription and unsubscription commands
directly to the existing journal relay. Reading recorded events does not wait
for the application's thread refresh. Excerpt bounds, gaps, sequences and
source checks remain unchanged. An excerpt does not prove mission success.
The historical “budget JSONL dépassé” message denotes an expired read deadline,
not a proven excerpt size overflow.

### Continuation receipt

A continuation may return `mission_pending` after the new round is durably
recorded, before delivery to the child. This receipt does not yet prove
`working`. The existing native cadence handles delivery; its target interval
is not a latency guarantee. Permission and remote command checks still precede
recording. The updated client reserves 70 seconds, plus the attestation budget
when applicable, for these checks and the receipt. Ordinary reads keep their
existing budget. If the response is lost, preserve `task_id`, `request_id` and
the envelope, then read the same task status. A response error proves neither
failure nor termination of the round. Do not resend the instruction or create
a replacement while its outcome remains unknown.

### Worker candidate probes and commands

V1/V2 candidate probes use a separate read lane. At most eight probes wait
(seven channel entries and one timestamped head), with one physical read in
progress. The eight command entries remain separate. The45-second probe budget
includes queue time and is checked between candidates. A Git check already
running keeps its existing bounded timeout; its slot remains held until the
read physically ends. Expired queued probes are rejected without execution.
Observations do not create tasks.

Reconnection preserves an occupied read slot. An old-epoch result cannot become
a new-link observation. Reported CPU may average activity since the worker’s
last sample (up to10seconds). Prepare still rechecks permissions, definitions
and live workspace guards. A probe snapshot grants no right to modify a busy
workspace.


### Automatic verification after a qualified Codex program is updated

A different version or digest no longer requires a manual profile rewrite.
The worker checks the new image in its metadata lane, outside missions.
It generates protocol schemas in a private directory without authentication,
checks the request shapes used by Bridget, then confirms initialization and
process termination. It sends no conversation or model request. The historical
version and digest remain diagnostic facts.

The image becomes usable after a compatible proof tied to that image and the
current Bridget verifier. Runtime operations remain the intersection of the
declared profile and verified operations. Accounts, permissions and models do
not change. Other protocols retain their existing checks.

Missing proof gives program_upgrade_check_pending. A understood incompatible
schema gives program_protocol_incompatible; an unreadable proof or unsupported
schema vocabulary gives program_check_unavailable. The refusal retains the key
and detail.admission. Read again after the check; strict replay requires
not_recorded and completion of concurrent calls. Other work follows its own
state. If verification remains unavailable, ask the owner to inspect the
program and private proof on that server, without assuming reinstall is needed.

Target cadence is 120 seconds after success, 30 seconds after failure, with
a five-second minimum after a change signal, excluding other sequential checks.
Incompatibility is retained for this image and verifier. Structural compatibility
does not prove all provider behavior or access to a model or subscription.
Normal runtime checks remain in force.


### Identity refusal during internal mission delivery

Internal delivery reports native_sender_primary_absent,
native_sender_instance_changed or native_sender_not_live from the observed fact.
It does not ask the caller to fabricate an auxiliary attachment. Read the same
task from its parent thread. One turn attestation does not prove that the primary
link has returned. Replaying a terminal task does not restart it. Historical
receipts without a recorded subcause remain explicitly unknown.

ResourceLimit during workspace preparation proves neither full disk nor provider
quota. Guidance names the missing worker checks, closure prerequisites and the
owner decision required. Other authorized work follows its own state.



For a first temporary specialist, request_temporary carries profile_id,
profile_revision and a delegation matching the automatic native tool schema.
Both request_id values must match. The parent's new profile is frozen into the
native prompt and constraints, with first-use reservation before admission.
The definition is retained without durable activation. Read the same key with
request_status; subsequent reuse requires a human decision, never a new key
replacing work with an unknown outcome.

MemoryVersions returns paged revisions using a numeric cursor. Forgetting clears that history view too; it does not rewrite old journals or admitted frozen mission contexts. The catalog exposes recent native requests and opens the existing conversation for mission controls.

### Choix humain après un quota fournisseur (246)

Un refus `usage_limit` constaté ouvre une question native Bridget. Le parent peut lire son `request_id` dans `quota_recovery`, puis attendre la décision avec `bridget_ask_user` (`action: "wait"`). Les choix sont : attendre le même compte, autoriser un autre compte existant, ou autoriser un autre moteur avec une connexion existante. Le choix porte sur la mission indiquée ; il ne donne aucun nouveau droit, compte ou budget.

Un accord humain explicite déjà donné pour cette reprise peut être déclaré avec `quota_fallback_authorized: true` dans l’admission automatique ou explicite. La CLI automatique accepte `--quota-fallback-authorized true`. Cette déclaration appartient à l’appelant ; ce n’est pas une preuve fabriquée par Bridget. L’absence du champ et `false` restent distincts au rejeu ; `null` est refusé. Le choix initial libre parmi les candidats disponibles n’autorise pas une bascule après l’échec d’une mission.

La question et sa réponse sont conservées dans le magasin natif des questions. Elles ne déclenchent aucun lancement. Avant de reprendre le travail restant, le parent vérifie l’arrêt physique et le dossier de l’exécution précédente. Il conserve l’ancienne tâche, sa clé et ses résultats. Un accord antérieur applicable dispense de redemander la décision ; une question devenue sans objet peut être fermée sans fabriquer une réponse humaine. Les anciens échecs déjà signalés ne créent pas de questions rétroactives.

Une sonde peut aussi constater un quota avant l’admission. La question est alors liée à la même enveloppe et au propriétaire, sans tâche, réservation ou consommation de clé. Une erreur réseau, une saturation ou une erreur fournisseur générique n’est pas transformée en quota.

### Coordination native distante et annulation (247)

Le parent authentifié peut coordonner son propre enfant natif actif sur une autre machine. Les instances et la relation admise prouvent ce périmètre ; les chemins physiques Mac et Linux peuvent différer. Aucun motif inter-projets n’est exigé pour cette seule différence. Le sommeil, les révocations, la pause et les contrôles de guidage restent applicables. Une remise exacte de mission ne peut pas emprunter cette autorité ordinaire. Les échanges avec des agents étrangers gardent leur motif explicite.

Un motif ajouté change l’enveloppe d’un message identifié. Ne pas modifier une clé close : après refus définitif attesté sans remise, préparer une demande corrigée avec sa propre clé si l’échange reste autorisé. Une issue inconnue conserve sa clé et son enveloppe. Ne pas rejouer un ancien message ou une mission par automatisme.

Une annulation native confirmée clôt aussi le suivi logique ouvert correspondant à la mission, au propriétaire et à l’enfant. Un refus fournisseur tardif conserve son diagnostic sans notifier un nouvel échec de la mission annulée. Le statut logique ne fabrique ni accusé de livraison ni preuve d’arrêt physique. Les fichiers et résultats restent conservés.


### Dossiers hors Git et durée des rondes (252)
`general/shared` peut omettre `expected_base_commit` hors Git. Le dossier doit être disponible sur la machine qui exécute : sur l'hôte source déjà autorisé, la préparation native conserve le dossier sans créer Git ; sur un autre hôte, une correspondance autorisée vers un dossier existant est nécessaire. Cette exception ne copie pas automatiquement les fichiers nonGit. `project_preparation_git_required` indique une destination absente qui exigerait un transfertGit ; `detail.project_checks` donne les machines effectivement contrôlées, pas un choix final. Ne pas créer Git ou transférer des documents pour faire passer une revue. Vérifier l'admission et les droits avant toute nouvelle demande modifiée.
`reply_timeout` borne chaque ronde à partir de sa remise effective. Une nouvelle ronde admise remet l'échéance à zéro et utilise la même durée ; un rejeu strict garde la ronde et son échéance. Les pauses effectives gardent leur contrat. Le statut rend l'échéance de la ronde courante ; la date de création de la tâche n'est pas son origine. `keep_alive_secs` borne l'attente entre rondes, `wait_timeout` l'appel de lecture seulement.
Le brief et le handoff comptent les octetsUTF-8 : une lettre accentuée peut compter plusieurs octets. Le schéma expose `x-maxUtf8Bytes` par champ, `x-maxRenderedUtf8Bytes` sur l'ensemble et `x-maxSerializedUtf8Bytes` par référence. `maxLength` reste présent pour les validateursJSONSchema ; il ne remplace pas la limite native en octets. Limites inchangées, aucune troncature automatique.

## Human conversation controls (258)

`bridget lineage compose --json --t3-thread ROOT --project-root ABS --task UUID --input-stdin` uses the existing human root binding and requires `human_lineage_compose_v1`. It never registers an agent or starts a mission. Standard input is one closed object `{request_id,expected_round,operation}`. Read uses round0; every mutation uses the positive round just observed. Operations are `read`, `send` (UTF-8 body up to65536bytes, `queue` or `steer`), `interrupt` and `select_runtime` (model, nullableeffort). Nulleffort asks only for the target’s announced default.

The response distinguishes observed, accepted, selected, refused and outcome_unknown. Keep an uncertain command’s exact key and envelope for rereading; never generate another key to compensate for a lost response. Root/project/instance/round and revocations are checked around I/O. A stopped, released or disconnected target stays readable but rejects unavailable controls. Interruption is not mission cancellation.

Model choices come from the existing target provider session. Codex App Server supplies this capability; other adapters explicitly report its absence. Wrappers announce runtime_catalogue before receiving the new read frame. Remote controls require the admitted worker identity and a fresh connection; there is no local fallback. Attachments, raw images, permission changes and plan changes are not transported by this contract.


A machine explicitly selected by the request or policy is no longer refused for high CPU usage or load average. Those observations still guide automatic placement; freshly observed available memory below the configured threshold remains blocking. Read-only worker inspections do not consume preparation slots or bootstraps and keep identity, permission and repository checks when creation slots are occupied. remote_prepare:ResourceLimit identifies an internal preparation bound, not a CPU or RAM measurement.


### Annulation avant création de tâche (272)

`bridget_cancel` avec `kind="admission"` et `id=request_id` ferme le reçu de
son propriétaire avant création de tâche. `cancelled` est durable ; les retours
concurrents ne peuvent plus créer cette tâche. `task_exists` fournit le task_id
pour le parcours propriétaire `bridget_task_cancel`, sans annulation implicite.
`not_recorded` ne crée aucune barrière contre un appel encore en précontrôle :
attendre sa fin puis vérifier la même clé. Les dossiers déjà préparés sont
conservés ; leur chemin est rendu si la création locale a précédé l’annulation.

Sans `kind`, ou avec `kind="message"`, le comportement historique reste celui
d’une demande de message suivie. Aucun aiguillage automatique entre ces portées.
L’opération d’admission exige `admission_cancel_v1` ; un ancien maître est refusé
avant transmission. Ni le rejeu d’une admission ni une clé neuve ne l’annulent.

### Diagnostic d’un tour silencieux et d’un démarrage refusé (296)

`prompt_dispatched` atteste une écriture dans l’entrée locale du programme, pas
une réception par le fournisseur ni le début de l’analyse. Dans le transport
stream-json, `diagnostic/client_frame_observed` marque la première trame JSON
pendant le tour. Après 30 secondes sans trame, le diagnostic
`provider_output_unobserved` indique l’attente sans arrêter la mission. Le délai
initial reste inchangé. Une échéance sans trame conserve ce suffixe dans l’erreur
et le statut explique le contrôle du lanceur et du client. Augmenter le délai seul
ne résout pas une absence de retour dont la cause n’est pas établie.

Après `failed/remote_start_failed` avant remise de mission, le propriétaire peut
relire `bridget_task_status` avec le même task_id. Le contrôle natif
`ExecutionStatus` relit le reçu de la même commande, instance et génération.
`startup_check` expose le constat fermé ou le refus du contrôle. Ce contrôle
ne démarre aucun fournisseur et ne rend pas la tâche continuable.
`negotiation_failed` ne nomme pas l’étape exacte : le responsable doit consulter
le stderr de cette identité pour distinguer, par exemple, un délai sur
`thread/start`. Un changement d’époque pendant la lecture invalide l’observation.

### Champ inconnu dans une demande native

Le client refuse les propriétés hors schéma avant connexion. Le diagnostic nomme
le premier champ technique rejeté et liste les champs acceptés par cette version,
sans reproduire leurs valeurs. Les noms longs ou contenant des caractères de
texte libre ne sont pas affichés. Conserver localement l’enveloppe et le refus.
Vérifier toute demande antérieure avec la même clé avant de corriger les paramètres.
Si le champ est annoncé par le schéma chargé, faire vérifier ce schéma et la
version du client par le mainteneur ; ne pas changer de route ni de droits.

## Native task graphs (DAG)

`bridget_delegate_graph` lets a parent agent submit a directed acyclic graph of
dependent steps (such as `A -> B + C -> D`) in one call, without periodic wakes
or polling loops:

- **Automatic scheduling:** root steps launch immediately; downstream steps
  start as soon as all their `depends_on` predecessors succeed, with upstream
  summaries injected into their mission context.
- **Failure policies (`on_failure`):** configure whether a failed step cancels
  pending branches or lets independent branches finish.
- **Consolidated notification (`notify_policy`):** wake the parent once when the
  graph settles (or per milestone) while keeping every step's native `task_id`
  and receipts inspectable.
- **Inspection & cancellation:** read live step states with
  `bridget_graph_status` and stop an active graph and its running descendants
  with `bridget_graph_cancel`.
- **Bounded per-step convergence loops (`convergence`, spec 313):** the outer
  DAG remains strictly acyclic, while any step may declare an optional
  `convergence: { verify, max_iterations (2..=5, default 3), stop_on_stagnation (default true) }`.
  - The producer is automatically kept alive (`keep_alive_secs >= 900`, capped at
    `7200`) and resumed on round `k >= 2` via `Continue` (with transparent
    fallback to a fresh `AutoDelegateV2` anchored on the last producer commit if
    `Continue` is refused).
  - The produced commit SHA is propagated to the verifier (`expected_base_commit`
    / `worktree.base_ref`). The verifier must end with a closed JSON line
    `{"verdict":"approve"|"revise"|"escalate","reason":"...","blocking_points":["..."]}`;
    missing or invalid JSON fails closed (`verdict_unparseable`).
  - Automatic termination on `approve` (unblocks downstream steps), `escalate`,
    stagnation (identical commit SHA or identical normalized SHA-256
    `blocking_points` fingerprint on consecutive rounds from round 2 onward), or
    `max_iterations_reached`.
  - `bridget_graph_status` exposes `convergence_state` (current iteration, phase,
    outcome, and per-iteration history); the MCP client pre-validates `steps`,
    DAG acyclicity, and `convergence` locally before connecting so invalid calls
    never consume `request_id`.
- **Adaptive convergence, deterministic gates, escalation, DAG fallbacks & Time-Machine metrics (spec 314):**
  - **Zero-token deterministic gate (`convergence.gate`):** `{ argv, timeout_secs (5..=300, default 120) }` executed directly without a shell inside the producer's attested worktree (local or remote worker via `RunDeterministicGate`) before `verify`. Requires `development` posture on both parent and step; fails closed (`gate_unavailable`) if the commit is missing or the worktree is dirty or mutated. On non-zero exit or timeout, skips the LLM verifier (`gate_saved_verifier_calls += 1`) and feeds the bounded output straight back to the producer.
  - **Anti-oscillation & bounded model escalation (`convergence.escalation`):** detects `A -> B -> A` oscillation across all commits and blocking fingerprints seen in the current tier, and allows one bounded escalation to tier 1 (`engine`, `model`, `effort`, `machine_id`, `extra_iterations` `1..=3`, global cap `<= 8`) via a fresh `AutoDelegateV2` anchored on the last commit. A verifier `escalate` verdict always short-circuits tier escalation directly to the parent/human.
  - **Orthogonal verifier (`convergence.different_provider: true`):** prefers a healthy engine family different from the producer's for `verify`, falling back gracefully if none is available.
  - **Conditional DAG fallback branches (`steps[j].when`, `when_outcomes`):** `all_succeeded` (default), `any_failed`, or `on_outcome` (`failed`, `stagnated`, `max_iterations_reached`, `escalated`, `gate_unavailable`, `verdict_unparseable`; never `cancelled`). Incompatible with `on_failure: "cancel_graph"`. Unused fallbacks transition to `skipped_condition_not_met` (nominal graphs stay `completed`); a recovered fallback exposes `fallback_recovered: true` and `counts.fallback_steps_completed`.
  - **Durable SQLite metrics & Time-Machine multi-tier retention:** atomically recorded in the same SQLite transaction as the graph state, then rolled up and purged periodically in `maintain_retention` (`raw -> daily -> monthly -> purge`, plus `max_raw_rows` cap and terminal notified graph purge). Inspected and configured via `bridget graphs metrics` and `bridget graphs metrics-policy`.

## Default quota resilience, automatic fallback and Cursor ACP

- **Default `resume_on_limit` on automatic delegation and graph steps:**
  `bridget_auto_delegate` and `bridget_delegate_graph` steps enable
  `resume_on_limit: true` by default (explicit `false` opts out). When an
  observed quota window resets within six hours, Bridget pauses the child and
  relaunches the exact mission automatically (up to two quota rounds) without
  consuming crash-recovery attempts.
- **Quota fallback policy & proactive avoidance of exhausted accounts:** setting
  `quota_fallback_authorized: true` on an admission (or enabling
  `BRIDGET_AUTO_QUOTA_FALLBACK=1` on the daemon) skips opening a blocking human
  question (`bridget_ask_user`) when a task hits `usage_limit`
  (`automatic_restart: false`), letting the parent immediately relaunch on
  another eligible account or engine within existing permissions. Proactively at
  admission time, `bridget_auto_delegate` combines `provider_limits` (retaining
  Codex exhaustion after child exit) with the background-refreshed 0-token
  `usage-quotas.json` cache to exclude exhausted connections and score healthy
  connections by real remaining quota.
- **Orphan cleanup (`BRIDGET_REAPER_MODE=cleanup`):** enables controlled cleanup
  of confirmed orphaned processes according to daemon safety checks.
- **Cursor ACP:** Cursor CLI (`agent`) is supported as a native delegation
  engine alongside Codex, Claude Code, Antigravity and GLM when installed and
  declared in the fleet catalog.
