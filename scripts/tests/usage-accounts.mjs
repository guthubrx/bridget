import assert from "node:assert/strict";
import { findYieldAccount } from "../../crates/bridget-daemon/assets/console/views/usage.js";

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
