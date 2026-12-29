.PHONY: fmt fmt-check clippy lint lint-scripts check-limits build release test test-fiabilite test-remise test-remise-portable test-remise-suivi test-remise-bureau test-remise-parcours daemon install install-k1 test-install-k1-preflight install-ronde test-ronde uninstall clean clean-builds test-build-cleanup check-build-target

BINARY = bridget
INSTALL_DIR = $(HOME)/.local/bin
LAUNCHD_PLIST = $(HOME)/Library/LaunchAgents/com.bridget.daemon.plist
ifeq ($(origin CARGO_TARGET_DIR), undefined)
CARGO_TARGET_DIR := $(shell python3 scripts/build.py target-dir)
endif
export CARGO_TARGET_DIR
RELEASE_BIN = $${CARGO_TARGET_DIR}/release/$(BINARY)
MAICIE_CONFIG ?= $(HOME)/.config/maicie/config.json

build:
	python3 scripts/build.py cargo build

check-limits:
	python3 scripts/check-undeclared-limits.py

release:
	python3 scripts/build.py cargo build --release
	@if [ "$$(uname -s)" = Linux ]; then python3 scripts/check-linux-abi.py "$(RELEASE_BIN)"; fi

test:
	# Les tests bout-en-bout lancent target/debug/bridget : le construire d'abord.
	python3 scripts/build.py cargo build -p bridget-daemon
	python3 scripts/build.py cargo test

# Les essais ne doivent ni lire le registre personnel ni joindre le démon actif.
define environnement_fiabilite
set -eu; umask 077; \
	root=$$(mktemp -d /tmp/b.XXXXXX); \
	trap 'rm -rf "$$root"' EXIT; \
	unset BRIDGET_SOCKET; \
	export TMPDIR=$$(cd "$$root" && pwd -P); \
	export BRIDGET_HOME="$$TMPDIR/home"; mkdir "$$BRIDGET_HOME";
endef

test-fiabilite:
	@$(environnement_fiabilite) \
	python3 scripts/build.py cargo --local test -p bridget-daemon --lib --locked --features test-support -- daemon::native_graphs:: console_ui::tests convergence_metrics::tests automanaged::tests

# Un filtre de test sans correspondance ne fait pas échouer le lanceur.
# Un refus de placement, de quota ou de droits ne doit pas être contourné
# par une reprise ou un envoi avec pièce.
controle_depart = inc8a35cf8f_refus_sur_un_autre_poste_prefere_un_modele_equivalent \
  spec326_lot1_quota_policies_and_strict_pin_preserve_same_capability_class \
  spec221_program_compat_incompatible_is_cached_without_rechecking \
  spec172_remote_continuation_distinguishes_execution_state_from_permissions \
  spec172_continuation_parent_turn_renewal_preserves_permission_ceiling \
  spec189_candidate_resource_limit_names_queue_and_preserves_reason \
  spec355_provider_quota_exhausted_diagnostic_and_mission_pending_failure

# La fin du délai de lancement ne prouve ni la fin de la mission ni celle de ses commandes.
controle_commandes = native174_delai_transport_suit_mission_courte_longue_et_defaut \
  native174_delai_transport_relecture_ne_renouvelle_pas_le_budget \
  native148_completed_without_reply_expires_at_its_frozen_mission_deadline \
  spec221_continuable_obeys_deadline_round_and_confirmed_remote_end \
  spec221_c19_bootstrap_checks_owned_child_identity_birth_and_group_before_release \
  marqueur_perime_est_retire_sans_signaler_le_pid_recycle \
  reconciliation_termine_un_groupe_reel_avant_de_supprimer_son_marqueur \
  spec221_c19_file_marker_is_durable_before_release_and_result_after_group_stop \
  spec221_c19_live_file_mission_outlives_its_bootstrap_deadline \
  spec221_c19_file_pending_leaves_worker_free_and_collector_stops_ended_mission \
  spec221_c19_file_deadline_without_in_memory_child_is_not_stop_proof \
  spec221_c19_unready_bootstrap_without_marker_is_not_a_stop_proof

test-remise:
	@$(environnement_fiabilite) \
	python3 scripts/build.py cargo --local test -p bridget-daemon --lib --test search_104_test --locked --features test-support,desktop-link -- \
	  --format pretty $(controle_depart) $(controle_commandes) desktop362_ spec222_profiles_grants_and_versions_require_human inc080d1d67_ wake158B_groupe3_ wake361_ wake158b_daemon_g4_g5_ bridget_desktop_est_atteste spec104_s16_s17_s18_lecture_exacte spec104_s30_passage_utile ledger362 recent_messages_ ledger::tests:: native151_envoi_resume_fige desktop_link delivery_spool:: reply_outbox:: spec244_entree_publique spec265_local_retained spec265_terminal_without_result >"$$root/tests.log" || { cat "$$root/tests.log"; exit 1; }; \
	cat "$$root/tests.log"; \
	for name in $(controle_depart) $(controle_commandes) desktop362_send_receipt_guidance_keeps_the_original_key desktop362_burst_is_separate_and_requires_the_live_operator desktop362_slow_reads_never_hold_sends_or_receipts desktop362_slow_address_registry_never_holds_messages_or_ledger spec104_s16_s17_s18_lecture_exacte_fragments_et_changement spec104_s30_passage_utile_unicode_offset_original_et_lecture_ciblee \
	  ledger362_exact_read_beyond_window_preserves_participation desktop362_exact_receipt_requires_target_id_and_digest \
	  ledger362_status_requires_one_matching_envelope recent_messages_explique_search_pas_scan_sur_send_deliveries \
	  desktop362_role_substitution_ends_exclusively_and_never_grants_rights desktop362_role_substitute_receives_only_new_function_requests desktop362_role_profile_binding_survives_restart_and_returns_to_holder desktop362_role_unavailable_deputy_never_starts_or_falls_back_to_parent spec222_profiles_grants_and_versions_require_human \
	  desktop362_role_reassigned_does_not_restore_pending_authority desktop362_role_function_rechecks_exclusivity_and_person_never_substitutes \
	  desktop362_map_partial_retry_requires_the_exact_unstarted_round desktop362_once_checks_the_connected_master_before_mutation \
	  desktop362_invalid_wake_frame_has_a_bounded_refusal_without_echo desktop362_wake_capability_query_is_read_only_and_requires_identity \
	  inc080d1d67_parent_turn_is_a_distinct_refusal_without_reauthorizing inc080d1d67_graph_exposes_pending_handoff_only_for_exact_item_and_round \
	  desktop362_consumed_reminder_refuses_changes_before_cleanup desktop362_closed_reminder_cannot_be_extended_or_reserved_again desktop362_silent_probes_and_unknown_outcomes_keep_separate_budgets \
	  desktop362_graph_preflight_follows_the_inherited_worker_without_rewriting_the_request desktop362_graph_automatic_placement_needs_one_permitted_project_without_changing_pins desktop362_graph_submit_checks_all_roots_and_never_replaces_an_unreadable_receipt desktop362_graph_preflight_rejects_unrelated_or_missing_project_before_other_roots desktop362_graph_preflight_does_not_promote_a_recovery_branch_to_required \
	  desktop362_idle_release_is_bound_to_the_exact_finished_round desktop362_idle_release_rejects_incomplete_or_extended_requests_before_connecting \
	  desktop362_role_release_binds_recipient_and_project_to_the_original_choice desktop362_role_disagreement_preserves_both_answers_and_prevents_cross_receipts \
	  desktop362_specialists_full_and_compact_client_match_advertised_fields desktop362_role_group_freezes_recipients_and_keeps_each_receipt desktop362_role_service_rotates_only_among_authorized_holders desktop362_addresses_have_no_client_supplied_authority \
	  desktop362_wake_retains_only_the_original_profile_authority desktop362_personal_address_survives_restart_and_archive \
	  desktop362_personal_address_rejects_rebinding_and_collision \
	  desktop362_personal_address_does_not_leave_a_profile_on_failure \
	  desktop362_personal_address_is_never_a_session_route \
	  desktop362_personal_address_needs_current_operator_and_verified_project desktop362_personal_mailbox_reopens_only_for_the_same_active_profile \
	  desktop362_same_reference_never_substitutes_another_message \
	  desktop362_never_selects_one_of_two_owners spool362_preserves_orphan_journal_and_requires_private_files \
	  reply362_rejects_unrelated_or_changed_reply_before_reopening spec244_reponse_conservee_reouverte_et_accusee_sans_rejouer_la_demande; do \
	  grep -Fq -e "::$$name ... ok" -e "test $$name ... ok" "$$root/tests.log" || { echo "Contrôle de remise absent ou non validé : $$name" >&2; exit 1; }; \
	done

# N'exige ni paquet privé, ni compte, ni contact avec un service actif.
test-remise-portable:
	@$(environnement_fiabilite) \
	export HOME="$$TMPDIR"; \
	node apps/bridget-desktop/test/controle-remise.mjs

# Un cas manquant, renommé ou ignoré ne valide pas la campagne.
test-remise-suivi:
	@$(environnement_fiabilite) \
	export HOME="$$TMPDIR"; \
	python3 -B -m scripts.tests.suivi_remise scripts.tests.test_suivi_remise scripts.tests.test_incident_sentinel scripts.tests.test_incident_rules \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_lost_receipt_preserves_directory_and_lease \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_lock_wait_counts_towards_deadline \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_single_receipt_for_exact_command \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_metadata_default_and_opt_in \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_deadline_even_with_open_input \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_explicit_owner_and_extended_budget \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_refuses_unbounded_duration_before_start \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_no_survivor_after_parent_exit \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian_kills_child_group_on_stdin_eof_and_serializes_with_flock \
	  scripts.tests.test_post_delivery scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_stale_unknown_or_unloaded_never_notifies \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_mac_metadata_must_match_the_loaded_signed_bundle \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_hook_failure_keeps_incidents_open \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_rechecks_existing_installation_before_confirming \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_return_requires_current_report_and_exact_binary \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_return_pointer_must_be_readable_and_private \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_unverified_return_never_confirms_or_notifies \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_return_never_restores_an_incompatible_coordinator \
	  --required \
	  scripts.tests.test_incident_sentinel.IncidentSentinelTests.test_managed_362_old_is_not_orphan_without_exact_closed_mission \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_lost_receipt_preserves_directory_and_lease \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_lock_wait_counts_towards_deadline \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_single_receipt_for_exact_command \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_metadata_default_and_opt_in \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_deadline_even_with_open_input \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_explicit_owner_and_extended_budget \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_refuses_unbounded_duration_before_start \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian362_no_survivor_after_parent_exit \
	  scripts.tests.test_heavy_work_312.HeavyWork312Tests.test_guardian_kills_child_group_on_stdin_eof_and_serializes_with_flock \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_return_requires_current_report_and_exact_binary \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_return_pointer_must_be_readable_and_private \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_unverified_return_never_confirms_or_notifies \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_return_never_restores_an_incompatible_coordinator \
	  scripts.tests.test_incident_sentinel.IncidentSentinelTests.test_managed_362_macos_identity_group_and_birth_are_required \
	  scripts.tests.test_incident_sentinel.IncidentSentinelTests.test_managed_362_kernel_reads_own_test_process \
	  scripts.tests.test_incident_sentinel.IncidentSentinelTests.test_managed_362_linux_age_rejects_recycled_group_zombie_and_other_users \
	  scripts.tests.test_incident_sentinel.IncidentSentinelTests.test_managed_362_worker_mode_never_writes_or_sends \
	  scripts.tests.test_incident_sentinel.IncidentSentinelTests.test_send_receipt_362_only_closed_with_independent_evidence \
	  scripts.tests.test_incident_rules.RulesTests.test_send_receipt_362_consult_without_replaying \
	  scripts.tests.test_incident_sentinel.IncidentSentinelTests.test_expired_before_start_362_needs_exact_evidence_and_resolved_report \
	  scripts.tests.test_post_delivery.PostDeliveryTests.test_pression362_ne_purge_pas_target_si_observation_incomplete \
	  scripts.tests.test_post_delivery.PostDeliveryTests.test_delivery362_no_confirmation_or_cleanup_after_sync_failure \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_stale_unknown_or_unloaded_never_notifies \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_mac_metadata_must_match_the_loaded_signed_bundle \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_hook_failure_keeps_incidents_open \
	  scripts.tests.test_deploy_fleet.DeployFleetTests.test_delivery362_rechecks_existing_installation_before_confirming

# Sur le Mac de qualification, employer les deux exécutables du même passage.
# Les comptes et les racines des projets de test sont éphémères.
test-remise-bureau: test-remise test-remise-suivi
	python3 scripts/build.py cargo --local build --locked -p bridget-daemon --features desktop-link --bin bridget --bin bridget-desktop-link
	@$(MAKE) test-remise-parcours

# Les contrôles du moteur peuvent libérer le cache. Refuser toute autre
# provenance et garder les programmes figés pendant les parcours du Bureau.
test-remise-parcours:
	@$(environnement_fiabilite) \
	root="$$TMPDIR"; \
	trap 'if [ $$? -eq 0 ]; then rm -rf "$$root"; else echo "Dossier de qualification à contrôler : $$root" >&2; fi' EXIT; \
	for binary in bridget bridget-desktop-link; do \
	  src="$(abspath $(CARGO_TARGET_DIR))/debug/$$binary"; \
	  test -x "$$src" && grep -Fq "$(CURDIR)/crates/bridget-daemon/" "$$src.d" || \
	    { echo "Compiler les deux exécutables du dossier de travail avant la recette du Bureau."; exit 1; }; \
	  cp "$$src" "$$root/$$binary"; cmp "$$src" "$$root/$$binary"; \
	done; \
	export HOME="$$TMPDIR"; \
	export BRIDGET_TEST_CLI="$$root/bridget"; \
	link="$$root/bridget-desktop-link"; \
	shasum -a 256 "$$BRIDGET_TEST_CLI" "$$link" >"$$root/empreintes"; \
	cd apps/bridget-desktop; \
	node test/controle-remise.mjs --bureau; \
	node test/reprise-boite.mjs "$$link"; \
	node test/charge-remise.mjs "$$link" 10 identique; \
	node test/charge-remise.mjs "$$link" 100; \
	node test/charge-remise.mjs "$$link" 100 reconnexion; \
	node test/charge-postes.mjs "$$link" 100; \
	node test/browser.mjs "$$link"; \
	if [ "$$(uname -s)" = Darwin ]; then \
	  env -u DESKTOP_EXECUTABLE -u DESKTOP_TEST_LOCAL DESKTOP_EVIDENCE="$${DESKTOP_EVIDENCE:+$$DESKTOP_EVIDENCE/mac}" node test/desktop.mjs; \
	fi; \
	shasum -a 256 -c "$$root/empreintes"


fmt:
	cargo fmt --all

fmt-check:
	cargo fmt --all -- --check

clippy:
	python3 scripts/build.py cargo clippy --workspace --all-targets --locked --features bridget-daemon/test-support -- -D warnings

build release test test-fiabilite test-remise clippy: check-build-target

check-build-target:
	@test -n "$$CARGO_TARGET_DIR" || { printf '%s\n' 'Cible de compilation indisponible : vérifiez la configuration et le volume avant de relancer cette recette.' >&2; exit 2; }

lint: clippy fmt-check

lint-scripts:
	ruff check scripts
	for f in scripts/*.sh; do bash -n "$$f" || exit 1; done

daemon: release
	RUST_LOG=info "$(RELEASE_BIN)" daemon

install: release
	@echo "Installation du binaire bridget..."
	install -d $(INSTALL_DIR)
	install -m 755 "$(RELEASE_BIN)" "$(INSTALL_DIR)/$(BINARY)"
	@echo "Installation du service launchd..."
	install -d $(dir $(LAUNCHD_PLIST))
	@python3 -c "import os; home=os.path.expanduser('~'); print(f'''\
<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
    <key>Label</key><string>com.bridget.daemon</string>\n\
    <key>ProgramArguments</key>\n\
    <array>\n\
        <string>{home}/.local/bin/bridget</string>\n\
        <string>daemon</string>\n\
    </array>\n\
    <key>EnvironmentVariables</key>\n\
    <dict>\n\
        <key>RUST_LOG</key><string>info</string>\n\
        <key>HOME</key><string>{home}</string>\n\
    </dict>\n\
    <key>RunAtLoad</key><true/>\n\
    <key>KeepAlive</key><true/>\n\
    <key>StandardOutPath</key><string>{home}/.cache/bridget/daemon-stdout.log</string>\n\
    <key>StandardErrorPath</key><string>{home}/.cache/bridget/daemon-stderr.log</string>\n\
</dict>\n\
</plist>''')" > "$(LAUNCHD_PLIST)"
	launchctl load $(LAUNCHD_PLIST) 2>/dev/null || true
	@echo ""
	@echo "Bridget installé !"
	@echo "  Binaire : $(INSTALL_DIR)/$(BINARY)"
	@echo "  Service : launchd (com.bridget.daemon)"
	@echo ""
	@echo "Usage :"
	@echo "  bridget codex        Lance Codex + connexion daemon"
	@echo "  bridget claude       Lance Claude + connexion daemon"
	@echo "  bridget send --to N  Envoie un message"
	@echo "  bridget who          Liste les agents"
	@echo "  bridget daemon       Lance le daemon manuellement"
	python3 scripts/build.py installed --target "$$CARGO_TARGET_DIR" --binary "$(INSTALL_DIR)/$(BINARY)"

uninstall:
	@echo "Arrêt du daemon..."
	launchctl unload $(LAUNCHD_PLIST) 2>/dev/null || true
	@echo "Suppression du binaire..."
	rm -f $(INSTALL_DIR)/$(BINARY)
	rm -f $(LAUNCHD_PLIST)
	@echo "Bridget désinstallé."

clean:
	python3 scripts/build.py clean

clean-builds:
	python3 scripts/build.py clean $(if $(DRY_RUN),--dry-run,)

test-build-cleanup:
	python3 -m unittest discover -s scripts/tests -p 'test_build_cleanup.py' -v

install-k1:
	@chmod +x scripts/install-k1.sh
	@scripts/install-k1.sh \
		$(if $(CATALOGUE_PATH),--catalogue-path $(CATALOGUE_PATH),) \
		$(if $(FORCE),--force,) \
		$(if $(SKIP_SERVICES)$(SKIP_LAUNCHD),--skip-services,) \
		$(if $(SKIP_VERIFY),--skip-verify,) \
		$(if $(VERIFY_DAEMON_ONLY),--verify-daemon-only,) \
		$(if $(VERIFY_GUICHET),--verify-guichet,)

test-install-k1-preflight:
	@scripts/test-install-k1-preflight.sh
	@scripts/test-install-k1-exclusion.sh

install-ronde:
	@scripts/install-bridget-ronde.sh --config $(MAICIE_CONFIG) \
		$(if $(RONDE_REPORT_DIR),--report-dir $(RONDE_REPORT_DIR),) \
		$(if $(RONDE_INTERVAL),--interval-seconds $(RONDE_INTERVAL),) \
		$(if $(FORCE),--force,) \
		$(if $(SKIP_ACTIVATE),--skip-activate,)

test-ronde:
	@scripts/test-bridget-ronde.sh
