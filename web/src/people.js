// People records on the client: the same rules as server/people.js, for
// showing who a name means. The server decides; this only displays.

export const ROLES = { victim: "Victim", witness: "Witness", officer: "Officer", suspect: "Suspect", defendant: "Defendant", client: "Client", other: "Other" };
export const isUnidentified = (name) => /unidentified|unknown/i.test(name ?? "");
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const liveRecords = (people) => (people ?? []).filter((p) => !p.archivedAt);

export function recordFor(people, name) {
  return liveRecords(people).find((p) => p.name === name || (p.aliases ?? []).includes(name)) ?? null;
}

// The record a name means in one event: an approved identification for that
// event wins, then the name's own record.
export function resolve(people, name, eventId) {
  for (const p of liveRecords(people)) {
    if (eventId && (p.identifications ?? []).some((i) => i.status === "approved" && !i.archivedAt && i.label === name && i.eventIds.includes(eventId))) return p;
  }
  return isUnidentified(name) ? null : recordFor(people, name);
}

export function ageOn(dob, date) {
  if (!DATE.test(dob ?? "") || !DATE.test(date ?? "")) return null;
  const [y1, m1, d1] = dob.split("-").map(Number);
  const [y2, m2, d2] = date.split("-").map(Number);
  return y2 - y1 - (m2 < m1 || (m2 === m1 && d2 < d1) ? 1 : 0);
}

export function caseDate(events) {
  const dates = events.filter((e) => e.state !== "rejected" && DATE.test(e.date ?? "")).map((e) => e.date).sort();
  return dates[0] ?? new Date().toISOString().slice(0, 10);
}

export function isMinor(record, events) {
  if (!record?.dob) return false;
  const then = ageOn(record.dob, caseDate(events));
  const now = ageOn(record.dob, new Date().toISOString().slice(0, 10));
  return (then != null && then < 18) || (now != null && now < 18);
}
