import assert from "node:assert/strict";
import { findYieldAccount, renderUsageView } from "../../crates/bridget-daemon/assets/console/views/usage.js";

const a = { account_key: "a", account_label: "Même nom" };
const b = { ...a, account_key: "b" };
const sub = { engine: "codex", account_id: "b", account_label: a.account_label };
const other = { ...sub, account_id: "a" };
const lookup = (ranking, subscriptions = [sub, other], target = sub) =>
  findYieldAccount({ subscriptions, arbitrage: [
    { engine: "autre", ranking: [b] },
    { engine: "codex", ranking: [a] },
    { engine: "codex", ranking },
  ] }, null, target);
assert.equal(lookup([b]), b);
assert.equal(lookup([b, b]), b);
assert.equal(lookup([]), null);
assert.equal(lookup([b], [sub], { ...sub, account_email: "B" }), b);
const legacy = { account_label: a.account_label };
assert.equal(lookup([legacy]), null);
assert.equal(lookup([legacy], [sub]), legacy);
assert.equal(lookup([legacy, legacy], [sub]), null);

globalThis.window = {};
const root = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
globalThis.document = {
  documentElement: { getAttribute: () => "light" },
  getElementById: (id) => id === "accountsRoot" ? root : null,
  querySelectorAll: () => [],
};

const now = 1_798_135_255;
const weekly = { label: "7j", status: "available", remaining_percent: 100, resets_at: now + 86400 };
const short = { label: "5h", status: "available", remaining_percent: 2, resets_at: now + 3600 };
const render = (window, extra = {}) => {
  renderUsageView({
    lang: "fr",
    filter: "claude",
    data: {
      generated_at: now,
      subscriptions: [{
        id: "compte-essai",
        engine: "claude",
        account_label: "Compte essai",
        logged_in: true,
        windows: [window, weekly],
        ...extra,
      }],
    },
  });
  return root.innerHTML;
};

assert.match(render(short), /Quota de 5 h : Compte essai : 2 % restants/);
assert.match(render({ ...short, status: "rejected", remaining_percent: 0 }), /Quota de 5 h : Compte essai : épuisé \(prochain cycle /);
assert.doesNotMatch(render({ ...short, status: "reset_elapsed" }), /Quota de 5 h :/);
assert.doesNotMatch(render({ ...short, remaining_percent: 40 }), /Quota de 5 h :/);
assert.doesNotMatch(render(short, { logged_in: false }), /Quota de 5 h :/);
