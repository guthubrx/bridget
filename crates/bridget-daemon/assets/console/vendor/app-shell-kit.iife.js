/* @guthubrx/app-shell-kit - bundle navigateur IIFE (zero style inline, CSP strict) */
(function (globalObj) {
  'use strict';

function genererCssAppShell() {
    return [
        '/* @guthubrx/app-shell-kit v0.2.0 - coque unifiee Option A (CSP strict, zero style inline) */',
        '.as-app {',
        '  --as-sb-w: 240px;',
        '  display: grid;',
        '  grid-template-columns: var(--as-sb-w) 6px minmax(0, 1fr);',
        '  min-height: 100vh;',
        '  background: var(--bg, #141414);',
        '  color: var(--text, #f2f2f2);',
        '}',
        '.as-app.as-sb-w-180, .as-app.rm-sb-w-180 { --as-sb-w: 180px; }',
        '.as-app.as-sb-w-196, .as-app.rm-sb-w-196 { --as-sb-w: 196px; }',
        '.as-app.as-sb-w-200, .as-app.rm-sb-w-200 { --as-sb-w: 200px; }',
        '.as-app.as-sb-w-220, .as-app.rm-sb-w-220 { --as-sb-w: 220px; }',
        '.as-app.as-sb-w-228, .as-app.rm-sb-w-228 { --as-sb-w: 228px; }',
        '.as-app.as-sb-w-240, .as-app.rm-sb-w-240 { --as-sb-w: 240px; }',
        '.as-app.as-sb-w-260, .as-app.rm-sb-w-260 { --as-sb-w: 260px; }',
        '.as-app.as-sb-w-268, .as-app.rm-sb-w-268 { --as-sb-w: 268px; }',
        '.as-app.as-sb-w-280, .as-app.rm-sb-w-280 { --as-sb-w: 280px; }',
        '.as-app.as-sb-w-300, .as-app.rm-sb-w-300 { --as-sb-w: 300px; }',
        '.as-app.as-sb-w-308, .as-app.rm-sb-w-308 { --as-sb-w: 308px; }',
        '.as-app.as-sb-w-320, .as-app.rm-sb-w-320 { --as-sb-w: 320px; }',
        '.as-app.as-sb-w-340, .as-app.rm-sb-w-340 { --as-sb-w: 340px; }',
        '.as-app.as-sb-w-360, .as-app.rm-sb-w-360 { --as-sb-w: 360px; }',
        '.as-app.is-navrail { grid-template-columns: 60px 6px minmax(0, 1fr); }',
        '.as-sidebar {',
        '  position: sticky;',
        '  top: 0;',
        '  height: 100vh;',
        '  background: var(--sidebar, #181818);',
        '  border-right: 1px solid var(--border, #2b313c);',
        '  padding: 10px 8px;',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 8px;',
        '  overflow-x: hidden;',
        '  overflow-y: auto;',
        '  z-index: 30;',
        '}',
        '.as-app.is-navrail .as-sidebar { padding: 10px 6px; align-items: center; overflow: visible; }',
        '.as-brand-row {',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: space-between;',
        '  gap: 6px;',
        '  min-height: 32px;',
        '  padding: 2px 4px 6px;',
        '}',
        '.as-app.is-navrail .as-brand-row { justify-content: center; padding: 2px 0 6px; }',
        '.as-brand-id { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }',
        '.as-app.is-navrail .as-brand-id { display: none; }',
        '.as-brand-logo { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }',
        '.as-brand-title {',
        '  font-weight: 700;',
        '  font-size: 14px;',
        '  color: var(--text, #f2f2f2);',
        '  white-space: nowrap;',
        '  overflow: hidden;',
        '  text-overflow: ellipsis;',
        '}',
        '.as-rail-toggle, .as-mobile-burger {',
        '  width: 30px;',
        '  height: 30px;',
        '  border-radius: 5px;',
        '  border: 1px solid var(--border, #2b313c);',
        '  background: transparent;',
        '  color: var(--text-2, #c9c9c9);',
        '  display: inline-flex;',
        '  align-items: center;',
        '  justify-content: center;',
        '  cursor: pointer;',
        '  flex-shrink: 0;',
        '}',
        '.as-rail-toggle:hover, .as-mobile-burger:hover { border-color: var(--border-strong); color: var(--text); }',
        '.as-mobile-burger { display: none; }',
        '.as-search-btn {',
        '  width: 100%;',
        '  height: 32px;',
        '  padding: 0 9px;',
        '  border-radius: 5px;',
        '  border: 1px solid var(--border, #2b313c);',
        '  background: var(--panel, #1c2028);',
        '  color: var(--muted, #8b949e);',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: space-between;',
        '  gap: 8px;',
        '  font-size: 12px;',
        '  cursor: pointer;',
        '}',
        '.as-search-btn:hover { border-color: var(--border-strong); color: var(--text); }',
        '.as-search-btn-l { display: inline-flex; align-items: center; gap: 7px; min-width: 0; }',
        '.as-kbd {',
        '  padding: 1px 5px;',
        '  border-radius: 4px;',
        '  border: 1px solid var(--border, #2b313c);',
        '  font-family: var(--font-mono, ui-monospace, monospace);',
        '  font-size: 10.5px;',
        '  color: var(--muted, #8b949e);',
        '}',
        '.as-app.is-navrail .as-search-btn { width: 40px; height: 36px; padding: 0; justify-content: center; }',
        '.as-nav-stack { display: flex; flex-direction: column; gap: 3px; width: 100%; }',
        '.as-app.is-navrail .as-nav-stack { align-items: center; }',
        '.as-sidebar .nav-group-label {',
        '  font-size: 10.5px;',
        '  font-weight: 700;',
        '  text-transform: uppercase;',
        '  letter-spacing: 0.05em;',
        '  color: var(--muted, #8b949e);',
        '  padding: 8px 8px 3px;',
        '}',
        '.as-sidebar .nav-item {',
        '  width: 100%;',
        '  min-height: 34px;',
        '  padding: 6px 9px;',
        '  border-radius: 5px;',
        '  border: 1px solid transparent;',
        '  background: transparent;',
        '  color: var(--text-2, #c9c9c9);',
        '  font-size: 12.5px;',
        '  font-weight: 500;',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: space-between;',
        '  gap: 8px;',
        '  cursor: pointer;',
        '  position: relative;',
        '  text-align: left;',
        '}',
        '.as-sidebar .nav-item:hover { background: var(--sub, #262626); color: var(--text, #f2f2f2); }',
        '.as-sidebar .nav-item.is-active, .as-sidebar .nav-item.active {',
        '  background: var(--panel, #1c2028);',
        '  border-color: var(--border, #2b313c);',
        '  color: var(--text, #f2f2f2);',
        '  font-weight: 600;',
        '}',
        '.as-sidebar .nav-item-left { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }',
        '.as-sidebar .nav-txt { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
        '.as-sidebar .nav-monogram {',
        '  width: 22px;',
        '  height: 22px;',
        '  border-radius: 4px;',
        '  border: 1px solid var(--border-strong, #38404d);',
        '  background: var(--sub, #262626);',
        '  display: inline-flex;',
        '  align-items: center;',
        '  justify-content: center;',
        '  font-size: 10.5px;',
        '  font-weight: 700;',
        '  flex-shrink: 0;',
        '}',
        '.as-sidebar .nav-count {',
        '  font-size: 11px;',
        '  font-family: var(--font-mono, ui-monospace, monospace);',
        '  padding: 1px 6px;',
        '  border-radius: 4px;',
        '  background: var(--sub, #262626);',
        '  color: var(--muted, #8b949e);',
        '  flex-shrink: 0;',
        '}',
        '.as-sidebar .nav-count.is-warn { background: var(--warn-soft); color: var(--warn); border: 1px solid var(--warn-border); }',
        '.as-sidebar .nav-count.is-err { background: var(--err-soft); color: var(--err); border: 1px solid var(--err-border); }',
        '.as-app.is-navrail .nav-group-label,',
        '.as-app.is-navrail .nav-txt,',
        '.as-app.is-navrail .as-kbd,',
        '.as-app.is-navrail .sidebar-foot-txt {',
        '  display: none;',
        '}',
        '.as-app.is-navrail .as-sidebar .nav-item,',
        '.as-app.is-navrail .as-sidebar .rail-btn {',
        '  width: 40px;',
        '  height: 36px;',
        '  padding: 0;',
        '  justify-content: center;',
        '}',
        '.as-app.is-navrail .as-sidebar .nav-count:not(.is-warn):not(.is-err) { display: none; }',
        '.as-app.is-navrail .as-sidebar .nav-count.is-warn,',
        '.as-app.is-navrail .as-sidebar .nav-count.is-err {',
        '  position: absolute;',
        '  top: 2px;',
        '  right: 2px;',
        '  padding: 0 4px;',
        '  font-size: 9.5px;',
        '  line-height: 14px;',
        '}',
        '.as-sidebar-bottom {',
        '  margin-top: auto;',
        '  padding-top: 8px;',
        '  border-top: 1px solid var(--border, #2b313c);',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 6px;',
        '  width: 100%;',
        '}',
        '.app.is-navrail .as-sidebar-bottom, .as-app.is-navrail .as-sidebar-bottom { align-items: center; }',
        '.as-sidebar-settings-btn { width: 100%; }',
        '.as-resizer { width: 6px; cursor: col-resize; background: transparent; position: relative; z-index: 25; }',
        '.as-resizer:hover, .as-resizer.is-dragging { background: var(--accent-soft, rgba(37, 125, 225, 0.2)); }',
        '.as-main-col { display: flex; flex-direction: column; min-width: 0; min-height: 100vh; }',
        '.as-topbar {',
        '  position: sticky;',
        '  top: 0;',
        '  z-index: 25;',
        '  height: 48px;',
        '  padding: 0 16px;',
        '  background: var(--panel, #1c2028);',
        '  border-bottom: 1px solid var(--border, #2b313c);',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: space-between;',
        '  gap: 12px;',
        '  flex-shrink: 0;',
        '}',
        '.as-topbar-left, .as-topbar-right { display: flex; align-items: center; gap: 8px; min-width: 0; }',
        '.as-hist-btns { display: inline-flex; gap: 4px; flex-shrink: 0; }',
        '.as-hist-btn {',
        '  width: 28px;',
        '  height: 28px;',
        '  border-radius: 5px;',
        '  border: 1px solid var(--border, #2b313c);',
        '  background: var(--bg, #141414);',
        '  color: var(--text-2, #c9c9c9);',
        '  display: inline-flex;',
        '  align-items: center;',
        '  justify-content: center;',
        '  cursor: pointer;',
        '}',
        '.as-hist-btn:disabled { opacity: 0.35; cursor: not-allowed; }',
        '.as-breadcrumbs {',
        '  display: flex; align-items: center; gap: 6px; font-size: 12.5px;',
        '  color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;',
        '}',
        '.as-topbar-sep { width: 1px; height: 18px; background: var(--border-strong, #38404d); flex-shrink: 0; }',
        '.as-workspace-split { flex: 1 1 auto; min-height: 0; display: flex; min-width: 0; }',
        '.as-view-main { flex: 1 1 auto; min-width: 0; }',
        '/* Infobulles instantanees sur le rail compact */',
        '.as-app.is-navrail .as-tip-side:hover::after,',
        '.as-app.is-navrail .as-tip-side:focus-visible::after {',
        '  content: attr(data-tip);',
        '  position: absolute;',
        '  left: calc(100% + 8px);',
        '  top: 50%;',
        '  transform: translateY(-50%);',
        '  padding: 4px 8px;',
        '  border-radius: 4px;',
        '  border: 1px solid var(--border-strong, #38404d);',
        '  background: var(--panel, #1c2028);',
        '  color: var(--text, #f2f2f2);',
        '  font-size: 11.5px;',
        '  white-space: nowrap;',
        '  z-index: 80;',
        '  pointer-events: none;',
        '}',
        '.as-mobile-backdrop { display: none; }',
        '@media (max-width: 960px) {',
        '  .as-app, .as-app.is-navrail { grid-template-columns: 1fr; }',
        '  .as-resizer { display: none; }',
        '  .as-mobile-burger { display: inline-flex; }',
        '  .as-sidebar { position: fixed; left: 0; top: 0; width: 260px; transform: translateX(-100%); transition: transform 160ms ease; z-index: 60; }',
        '  .as-sidebar.is-mobile-open { transform: translateX(0); }',
        '  .as-mobile-backdrop.is-open { display: block; position: fixed; inset: 0; background: rgba(0, 0, 0, 0.48); z-index: 55; }',
        '}',
        '/* Palette commande Cmd+K */',
        '.as-cmdk-backdrop {',
        '  position: fixed; inset: 0; z-index: 95; background: rgba(0, 0, 0, 0.52);',
        '  display: flex; align-items: flex-start; justify-content: center; padding-top: 12vh;',
        '}',
        '.as-cmdk-backdrop[hidden] { display: none; }',
        '.as-cmdk-box {',
        '  width: min(560px, 92vw); border-radius: 6px; border: 1px solid var(--border-strong);',
        '  background: var(--panel); box-shadow: 0 14px 36px rgba(0, 0, 0, 0.4); overflow: hidden;',
        '}',
        '.as-cmdk-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--border); }',
        '.as-cmdk-input { flex: 1 1 auto; border: 0; background: transparent; color: var(--text); font-size: 13.5px; outline: none; }',
        '.as-cmdk-list { max-height: 320px; overflow-y: auto; padding: 6px; display: flex; flex-direction: column; gap: 2px; }',
        '.as-cmdk-item {',
        '  width: 100%; border: 0; border-radius: 4px; padding: 7px 10px;',
        '  background: transparent; color: var(--text); display: flex; justify-content: space-between;',
        '  gap: 8px; text-align: left; cursor: pointer; font-size: 12.5px;',
        '}',
        '.as-cmdk-item:hover, .as-cmdk-item.is-selected { background: var(--sub, #262626); }',
        '.as-cmdk-meta { color: var(--muted); font-size: 11.5px; }',
        '/* Formulaire Securite & acces */',
        '.as-sec-actions { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 8px; }',
        '.as-sec-form { display: flex; flex-direction: column; gap: 10px; }',
        '.as-sec-field { display: flex; flex-direction: column; gap: 4px; }',
        '.as-sec-label { font-size: 12px; color: var(--muted, #8b949e); }',
        '.as-sec-input {',
        '  height: 32px; padding: 0 9px; border-radius: 4px;',
        '  border: 1px solid var(--border-strong, #38404d);',
        '  background: var(--surface, #161920); color: var(--text, #e6edf3); font-size: 13px;',
        '}',
        '.as-sec-btn {',
        '  height: 30px; padding: 0 11px; border-radius: 4px;',
        '  border: 1px solid var(--border-strong, #38404d);',
        '  background: var(--panel, #1c2028); color: var(--text, #e6edf3);',
        '  font-size: 12.5px; font-weight: 500; cursor: pointer;',
        '  display: inline-flex; align-items: center; justify-content: center;',
        '}',
        '.as-sec-btn:hover { border-color: var(--accent, #6c88e8); }',
        '.as-sec-btn:disabled { opacity: 0.6; cursor: default; }',
        '.as-sec-btn-primary { border-color: var(--accent, #6c88e8); background: var(--accent, #6c88e8); color: #ffffff; }',
        '.as-sec-btn-danger { border-color: var(--err, #d9534f); background: var(--err-soft, rgba(217, 83, 79, 0.14)); color: var(--err, #d9534f); }',
        '.as-sec-msg { margin-top: 8px; padding: 6px 9px; border-radius: 4px; font-size: 12px; }',
        '.as-sec-msg-err { background: var(--err-soft, rgba(217, 83, 79, 0.14)); border: 1px solid var(--err, #d9534f); color: var(--err, #d9534f); }',
        '.as-sec-result { display: flex; flex-direction: column; gap: 8px; }',
        '.as-sec-secret-row {',
        '  display: flex; align-items: center; justify-content: space-between; gap: 10px;',
        '  padding: 6px 8px; border: 1px solid var(--border, #2b313c);',
        '  border-radius: 4px; background: var(--panel, #1c2028);',
        '}',
        '.as-sec-secret-meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }',
        '.as-sec-secret-code {',
        '  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;',
        '  font-size: 11.5px; color: var(--text, #e6edf3); word-break: break-all;',
        '}',
        '@media (prefers-reduced-motion: reduce) { .as-sidebar { transition: none; } }',
        '',
    ].join('\n');
}

async function copierTexteSecurite(texte, bouton) {
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    if (!nav?.clipboard?.writeText) {
        bouton.textContent = 'Sélectionner';
        return;
    }
    try {
        await nav.clipboard.writeText(texte);
        const ancien = bouton.textContent ?? 'Copier';
        bouton.textContent = 'Copié';
        const win = bouton.ownerDocument.defaultView;
        if (win) {
            win.setTimeout(() => {
                bouton.textContent = ancien;
            }, 1500);
        }
    }
    catch {
        bouton.textContent = 'Sélectionner';
    }
}
function creerSectionSecuriteAcces(port) {
    let formulaireOuvert = false;
    let confirmerDesactivation = false;
    let resultatEnrolement = null;
    let erreur = '';
    let enCours = false;
    const dessiner = (conteneur) => {
        const doc = conteneur.ownerDocument;
        const etat = port.lireEtat();
        const wrap = doc.createElement('div');
        wrap.className = 'sk-users-stack';
        const carte = doc.createElement('div');
        carte.className = 'sk-users-card';
        const titre = doc.createElement('div');
        titre.className = 'sk-users-title';
        titre.textContent = etat.actif
            ? 'Protection par mot de passe active'
            : 'Mode local sur cet ordinateur';
        carte.appendChild(titre);
        const desc = doc.createElement('div');
        desc.className = 'sk-users-login';
        const nomCompte = etat.acteur || etat.identifiant || 'utilisateur';
        desc.textContent = etat.actif
            ? `Connecté avec « ${nomCompte} » (mot de passe et code de validation).`
            : `${port.nomApplication} tourne uniquement sur cet ordinateur (127.0.0.1). Aucun mot de passe n'est requis tant que l'accès reste local.`;
        carte.appendChild(desc);
        if (erreur) {
            const errEl = doc.createElement('div');
            errEl.className = 'as-sec-msg as-sec-msg-err';
            errEl.textContent = erreur;
            carte.appendChild(errEl);
        }
        if (etat.configurable) {
            const actions = doc.createElement('div');
            actions.className = 'as-sec-actions';
            if (!etat.actif) {
                const btnOuvrir = doc.createElement('button');
                btnOuvrir.type = 'button';
                btnOuvrir.className = 'as-sec-btn';
                btnOuvrir.textContent = formulaireOuvert
                    ? 'Masquer le formulaire'
                    : "Protéger l'accès par mot de passe";
                btnOuvrir.addEventListener('click', () => {
                    formulaireOuvert = !formulaireOuvert;
                    erreur = '';
                    dessiner(conteneur);
                });
                actions.appendChild(btnOuvrir);
            }
            else if (etat.local) {
                if (!confirmerDesactivation) {
                    const btnDesact = doc.createElement('button');
                    btnDesact.type = 'button';
                    btnDesact.className = 'as-sec-btn';
                    btnDesact.textContent = 'Désactiver la protection';
                    btnDesact.addEventListener('click', () => {
                        confirmerDesactivation = true;
                        erreur = '';
                        dessiner(conteneur);
                    });
                    actions.appendChild(btnDesact);
                }
                else {
                    const btnConf = doc.createElement('button');
                    btnConf.type = 'button';
                    btnConf.className = 'as-sec-btn as-sec-btn-danger';
                    btnConf.disabled = enCours;
                    btnConf.textContent = enCours ? 'Désactivation...' : 'Confirmer la désactivation';
                    btnConf.addEventListener('click', () => {
                        void (async () => {
                            enCours = true;
                            erreur = '';
                            dessiner(conteneur);
                            try {
                                await port.desactiver();
                                confirmerDesactivation = false;
                                resultatEnrolement = null;
                                formulaireOuvert = false;
                                port.apresChangement?.();
                            }
                            catch (err) {
                                erreur = err instanceof Error ? err.message : 'Désactivation impossible';
                            }
                            finally {
                                enCours = false;
                                dessiner(conteneur);
                            }
                        })();
                    });
                    const btnAnnul = doc.createElement('button');
                    btnAnnul.type = 'button';
                    btnAnnul.className = 'as-sec-btn';
                    btnAnnul.textContent = 'Annuler';
                    btnAnnul.addEventListener('click', () => {
                        confirmerDesactivation = false;
                        dessiner(conteneur);
                    });
                    actions.appendChild(btnConf);
                    actions.appendChild(btnAnnul);
                }
            }
            carte.appendChild(actions);
        }
        wrap.appendChild(carte);
        if (formulaireOuvert && !etat.actif && etat.configurable) {
            const formCard = doc.createElement('form');
            formCard.className = 'sk-users-card as-sec-form';
            const fTitre = doc.createElement('div');
            fTitre.className = 'sk-users-title';
            fTitre.textContent = 'Activer la protection';
            formCard.appendChild(fTitre);
            const champId = doc.createElement('label');
            champId.className = 'as-sec-field';
            const lblId = doc.createElement('span');
            lblId.className = 'as-sec-label';
            lblId.textContent = 'Identifiant';
            const inpId = doc.createElement('input');
            inpId.type = 'text';
            inpId.className = 'as-sec-input';
            inpId.required = true;
            inpId.value = port.identifiantDefaut ?? 'francois';
            champId.appendChild(lblId);
            champId.appendChild(inpId);
            formCard.appendChild(champId);
            const champMdp = doc.createElement('label');
            champMdp.className = 'as-sec-field';
            const lblMdp = doc.createElement('span');
            lblMdp.className = 'as-sec-label';
            lblMdp.textContent = 'Mot de passe (10 caractères minimum)';
            const inpMdp = doc.createElement('input');
            inpMdp.type = 'password';
            inpMdp.className = 'as-sec-input';
            inpMdp.required = true;
            inpMdp.minLength = 10;
            inpMdp.autocomplete = 'new-password';
            champMdp.appendChild(lblMdp);
            champMdp.appendChild(inpMdp);
            formCard.appendChild(champMdp);
            const btnValider = doc.createElement('button');
            btnValider.type = 'submit';
            btnValider.className = 'as-sec-btn as-sec-btn-primary';
            btnValider.disabled = enCours;
            btnValider.textContent = enCours ? 'Activation...' : 'Activer la protection';
            formCard.appendChild(btnValider);
            formCard.addEventListener('submit', (ev) => {
                ev.preventDefault();
                void (async () => {
                    enCours = true;
                    erreur = '';
                    dessiner(conteneur);
                    try {
                        const res = await port.activer({
                            identifiant: inpId.value.trim(),
                            mot_de_passe: inpMdp.value,
                            avec_jeton: true,
                        });
                        resultatEnrolement = res;
                        formulaireOuvert = false;
                        port.apresChangement?.();
                    }
                    catch (err) {
                        erreur = err instanceof Error ? err.message : 'Activation impossible';
                    }
                    finally {
                        enCours = false;
                        dessiner(conteneur);
                    }
                })();
            });
            wrap.appendChild(formCard);
        }
        if (resultatEnrolement) {
            const resCard = doc.createElement('div');
            resCard.className = 'sk-users-card as-sec-result';
            const rTitre = doc.createElement('div');
            rTitre.className = 'sk-users-title';
            rTitre.textContent = 'Clés à conserver (affichées une seule fois)';
            resCard.appendChild(rTitre);
            const lignes = [
                { label: 'Clé application TOTP', valeur: resultatEnrolement.secret_totp },
                { label: 'Codes de secours', valeur: resultatEnrolement.codes_secours.join('  ') },
            ];
            if (resultatEnrolement.jeton) {
                lignes.push({ label: 'Jeton API', valeur: resultatEnrolement.jeton });
            }
            for (const item of lignes) {
                const row = doc.createElement('div');
                row.className = 'as-sec-secret-row';
                const meta = doc.createElement('div');
                meta.className = 'as-sec-secret-meta';
                const lbl = doc.createElement('span');
                lbl.className = 'as-sec-label';
                lbl.textContent = item.label;
                const code = doc.createElement('code');
                code.className = 'as-sec-secret-code';
                code.textContent = item.valeur;
                meta.appendChild(lbl);
                meta.appendChild(code);
                const btnCopy = doc.createElement('button');
                btnCopy.type = 'button';
                btnCopy.className = 'as-sec-btn';
                btnCopy.textContent = 'Copier';
                btnCopy.addEventListener('click', () => {
                    void copierTexteSecurite(item.valeur, btnCopy);
                });
                row.appendChild(meta);
                row.appendChild(btnCopy);
                resCard.appendChild(row);
            }
            wrap.appendChild(resCard);
        }
        conteneur.replaceChildren(wrap);
    };
    return {
        id: 'securite',
        titre: 'Sécurité & accès',
        description: "Protection de l'accès local et à distance en un clic",
        groupe: 'Serveur',
        icone: 'shield',
        ordre: 20,
        motsCles: ['securite', 'mot de passe', 'protection', 'jeton', 'acces'],
        badge: () => (port.lireEtat().actif ? 'Protégé' : 'Local'),
        monter: dessiner,
    };
}

function initialiserSocleAtelier(options) {
    const doc = options.documentCible ?? (typeof document !== 'undefined' ? document : undefined);
    const win = (options.fenetreCible ?? (typeof window !== 'undefined' ? window : undefined));
    const themeKit = options.themeKit !== undefined ? options.themeKit : (win?.ThemeKit ?? null);
    const settingsKit = options.settingsKit !== undefined ? options.settingsKit : (win?.SettingsKit ?? null);
    let themeCtrl = null;
    let settingsModal = null;
    let desabonnerTheme = null;
    const synchroniserSombre = (etat) => {
        if (!etat || !doc?.body)
            return;
        doc.body.classList.toggle('dark', Boolean(etat.estSombre));
    };
    if (themeKit && doc) {
        const themeDefaut = options.themeDefaut ?? 'kairn-classique';
        themeCtrl = themeKit.creerControleurThemes({
            themes: themeKit.THEMES_DEFAUT,
            stockage: themeKit.creerStockageLocal(options.cleStockageThemes),
            racine: doc.documentElement,
            corps: doc.body,
            defaut: {
                mode: options.modeDefaut ?? 'dark',
                themeClair: themeDefaut,
                themeSombre: themeDefaut,
                styleIcones: options.styleIconesDefaut ?? 'equilibre',
            },
        });
        synchroniserSombre(themeCtrl.etat());
        const unsub = themeCtrl.abonner((etatTheme) => {
            synchroniserSombre(etatTheme);
            options.surChangementTheme?.(etatTheme);
        });
        if (typeof unsub === 'function') {
            desabonnerTheme = unsub;
        }
    }
    if (settingsKit) {
        const sections = [];
        if (themeKit && themeCtrl) {
            const sectionApparence = themeKit.creerSectionApparence(themeCtrl, {
                groupe: 'Interface',
                ordre: 10,
                description: options.descriptionApparence ??
                    'Choisissez un thème clair, un thème sombre et le style des icônes',
            });
            sectionApparence.badge = () => (themeCtrl?.etat().estSombre ? 'Sombre' : 'Clair');
            sections.push(sectionApparence);
        }
        if (options.portSecurite) {
            sections.push(creerSectionSecuriteAcces(options.portSecurite));
        }
        if (options.sectionsSupplementaires) {
            sections.push(...options.sectionsSupplementaires);
        }
        settingsModal = settingsKit.creerModaleParametres({
            titre: options.titreParametres ?? 'Paramètres',
            sections,
            raccourciClavier: false,
        });
    }
    const ouvrirParametres = (sectionId) => {
        if (!settingsModal)
            return;
        settingsModal.ouvrir(sectionId ?? 'apparence');
    };
    const fermerParametres = () => {
        if (!settingsModal)
            return;
        settingsModal.fermer();
    };
    const basculerClairSombre = () => {
        if (!themeCtrl)
            return;
        if (typeof themeCtrl.basculerClairSombre === 'function') {
            themeCtrl.basculerClairSombre();
            return;
        }
        if (typeof themeCtrl.definirMode === 'function') {
            themeCtrl.definirMode(themeCtrl.etat().estSombre ? 'light' : 'dark');
        }
    };
    const estSombre = () => {
        if (themeCtrl)
            return Boolean(themeCtrl.etat().estSombre);
        return Boolean(doc?.body?.classList.contains('dark'));
    };
    const ecouteurClavier = (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key === ',') {
            ev.preventDefault();
            if (settingsModal?.estOuvert?.()) {
                fermerParametres();
            }
            else {
                ouvrirParametres('apparence');
            }
        }
    };
    if (doc) {
        doc.addEventListener('keydown', ecouteurClavier);
    }
    const detruire = () => {
        if (doc) {
            doc.removeEventListener('keydown', ecouteurClavier);
        }
        if (desabonnerTheme) {
            desabonnerTheme();
        }
    };
    return {
        themeCtrl,
        settingsModal,
        ouvrirParametres,
        fermerParametres,
        basculerClairSombre,
        estSombre,
        detruire,
    };
}

const ICONE_MENU_COQUE = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">' +
    '<line x1="2.5" y1="4.2" x2="13.5" y2="4.2" stroke="currentColor" stroke-width="1.6"/>' +
    '<line x1="2.5" y1="8" x2="13.5" y2="8" stroke="currentColor" stroke-width="1.6"/>' +
    '<line x1="2.5" y1="11.8" x2="13.5" y2="11.8" stroke="currentColor" stroke-width="1.6"/></svg>';
const ICONE_RECHERCHE_COQUE = '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">' +
    '<circle cx="7.2" cy="7.2" r="4.6" fill="none" stroke="currentColor" stroke-width="1.5"/>' +
    '<line x1="10.6" y1="10.6" x2="14" y2="14" stroke="currentColor" stroke-width="1.7"/></svg>';
function echapperCoque(valeur) {
    return String(valeur ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
function rendreBoutonParametresBas(options) {
    const id = echapperCoque(options.id ?? 'btnSettings');
    const libelle = echapperCoque(options.libelle ?? 'Paramètres');
    const raccourci = echapperCoque(options.raccourci ?? '⌘,');
    const act = options.actif ? ' is-active' : '';
    const cls = `nav-item rail-btn as-sidebar-settings-btn sidebar-settings-btn as-tip-side rm-tip-side${act}`;
    return [
        `<button type="button" class="${cls}" id="${id}" data-tip="${libelle} (${raccourci})" aria-label="Ouvrir les paramètres">`,
        `  <span class="nav-item-left">${options.iconeHtml}<span class="nav-txt">${libelle}</span></span>`,
        `  <span class="nav-count">${raccourci}</span>`,
        '</button>',
    ].join('\n');
}
/**
 * Rend la coque unifiée Option A : sidebar pleine hauteur à gauche avec bouton Replier/Déplier en haut,
 * 1 seul DOM repliable en rail 60 px, topbar 48 px dans la colonne principale et Paramètres ⌘, tout en bas.
 */
function rendreCoqueHtml(options) {
    const railCls = options.railCompact ? ' is-navrail' : '';
    const largeurCls = options.classeLargeurSidebar
        ? ` ${echapperCoque(options.classeLargeurSidebar)}`
        : options.largeurSidebarPx
            ? ` as-sb-w-${Math.round(options.largeurSidebarPx)}`
            : '';
    const nomApp = echapperCoque(options.nomApplication);
    const nomProj = options.nomProjet ? echapperCoque(options.nomProjet) : '';
    const mono = echapperCoque(options.monogrammeProjet ?? (options.nomProjet || options.nomApplication).slice(0, 2).toUpperCase());
    const titreVue = echapperCoque(options.titreVue);
    const idToast = echapperCoque(options.idHoteToast ?? 'toastHost');
    const mobileCls = options.mobileOuvert ? ' is-mobile-open' : '';
    const backdropCls = options.mobileOuvert ? ' is-open' : '';
    const tipRepli = options.railCompact ? 'Déplier la navigation' : 'Replier en rail compact (60 px)';
    const ariaExp = options.railCompact ? 'false' : 'true';
    const boutonRepli = options.boutonRepliHtml ??
        `<button type="button" class="as-rail-toggle as-tip-side rm-tip-side" id="btnToggleNavrail" ` +
            `data-tip="${tipRepli}" aria-label="${tipRepli}" aria-expanded="${ariaExp}">${ICONE_MENU_COQUE}</button>`;
    const rech = options.rechercheRapide;
    const rechId = rech ? echapperCoque(rech.idBouton ?? 'btnCmdK') : '';
    const rechLib = rech ? echapperCoque(rech.libelle ?? 'Chercher...') : '';
    const rechTip = rech ? echapperCoque(rech.libelle ?? 'Recherche rapide') : '';
    const rechRacc = rech ? echapperCoque(rech.raccourci ?? '⌘K') : '';
    const rechIco = rech ? (rech.iconeHtml ?? ICONE_RECHERCHE_COQUE) : '';
    const rechercheHtml = rech
        ? [
            `<button type="button" class="as-search-btn as-tip-side rm-tip-side" id="${rechId}" ` +
                `data-tip="${rechTip} (${rechRacc})" aria-label="Recherche rapide">`,
            `  <span class="as-search-btn-l">${rechIco}<span class="nav-txt">${rechLib}</span></span>`,
            `  <span class="as-kbd">${rechRacc}</span>`,
            '</button>',
        ].join('\n')
        : '';
    const groupesHtml = options.groupesNavigation
        .filter((g) => g.elements.length > 0)
        .map((g) => {
        const itemsHtml = g.elements
            .map((it) => {
            const act = it.actif ? ' is-active' : '';
            const tone = it.alerteCritique ? ' is-err' : it.alerte ? ' is-warn' : '';
            const cnt = typeof it.compteur === 'number' && it.compteur > 0
                ? `<span class="nav-count${tone}">${it.compteur}</span>`
                : '';
            const attrs = it.attributsHtml ? ` ${it.attributsHtml}` : '';
            const lib = echapperCoque(it.libelle);
            return [
                `<button type="button" class="nav-item rail-btn as-tip-side rm-tip-side${act}" ` +
                    `data-tip="${lib}" aria-label="${lib}"${attrs}>`,
                `  <span class="nav-item-left">${it.iconeHtml}<span class="nav-txt">${lib}</span></span>`,
                `  ${cnt}`,
                '</button>',
            ].join('\n');
        })
            .join('\n');
        return `<div class="nav-group-label">${echapperCoque(g.titre)}</div>\n${itemsHtml}`;
    })
        .join('\n');
    const projetBloc = nomProj
        ? [
            '<div class="nav-group-label">Projet</div>',
            `<div class="nav-item as-tip-side rm-tip-side" data-tip="${nomProj}">`,
            `  <span class="nav-item-left"><span class="nav-monogram">${mono}</span><span class="nav-txt">${nomProj}</span></span>`,
            '</div>',
        ].join('\n')
        : '';
    const hist = options.historique;
    const histHtml = hist
        ? [
            '<div class="as-hist-btns">',
            `  <button type="button" class="as-hist-btn" id="${echapperCoque(hist.idReculer ?? 'btnHistBack')}" ` +
                `aria-label="Page précédente" title="Précédent"${hist.peutReculer ? '' : ' disabled'}>←</button>`,
            `  <button type="button" class="as-hist-btn" id="${echapperCoque(hist.idAvancer ?? 'btnHistFwd')}" ` +
                `aria-label="Page suivante" title="Suivant"${hist.peutAvancer ? '' : ' disabled'}>→</button>`,
            '</div>',
        ].join('\n')
        : '';
    const filHtml = options.filArianeHtml ??
        [
            '<nav class="as-breadcrumbs brand-crumbs" aria-label="Fil d\'Ariane">',
            `  <span class="brand-mark">${nomApp}</span>`,
            nomProj ? `  <span class="crumb-sep">/</span><span class="crumb-proj">${nomProj}</span>` : '',
            `  <span class="crumb-sep">/</span><span class="crumb-view">${titreVue}</span>`,
            '</nav>',
        ]
            .filter(Boolean)
            .join('\n');
    const btnParametres = rendreBoutonParametresBas({ iconeHtml: options.iconeParametresHtml });
    const piedDiscret = options.piedDiscretHtml ?? '';
    return [
        `<div class="app as-app${largeurCls}${railCls}" id="appShell">`,
        `  <aside class="sidebar as-sidebar${mobileCls}" id="appSidebar" aria-label="Navigation principale">`,
        '    <div class="as-brand-row">',
        '      <div class="as-brand-id">',
        options.logoHtml ? `        <span class="as-brand-logo">${options.logoHtml}</span>` : '',
        `        <span class="as-brand-title">${nomApp}</span>`,
        '      </div>',
        `      ${boutonRepli}`,
        '    </div>',
        rechercheHtml,
        options.contenuSidebarAvantNavHtml ?? '',
        '    <div class="nav-stack as-nav-stack">',
        projetBloc,
        groupesHtml,
        '    </div>',
        '    <div class="sidebar-bottom as-sidebar-bottom">',
        `      ${btnParametres}`,
        piedDiscret,
        '    </div>',
        '  </aside>',
        '  <div class="rm-sidebar-resizer as-resizer" id="sidebarResizer" role="separator" ' +
            'aria-orientation="vertical" aria-label="Ajuster la largeur de la barre latérale"></div>',
        `  <div class="as-mobile-backdrop${backdropCls}" id="mobileNavBackdrop"></div>`,
        '  <div class="as-main-col">',
        '    <header class="topbar as-topbar">',
        '      <div class="topbar-left as-topbar-left">',
        `        <button type="button" class="as-mobile-burger" id="mobileMenuBtn" aria-label="Ouvrir la navigation">${ICONE_MENU_COQUE}</button>`,
        histHtml,
        filHtml,
        '      </div>',
        '      <div class="topbar-right as-topbar-right">',
        options.badgesHautHtml ? `        ${options.badgesHautHtml}<span class="topbar-sep as-topbar-sep"></span>` : '',
        `        ${options.boutonThemeHtml}`,
        options.boutonCopierLienHtml ?? '',
        options.actionsHautSupplementairesHtml ?? '',
        '      </div>',
        '    </header>',
        '    <div class="workspace-split as-workspace-split">',
        `      <main class="view-main as-view-main" id="viewMain">${options.contenuPrincipalHtml}</main>`,
        options.voletDroitHtml ?? '',
        '    </div>',
        '  </div>',
        `  <div id="${idToast}"></div>`,
        '</div>',
    ]
        .filter(Boolean)
        .join('\n');
}

const PALIERS_LARGEUR_SIDEBAR = Object.freeze([
    180, 200, 220, 240, 260, 280, 300, 320, 340, 360,
]);
function trouverPalierProcheAs(largeur) {
    let meilleur = PALIERS_LARGEUR_SIDEBAR[3];
    let ecartMin = Number.POSITIVE_INFINITY;
    for (const palier of PALIERS_LARGEUR_SIDEBAR) {
        const ecart = Math.abs(palier - largeur);
        if (ecart < ecartMin) {
            ecartMin = ecart;
            meilleur = palier;
        }
    }
    return meilleur;
}
function creerStockageNavrailLocal(cle) {
    return {
        lire() {
            try {
                const brut = typeof localStorage !== 'undefined' ? localStorage.getItem(cle) : null;
                if (!brut)
                    return null;
                return JSON.parse(brut);
            }
            catch {
                return null;
            }
        },
        ecrire(etat) {
            try {
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem(cle, JSON.stringify(etat));
                }
            }
            catch {
                // Stockage indisponible (navigation privée ou quota).
            }
        },
    };
}
/**
 * Contrôleur clé en main du navrail unifié Option A :
 * bascule rail 60 px, drag par paliers CSP avec bascule auto (< 116 px / > 142 px), tiroir mobile et persistance.
 */
function creerControleurNavrail(options) {
    const stockage = options.stockage ?? (options.cleStockage ? creerStockageNavrailLocal(options.cleStockage) : null);
    const charge = stockage?.lire() ?? null;
    const seuilRepli = options.seuilRepliPx ?? 116;
    const seuilDepli = options.seuilDepliPx ?? 142;
    const etatCourant = {
        railCompact: typeof charge?.railCompact === 'boolean' ? charge.railCompact : Boolean(options.railInitial),
        largeurPx: trouverPalierProcheAs(typeof charge?.largeurPx === 'number' ? charge.largeurPx : (options.largeurDefautPx ?? 240)),
        mobileOuvert: false,
    };
    const doc = options.racineCoque.ownerDocument;
    const sidebar = options.racineCoque.querySelector('.as-sidebar, .sidebar');
    function appliquerClasses() {
        options.racineCoque.classList.toggle('is-navrail', etatCourant.railCompact && !etatCourant.mobileOuvert);
        for (const p of PALIERS_LARGEUR_SIDEBAR) {
            options.racineCoque.classList.remove(`as-sb-w-${p}`);
            options.racineCoque.classList.remove(`rm-sb-w-${p}`);
        }
        options.racineCoque.classList.add(`as-sb-w-${etatCourant.largeurPx}`);
        if (sidebar) {
            sidebar.classList.toggle('is-mobile-open', etatCourant.mobileOuvert);
        }
        if (options.voileMobile) {
            options.voileMobile.classList.toggle('is-open', etatCourant.mobileOuvert);
        }
        if (options.boutonRepli) {
            const tip = etatCourant.railCompact ? 'Déplier la navigation' : 'Replier en rail compact (60 px)';
            options.boutonRepli.setAttribute('aria-expanded', etatCourant.railCompact ? 'false' : 'true');
            options.boutonRepli.setAttribute('data-tip', tip);
            options.boutonRepli.setAttribute('aria-label', tip);
        }
    }
    function persisterEtNotifier() {
        stockage?.ecrire({ railCompact: etatCourant.railCompact, largeurPx: etatCourant.largeurPx });
        appliquerClasses();
        options.surChangement?.({ ...etatCourant });
    }
    function basculerRail(forcer) {
        etatCourant.railCompact = typeof forcer === 'boolean' ? forcer : !etatCourant.railCompact;
        if (etatCourant.mobileOuvert) {
            etatCourant.mobileOuvert = false;
        }
        persisterEtNotifier();
    }
    function definirLargeur(largeurPx) {
        etatCourant.largeurPx = trouverPalierProcheAs(largeurPx);
        persisterEtNotifier();
    }
    function basculerMobile(forcer) {
        etatCourant.mobileOuvert = typeof forcer === 'boolean' ? forcer : !etatCourant.mobileOuvert;
        appliquerClasses();
        options.surChangement?.({ ...etatCourant });
    }
    const surClicRepli = () => {
        basculerRail();
    };
    const surClicMobile = () => {
        basculerMobile();
    };
    const surClicVoile = () => {
        basculerMobile(false);
    };
    const surClavier = (ev) => {
        if (ev.key === 'Escape' && etatCourant.mobileOuvert) {
            basculerMobile(false);
        }
    };
    let enDrag = false;
    let departX = 0;
    let largeurDepart = etatCourant.largeurPx;
    const surMove = (ev) => {
        if (!enDrag)
            return;
        const rawW = largeurDepart + (ev.clientX - departX);
        if (rawW < seuilRepli && !etatCourant.railCompact) {
            etatCourant.railCompact = true;
            persisterEtNotifier();
            return;
        }
        if (rawW > seuilDepli && etatCourant.railCompact) {
            etatCourant.railCompact = false;
            etatCourant.largeurPx = trouverPalierProcheAs(rawW);
            persisterEtNotifier();
            return;
        }
        if (!etatCourant.railCompact) {
            const palier = trouverPalierProcheAs(rawW);
            if (palier !== etatCourant.largeurPx) {
                etatCourant.largeurPx = palier;
                persisterEtNotifier();
            }
        }
    };
    const surUp = () => {
        if (!enDrag)
            return;
        enDrag = false;
        options.poigneeRedimension?.classList.remove('is-dragging');
    };
    const surDown = (ev) => {
        ev.preventDefault();
        enDrag = true;
        departX = ev.clientX;
        largeurDepart = etatCourant.railCompact ? 60 : etatCourant.largeurPx;
        options.poigneeRedimension?.classList.add('is-dragging');
    };
    options.boutonRepli?.addEventListener('click', surClicRepli);
    options.boutonMobile?.addEventListener('click', surClicMobile);
    options.voileMobile?.addEventListener('click', surClicVoile);
    options.poigneeRedimension?.addEventListener('mousedown', surDown);
    doc.addEventListener('mousemove', surMove);
    doc.addEventListener('mouseup', surUp);
    doc.addEventListener('keydown', surClavier);
    appliquerClasses();
    return {
        etat: () => ({ ...etatCourant }),
        basculerRail,
        definirLargeur,
        basculerMobile,
        detruire() {
            options.boutonRepli?.removeEventListener('click', surClicRepli);
            options.boutonMobile?.removeEventListener('click', surClicMobile);
            options.voileMobile?.removeEventListener('click', surClicVoile);
            options.poigneeRedimension?.removeEventListener('mousedown', surDown);
            doc.removeEventListener('mousemove', surMove);
            doc.removeEventListener('mouseup', surUp);
            doc.removeEventListener('keydown', surClavier);
        },
    };
}
/** Crée une palette de recherche rapide Cmd+K / Ctrl+K alimentée par un port de recherche projet. */
function creerPaletteCommande(options) {
    const doc = options.documentCible ?? document;
    const backdrop = doc.createElement('div');
    backdrop.className = 'as-cmdk-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', 'Recherche rapide');
    backdrop.hidden = true;
    const box = doc.createElement('div');
    box.className = 'as-cmdk-box';
    const head = doc.createElement('div');
    head.className = 'as-cmdk-head';
    const input = doc.createElement('input');
    input.type = 'text';
    input.className = 'as-cmdk-input';
    input.placeholder = options.placeholder ?? 'Rechercher une vue, un objet ou une action...';
    const kbd = doc.createElement('span');
    kbd.className = 'as-kbd';
    kbd.textContent = 'ESC';
    head.appendChild(input);
    head.appendChild(kbd);
    const liste = doc.createElement('div');
    liste.className = 'as-cmdk-list';
    box.appendChild(head);
    box.appendChild(liste);
    backdrop.appendChild(box);
    doc.body.appendChild(backdrop);
    let resultats = [];
    let indexActif = 0;
    function rendreListe() {
        liste.replaceChildren();
        resultats = options.rechercher(input.value);
        if (indexActif >= resultats.length) {
            indexActif = 0;
        }
        if (resultats.length === 0) {
            const vide = doc.createElement('div');
            vide.className = 'as-cmdk-meta';
            vide.textContent = 'Aucun résultat.';
            liste.appendChild(vide);
            return;
        }
        resultats.forEach((item, idx) => {
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = idx === indexActif ? 'as-cmdk-item is-selected' : 'as-cmdk-item';
            const titre = doc.createElement('span');
            titre.textContent = item.libelle;
            btn.appendChild(titre);
            if (item.detail || item.groupe) {
                const meta = doc.createElement('span');
                meta.className = 'as-cmdk-meta';
                meta.textContent = item.detail ?? item.groupe ?? '';
                btn.appendChild(meta);
            }
            btn.addEventListener('click', () => {
                fermer();
                item.executer();
            });
            liste.appendChild(btn);
        });
    }
    function ouvrir() {
        backdrop.hidden = false;
        input.value = '';
        indexActif = 0;
        rendreListe();
        input.focus();
    }
    function fermer() {
        backdrop.hidden = true;
    }
    const surInput = () => {
        indexActif = 0;
        rendreListe();
    };
    const surKeyInput = (ev) => {
        if (ev.key === 'Escape') {
            ev.preventDefault();
            fermer();
        }
        else if (ev.key === 'ArrowDown' && resultats.length > 0) {
            ev.preventDefault();
            indexActif = (indexActif + 1) % resultats.length;
            rendreListe();
        }
        else if (ev.key === 'ArrowUp' && resultats.length > 0) {
            ev.preventDefault();
            indexActif = (indexActif - 1 + resultats.length) % resultats.length;
            rendreListe();
        }
        else if (ev.key === 'Enter' && resultats[indexActif]) {
            ev.preventDefault();
            const cible = resultats[indexActif];
            fermer();
            cible.executer();
        }
    };
    const surBackdrop = (ev) => {
        if (ev.target === backdrop) {
            fermer();
        }
    };
    const surRaccourci = (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
            ev.preventDefault();
            if (backdrop.hidden)
                ouvrir();
            else
                fermer();
        }
    };
    const surBouton = () => {
        ouvrir();
    };
    input.addEventListener('input', surInput);
    input.addEventListener('keydown', surKeyInput);
    backdrop.addEventListener('click', surBackdrop);
    doc.addEventListener('keydown', surRaccourci);
    options.boutonDeclencheur?.addEventListener('click', surBouton);
    return {
        ouvrir,
        fermer,
        estOuverte: () => !backdrop.hidden,
        detruire() {
            input.removeEventListener('input', surInput);
            input.removeEventListener('keydown', surKeyInput);
            backdrop.removeEventListener('click', surBackdrop);
            doc.removeEventListener('keydown', surRaccourci);
            options.boutonDeclencheur?.removeEventListener('click', surBouton);
            backdrop.remove();
        },
    };
}

  globalObj.AppShellKit = { genererCssAppShell, creerSectionSecuriteAcces, initialiserSocleAtelier, echapperCoque, rendreBoutonParametresBas, rendreCoqueHtml, PALIERS_LARGEUR_SIDEBAR, creerControleurNavrail, creerPaletteCommande };
})(typeof globalThis !== "undefined" ? globalThis : window);
