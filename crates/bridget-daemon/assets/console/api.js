const TOKEN_KEY = "bridget_console_token";
let pendingSession = null;

function resolveApiUrl(path) {
  const raw = String(path || "");
  if (/^https?:\/\//i.test(raw)) return raw;
  const clean = raw.replace(/^\/+/, "");
  return new URL(clean, document.baseURI).toString();
}

export function getToken() {
  try { return sessionStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
}
function setToken(t) {
  try { t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY); } catch {}
}
async function rehydrateSessionToken() {
  if (pendingSession) return pendingSession;
  pendingSession = (async () => {
    const r = await fetch(resolveApiUrl("/api/session"), { method: "GET", credentials: "same-origin", cache: "no-store" });
    const p = await r.json().catch(() => null);
    if (!r.ok || !p || !p.client_token) {
      const err = new Error((p && (p.message || p.error)) || "Navigateur non appairé : exécutez `bridget ui` une fois pour autoriser ce navigateur.");
      err.status = r.status || 401;
      err.payload = p;
      throw err;
    }
    setToken(p.client_token);
    return p.client_token;
  })();
  try { return await pendingSession; } finally { pendingSession = null; }
}
export async function apiRequest(path, options = {}, retried = false) {
  const token = getToken() || (await rehydrateSessionToken());
  const headers = { "x-bridget-token": token, ...(options.body ? { "content-type": "application/json" } : {}), ...(options.headers || {}) };
  const resp = await fetch(resolveApiUrl(path), { ...options, credentials: "same-origin", headers });
  const payload = await resp.json().catch(() => null);
  if (!resp.ok) {
    if (resp.status === 401 && !retried && payload && payload.error === "token_required") {
      setToken("");
      return apiRequest(path, options, true);
    }
    const err = new Error((payload && (payload.message || payload.error || payload.next_action)) || (resp.status === 401 ? "Session expirée ou non autorisée : relancez bridget ui." : `Requête refusée (${resp.status}).`));
    err.status = resp.status;
    err.payload = payload;
    throw err;
  }
  return payload;
}
export const fetchInstanceSettings = () => apiRequest("/api/settings/instance");
export const saveInstanceSettings = (body) => apiRequest("/api/settings/instance", { method: "POST", body: JSON.stringify(body) });
export const fetchIntrospection24h = () => apiRequest("/api/introspection/24h");
export const runIntrospection24h = () => apiRequest("/api/introspection/run", { method: "POST", body: JSON.stringify({}) });
export const actIntrospection24h = (suggestion_id, action) => apiRequest("/api/introspection/action", { method: "POST", body: JSON.stringify({ suggestion_id, action }) });
