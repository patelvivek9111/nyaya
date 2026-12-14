// People records. The sources name people in many ways ("Officer Reyes",
// "D. Reyes", "Unidentified man"); a person record says which names are the
// same person, what part they play in the case and, when known, their date
// of birth (so Nyaya knows who is a minor).
//
// Two kinds of link:
// - Aliases: names that always mean this person ("D. Reyes" and "Officer
//   D. Reyes"). Linking them is ordinary case work and is audited.
// - Identifications: "in these events, the unidentified man is Marcus
//   Hale". A label such as "Unidentified man" can cover different people in
//   different events, so an identification names the events it covers. It
//   says who someone is, so it needs a written reason and an attorney's
//   approval, like a booking photo on an unidentified card.

import crypto from "node:crypto";
import { isUnidentified } from "./photos.js";

export const ROLES = {
  victim: "Victim",
  witness: "Witness",
  officer: "Officer",
  suspect: "Suspect",
  defendant: "Defendant",
  client: "Client",
  other: "Other",
};

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const id = (p) => `${p}-${crypto.randomBytes(5).toString("hex")}`;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const liveRecords = (people) => (people ?? []).filter((p) => !p.archivedAt);

// Age in whole years on a date.
export function ageOn(dob, date) {
  if (!DATE.test(dob ?? "") || !DATE.test(date ?? "")) return null;
  const [y1, m1, d1] = dob.split("-").map(Number);
  const [y2, m2, d2] = date.split("-").map(Number);
  return y2 - y1 - (m2 < m1 || (m2 === m1 && d2 < d1) ? 1 : 0);
}

// The date a person's age matters for: the earliest dated event in the case
// (the incident), or today when the case has no dated events.
export function caseDate(events) {
  const dates = events.filter((e) => e.state !== "rejected" && DATE.test(e.date ?? "")).map((e) => e.date).sort();
  return dates[0] ?? new Date().toISOString().slice(0, 10);
}

// Under 18 at the time of the events, or today.
export function isMinor(record, events) {
  if (!record?.dob) return false;
  const then = ageOn(record.dob, caseDate(events));
  const now = ageOn(record.dob, new Date().toISOString().slice(0, 10));
  return (then != null && then < 18) || (now != null && now < 18);
}

// The record a name belongs to (its own name or an alias).
export function recordFor(people, name) {
  return liveRecords(people).find((p) => p.name === name || (p.aliases ?? []).includes(name)) ?? null;
}

// The record a name means in one event: an approved identification for that
// event wins, then the name's record.
export function resolve(people, name, eventId) {
  for (const p of liveRecords(people)) {
    if (eventId && (p.identifications ?? []).some((i) => i.status === "approved" && !i.archivedAt && i.label === name && i.eventIds.includes(eventId))) return p;
  }
  return isUnidentified(name) ? null : recordFor(people, name);
}

function cleanName(v, what = "Name") {
  const s = String(v ?? "").trim().replace(/\s+/g, " ");
  if (s.length < 2 || s.length > 120) throw bad(`${what} must be 2 to 120 characters.`);
  return s;
}

function cleanDob(v) {
  if (v == null || v === "") return null;
  const s = String(v);
  if (!DATE.test(s) || Number.isNaN(Date.parse(s))) throw bad("Date of birth must be a date (YYYY-MM-DD).");
  if (s > new Date().toISOString().slice(0, 10) || s < "1900-01-01") throw bad("That date of birth is not possible.");
  return s;
}

// Aliases must be names on this case's board, not unidentified labels (those
// are linked per event by an identification), and not another record's.
function cleanAliases(list, { people, names, self }) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw bad("aliases must be a list of names.");
  const out = [...new Set(list.map((n) => cleanName(n, "Alias")))];
  for (const n of out) {
    if (isUnidentified(n)) throw bad(`"${n}" can mean different people in different events. Link it with an identification instead.`);
    if (!names.has(n)) throw bad(`"${n}" is not a name in this case's sources.`);
    const other = liveRecords(people).find((p) => p.id !== self && (p.name === n || (p.aliases ?? []).includes(n)));
    if (other) throw bad(`"${n}" already belongs to ${other.name}.`);
  }
  return out;
}

export function newRecord(body, { people, names, who }) {
  const b = body && typeof body === "object" ? body : {};
  const name = cleanName(b.name);
  if (isUnidentified(name)) throw bad("Give the person's name. To say who an unidentified person is, add an identification to a named person.");
  if (recordFor(people, name)) throw bad(`There is already a record for ${name}.`);
  const role = b.role == null || b.role === "" ? null : String(b.role);
  if (role && !ROLES[role]) throw bad("Unknown role.");
  const now = new Date().toISOString();
  return {
    id: id("PER"), name, role, dob: cleanDob(b.dob),
    aliases: cleanAliases((b.aliases ?? []).filter((n) => n !== name), { people, names, self: null }),
    notes: String(b.notes ?? "").trim().slice(0, 1000),
    identifications: [], createdBy: who.name, createdAt: now,
  };
}

export function patchRecord(rec, body, { people, names }) {
  const b = body && typeof body === "object" ? body : {};
  const out = {};
  if ("name" in b) {
    const name = cleanName(b.name);
    if (isUnidentified(name)) throw bad("Give the person's name.");
    const other = recordFor(people, name);
    if (other && other.id !== rec.id) throw bad(`There is already a record for ${name}.`);
    out.name = name;
  }
  if ("role" in b) {
    if (b.role != null && b.role !== "" && !ROLES[b.role]) throw bad("Unknown role.");
    out.role = b.role || null;
  }
  if ("dob" in b) out.dob = cleanDob(b.dob);
  if ("notes" in b) out.notes = String(b.notes ?? "").trim().slice(0, 1000);
  if ("aliases" in b) out.aliases = cleanAliases((b.aliases ?? []).filter((n) => n !== (out.name ?? rec.name)), { people, names, self: rec.id });
  return out;
}

// "In these events, <label> is this person."
export function newIdentification(rec, body, { events, people, who, lawyer }) {
  const b = body && typeof body === "object" ? body : {};
  const label = cleanName(b.label, "The name in the sources");
  if (!isUnidentified(label)) throw bad("Identifications are for unidentified people. For other names, add an alias.");
  const ids = [...new Set(Array.isArray(b.eventIds) ? b.eventIds.map(String) : [])];
  if (!ids.length) throw bad("Choose the events this identification covers.");
  for (const eid of ids) {
    const e = events.find((x) => x.id === eid);
    if (!e || e.state === "rejected") throw bad("One of the events is not in this case.");
    if (!(e.actors ?? []).includes(label)) throw bad(`"${label}" is not named in the event "${e.title}".`);
    const taken = liveRecords(people).find((p) => p.id !== rec.id && (p.identifications ?? []).some((i) => !i.archivedAt && i.status !== "rejected" && i.label === label && i.eventIds.includes(eid)));
    if (taken) throw bad(`In "${e.title}", ${label} is already identified as ${taken.name}.`);
  }
  const reason = String(b.reason ?? "").trim().slice(0, 1000);
  if (reason.length < 10) throw bad("Write how this person was identified (at least 10 characters), for example the lineup, the witness and the date.");
  const now = new Date().toISOString();
  return {
    id: id("IDN"), label, eventIds: ids, reason, by: who.name, at: now,
    status: lawyer ? "approved" : "pending",
    ...(lawyer ? { approvedBy: who.name, approvedAt: now } : {}),
  };
}
