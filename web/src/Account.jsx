// Sign-in page, password change and the account menu.
import React, { useEffect, useRef, useState } from "react";
import { KeyRound, LogOut, Settings } from "lucide-react";
import { api } from "./api.js";
import { Avatar, ErrorNote, Modal, Notice, useAction } from "./ui.jsx";

export function SignIn({ onSignedIn }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [demo, setDemo] = useState(null);
  const { busy, error, run } = useAction();
  const [notice, setNotice] = useState("");
  useEffect(() => {
    api.get("/api/auth/demo").then(setDemo).catch(() => {});
    api.get("/api/status").then((s) => setNotice(s.notice ?? "")).catch(() => {});
  }, []);
  const submit = (e) => {
    e.preventDefault();
    run(async () => onSignedIn(await api.post("/api/auth/login", { username, password })));
  };
  return (
    <div className="signin">
      <form className="signin-card" onSubmit={submit}>
        <div className="wordmark"><span className="wordmark-glyph">N</span><span className="wordmark-text">Nyaya</span></div>
        <h1>Sign in</h1>
        <label className="field">Username<input autoFocus autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} /></label>
        <label className="field">Password<input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        {notice && <p className="signin-notice" role="note"><strong>Notice.</strong> {notice}</p>}
        <ErrorNote error={error} />
        <button className="btn primary" disabled={busy || !username || !password}>{busy ? "Signing in…" : "Sign in"}</button>
        <p className="small muted">Accounts are created by your office administrator. Five wrong passwords lock an account for 15 minutes. You are signed out after 30 minutes without activity.</p>
      </form>
      {demo && (
        <div className="signin-demo">
          <Notice tone="warn">
            <strong>Demo data.</strong> These accounts exist only for the fictional demo cases. Password for all of them: <code>nyaya-demo-2026</code>. An administrator should create real accounts and remove the demo offices before real use.
          </Notice>
          {demo.offices.map((o) => (
            <div key={o.name} className="signin-office">
              <div className="side-label">{o.name}</div>
              {o.users.map((u) => (
                <button type="button" key={u.username} className="team-chip" onClick={() => { setUsername(u.username); setPassword(""); }}>
                  <Avatar name={u.name} />
                  <div><strong>{u.name}{u.admin ? " · admin" : ""}</strong><span>{u.role} · {u.username}</span></div>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ChangePassword({ forced, onClose }) {
  const [f, setF] = useState({ current: "", next: "", again: "" });
  const [done, setDone] = useState(false);
  const { busy, error, setError, run } = useAction();
  const submit = () => {
    if (f.next !== f.again) return setError("The new passwords do not match.");
    return run(async () => { await api.post("/api/auth/password", { current: f.current, next: f.next }); setDone(true); });
  };
  return (
    <Modal title={forced ? "Choose your own password" : "Change password"} onClose={() => (forced && !done ? null : onClose(done))}>
      {done ? (
        <>
          <p>Password changed. Your other sessions were signed out.</p>
          <div className="modal-actions"><button className="btn primary" onClick={() => onClose(true)}>Continue</button></div>
        </>
      ) : (
        <>
          {forced && <p className="small">Your administrator set a temporary password. Choose your own before continuing.</p>}
          <label className="field">Current password<input type="password" autoComplete="current-password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} /></label>
          <label className="field">New password (at least 12 characters)<input type="password" autoComplete="new-password" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} /></label>
          <label className="field">New password again<input type="password" autoComplete="new-password" value={f.again} onChange={(e) => setF({ ...f, again: e.target.value })} /></label>
          <ErrorNote error={error} />
          <div className="modal-actions">
            {!forced && <button className="btn" onClick={() => onClose(false)}>Cancel</button>}
            <button className="btn primary" disabled={busy || !f.current || f.next.length < 12} onClick={submit}>Change password</button>
          </div>
        </>
      )}
    </Modal>
  );
}

export function AccountMenu({ me, onSignOut, onPassword }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const on = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    window.addEventListener("mousedown", on);
    return () => window.removeEventListener("mousedown", on);
  }, [open]);
  return (
    <div className="account" ref={ref}>
      {open && (
        <div className="account-menu" role="menu">
          <div className="account-office small muted">{me.office?.name}</div>
          {me.admin && <a role="menuitem" href="#/admin" onClick={() => setOpen(false)}><Settings aria-hidden />Office administration</a>}
          <button role="menuitem" onClick={() => { setOpen(false); onPassword(); }}><KeyRound aria-hidden />Change password</button>
          <button role="menuitem" onClick={onSignOut}><LogOut aria-hidden />Sign out</button>
        </div>
      )}
      <button className="me" onClick={() => setOpen(!open)} aria-expanded={open} title="Account">
        <Avatar name={me.name} />
        <span className="me-text"><strong>{me.name}</strong><span>{me.role}</span></span>
      </button>
    </div>
  );
}
