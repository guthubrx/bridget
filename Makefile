.PHONY: fmt fmt-check clippy lint lint-scripts build release test test-fiabilite daemon install install-k1 test-install-k1-preflight install-ronde test-ronde uninstall clean clean-builds test-build-cleanup check-build-target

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

release:
	python3 scripts/build.py cargo build --release
	@if [ "$$(uname -s)" = Linux ]; then python3 scripts/check-linux-abi.py "$(RELEASE_BIN)"; fi

test:
	# Les tests bout-en-bout lancent target/debug/bridget : le construire d'abord.
	python3 scripts/build.py cargo build -p bridget-daemon
	python3 scripts/build.py cargo test

# Les essais de graphes ne doivent ni lire le registre personnel ni joindre le démon actif.
test-fiabilite:
	@set -eu; umask 077; \
	root=$$(mktemp -d /tmp/b.XXXXXX); \
	trap 'rm -rf "$$root"' EXIT; \
	unset BRIDGET_SOCKET; \
	export TMPDIR=$$(cd "$$root" && pwd -P); \
	export BRIDGET_HOME="$$TMPDIR/home"; mkdir "$$BRIDGET_HOME"; \
	python3 scripts/build.py cargo --local test -p bridget-daemon --lib --locked --features test-support -- daemon::native_graphs:: console_ui::tests convergence_metrics::tests automanaged::tests

fmt:
	cargo fmt --all

fmt-check:
	cargo fmt --all -- --check

clippy:
	python3 scripts/build.py cargo clippy --workspace --all-targets --locked --features bridget-daemon/test-support -- -D warnings

build release test test-fiabilite clippy: check-build-target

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
