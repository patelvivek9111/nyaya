// API client. The session cookie is sent automatically (same origin). Every
// request that changes something carries X-Requested-With, which the server
// requires as protection against cross-site request forgery.

// The signed-in user, set by App after /api/auth/me.
let me = null;
export function setCurrentUser(u) { me = u; }
export function getIdentity() {
  return me ?? { name: "", role: "" };
}

function headers(extra = {}) {
  return { "X-Requested-With": "nyaya", ...extra };
}
async function handle(res) {
  if (res.status === 401 && !res.url.includes("/api/auth/login")) window.dispatchEvent(new Event("nyaya:signed-out"));
  const type = res.headers.get("content-type") || "";
  const body = type.includes("json") ? await res.json() : await res.text();
  if (!res.ok) throw new Error(body?.error || `Request failed (${res.status})`);
  return body;
}

export const api = {
  get: (url) => fetch(url, { headers: headers() }).then(handle),
  post: (url, data = {}) => fetch(url, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify(data) }).then(handle),
  patch: (url, data = {}) => fetch(url, { method: "PATCH", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify(data) }).then(handle),
  del: (url) => fetch(url, { method: "DELETE", headers: headers() }).then(handle),
  put: (url, data = {}) => fetch(url, { method: "PUT", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify(data) }).then(handle),
  upload: (url, form) => fetch(url, { method: "POST", headers: headers(), body: form }).then(handle),
  // Downloads go through fetch so the identity headers reach the audit log.
  blob: async (url) => {
    const res = await fetch(url, { headers: headers() });
    if (!res.ok) { let m = `Request failed (${res.status})`; try { m = (await res.json()).error ?? m; } catch { /* not JSON */ } throw new Error(m); }
    return res.blob();
  },
  download: async (url, filename) => {
    const res = await fetch(url, { headers: headers() });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  },
  openHtml: async (url) => {
    const win = window.open("", "_blank");
    const res = await fetch(url, { headers: headers() });
    const html = await res.text();
    const blob = new Blob([html], { type: "text/html" });
    if (win) win.location.href = URL.createObjectURL(blob);
  },
};
