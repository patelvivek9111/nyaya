// Nyaya reasoning layer.
// - "claude" mode: Claude Opus 5.5 with structured JSON output. Every passage ID
//   Claude cites is validated against the case record; anything that cannot be
//   tied to a real passage is labelled unsupported, never shown as fact.
// - "offline" mode: deterministic retrieval and heuristics, no network calls.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { search, tokenize } from "./search.js";

export const MODEL = process.env.NYAYA_MODEL || "claude-opus-5-5";

function credentialsPresent() {
  if (process.env.NYAYA_OFFLINE === "1") return false;
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE) return true;
  return fs.existsSync(path.join(os.homedir(), ".config", "anthropic"));
}

// Which features may use Claude. NYAYA_CLAUDE_FEATURES limits it, e.g.
// "drafting" to try Claude on drafting only; everything else stays offline.
export const FEATURES = ["questions", "extraction", "contradictions", "tables", "adversarial", "drafting", "incoming", "ocr"];
function allowed(feature) {
  const list = String(process.env.NYAYA_CLAUDE_FEATURES ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return !feature || !list.length || list.includes(feature);
}
export function aiFor() {
  const on = aiStatus().mode === "claude";
  return Object.fromEntries(FEATURES.map((f) => [f, on && allowed(f)]));
}

let client = null;
export function aiStatus(feature) {
  if (feature && !allowed(feature)) return { mode: "offline", model: null, reason: `Claude is switched off for ${feature} (NYAYA_CLAUDE_FEATURES).` };
  if (!credentialsPresent()) return { mode: "offline", model: null, reason: "No Anthropic credentials found (set ANTHROPIC_API_KEY to enable Claude)." };
  try {
    client ??= new Anthropic();
    return { mode: "claude", model: MODEL };
  } catch (err) {
    return { mode: "offline", model: null, reason: err.message };
  }
}

// ---------------------------------------------------------------------------
// Shared prompt pieces

const GUARDRAILS = `You are Nyaya, the analysis assistant inside Nyaya, a case and evidence intelligence workspace used by attorneys, prosecutors, investigators and paralegals.

Non-negotiable rules:
1. Use ONLY the case passages provided inside <case_record>. Do not use outside knowledge about the people, events or case.
2. Every factual sentence must cite one or more passage IDs exactly as given (for example "SRC-1a2b3c4d.p004"). Never invent an ID.
3. Distinguish kinds of statements: "fact" = directly stated in a cited passage (attribute it: "Officer Reyes reports..."), "inference" = your reasoning from cited passages, "gap" = something the record does not establish.
4. If the record does not answer the question, say so (abstain) and list what material would be needed. Do not guess.
5. Do not cite case law, statutes or other legal authority unless its text appears in the record. Legal research verification is not available in this workspace.
6. Never assess guilt, liability or credibility as a conclusion, never recommend charging, plea or settlement decisions, and never make final disclosure (Brady/Giglio) determinations. Those decisions belong to the responsible professional. You may point out material a human should review.
7. Preserve uncertainty: when sources disagree, present both with their citations instead of resolving the conflict.`;

function renderRecord(caseRec, sources, passages) {
  const byId = Object.fromEntries(sources.map((s) => [s.id, s]));
  const lines = passages.map((p) => {
    const s = byId[p.sourceId];
    const attrs = [`id="${p.id}"`, `source="${s?.name ?? p.sourceId}"`, `page="${p.page}"`];
    if (p.timecode) attrs.push(`timecode="${p.timecode}"`);
    if (p.speaker) attrs.push(`speaker="${p.speaker}"`);
    return `<passage ${attrs.join(" ")}>${p.text}</passage>`;
  });
  return `<case_record title="${caseRec.title}" type="${caseRec.mode}" jurisdiction="${caseRec.jurisdiction}">\n${lines.join("\n")}\n</case_record>`;
}

async function callClaude({ system, record, task, schema, effort = "medium" }) {
  if (!client) throw new Error("Claude is not configured.");
  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      cache_control: { type: "ephemeral" },
      system,
      output_config: { effort, format: { type: "json_schema", schema } },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: record, cache_control: { type: "ephemeral" } },
            { type: "text", text: task },
          ],
        },
      ],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new Error("Claude rejected the credentials (check ANTHROPIC_API_KEY).");
    if (err instanceof Anthropic.RateLimitError) throw new Error("Claude rate limit reached. Try again shortly.");
    if (err instanceof Anthropic.BadRequestError) throw new Error(`Claude request was invalid: ${err.message}`);
    if (err instanceof Anthropic.APIError) throw new Error(`Claude API error ${err.status ?? ""}: ${err.message}`);
    throw err;
  }
  if (response.stop_reason === "refusal") throw new Error(`Claude declined this request${response.stop_details?.explanation ? `: ${response.stop_details.explanation}` : "."}`);
  if (response.stop_reason === "max_tokens") throw new Error("Claude's answer was cut off (max_tokens). Try a narrower request.");
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return { data: JSON.parse(text), model: response.model, usage: response.usage };
}

function selectContext(passages, query, limit = 400) {
  if (passages.length <= limit) return passages;
  const hits = search(passages, query, limit).map((h) => h.passage.id);
  const keep = new Set(hits);
  return passages.filter((p) => keep.has(p.id));
}

function validIds(ids, allowed) {
  return [...new Set((ids || []).filter((id) => allowed.has(id)))];
}

// ---------------------------------------------------------------------------
// Time helpers (shared by offline heuristics and event normalisation)

const TIME_RE = /\b(?:(?:about|approximately|around|roughly|at)\s+)?((?:[01]?\d|2[0-3]):[0-5]\d(?:\s?[ap]\.?m\.?)?|(?:[01]\d|2[0-3])[0-5]\d\s?hours|(?:1[0-2]|0?[1-9])\s?[ap]\.?m\.?)/gi;
const DATE_RE = /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4}\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/gi;

export function timeToMinutes(t) {
  if (!t) return null;
  const s = t.toLowerCase().replace(/\./g, "").trim();
  let m = s.match(/^(\d{1,2}):(\d{2})\s?(am|pm)?$/);
  if (m) {
    let h = Number(m[1]);
    if (m[3] === "pm" && h < 12) h += 12;
    if (m[3] === "am" && h === 12) h = 0;
    return h * 60 + Number(m[2]);
  }
  m = s.match(/^(\d{2})(\d{2})\s?hours$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = s.match(/^(\d{1,2})\s?(am|pm)$/);
  if (m) {
    let h = Number(m[1]) % 12;
    if (m[2] === "pm") h += 12;
    return h * 60;
  }
  return null;
}

function sentences(text) {
  return text.match(/[^.!?]+[.!?]+["']?|[^.!?]+$/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
}

// ---------------------------------------------------------------------------
// 1. Source-grounded Q&A

const QA_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["abstained", "sentences", "gaps"],
  properties: {
    abstained: { type: "boolean", description: "true if the record does not answer the question" },
    sentences: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "kind", "passage_ids"],
        properties: {
          text: { type: "string" },
          kind: { type: "string", enum: ["fact", "inference", "gap"] },
          passage_ids: { type: "array", items: { type: "string" } },
        },
      },
    },
    gaps: { type: "array", items: { type: "string" }, description: "Material that is missing or would be needed to answer fully" },
  },
};

export async function answerQuestion({ caseRec, sources, passages, question }) {
  const status = aiStatus("questions");
  if (status.mode === "claude") {
    const ctx = selectContext(passages, question);
    const allowed = new Set(ctx.map((p) => p.id));
    const { data, model } = await callClaude({
      system: GUARDRAILS,
      record: renderRecord(caseRec, sources, ctx),
      task: `Question from the case team:\n${question}\n\nAnswer in short sentences. Each sentence is one claim with its own citations.`,
      schema: QA_SCHEMA,
    });
    const out = data.sentences.map((s) => {
      const ids = validIds(s.passage_ids, allowed);
      const unsupported = s.kind !== "gap" && ids.length === 0;
      return { text: s.text, kind: unsupported ? "unsupported" : s.kind, passageIds: ids, droppedIds: (s.passage_ids || []).filter((i) => !allowed.has(i)) };
    });
    return { mode: "claude", model, abstained: data.abstained, sentences: out, gaps: data.gaps, contextSize: ctx.length };
  }

  const hits = search(passages, question, 5);
  if (!hits.length) {
    return { mode: "offline", model: null, abstained: true, sentences: [], gaps: ["No passages in the record match this question's terms."], contextSize: 0 };
  }
  return {
    mode: "offline",
    model: null,
    abstained: false,
    sentences: hits.map((h) => ({ text: h.passage.text, kind: "excerpt", passageIds: [h.passage.id], score: Number(h.score.toFixed(2)) })),
    gaps: ["Offline mode returns the most relevant source passages verbatim. It does not interpret them. Add an Anthropic API key for analysed answers."],
    contextSize: hits.length,
  };
}

// ---------------------------------------------------------------------------
// 2. Assertion + event extraction from one source

const EXTRACT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["assertions", "events"],
  properties: {
    assertions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "attributed_to", "kind", "passage_ids", "confidence"],
        properties: {
          text: { type: "string", description: "One atomic proposition, attributed (e.g. 'Witness Park states she saw...')" },
          attributed_to: { type: "string" },
          kind: { type: "string", enum: ["fact", "inference"] },
          passage_ids: { type: "array", items: { type: "string" } },
          confidence: { type: "number", description: "0-1 confidence that the passage states this" },
        },
      },
    },
    events: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "date", "time", "time_text", "location", "actors", "passage_ids"],
        properties: {
          title: { type: "string" },
          date: { type: "string", description: "YYYY-MM-DD or empty if not stated" },
          time: { type: "string", description: "24h HH:MM or empty if not stated" },
          time_text: { type: "string", description: "The time exactly as the source words it" },
          location: { type: "string" },
          actors: { type: "array", items: { type: "string" } },
          passage_ids: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

export async function extractFromSource({ caseRec, sources, source, passages }) {
  const own = passages.filter((p) => p.sourceId === source.id);
  const status = aiStatus("extraction");
  if (status.mode === "claude") {
    const allowed = new Set(own.map((p) => p.id));
    const { data, model } = await callClaude({
      system: GUARDRAILS,
      record: renderRecord(caseRec, sources, own),
      task: `Extract from the source "${source.name}":\n- assertions: the material factual propositions it contains, each attributed to who asserts it, as separate atomic claims.\n- events: things that happened at a stated or inferable time, with the time exactly as worded.\nCite only passage IDs from this source. Do not merge or resolve claims from other sources.`,
      schema: EXTRACT_SCHEMA,
      effort: "high",
    });
    return {
      mode: "claude",
      model,
      assertions: data.assertions
        .map((a) => ({ ...a, passage_ids: validIds(a.passage_ids, allowed) }))
        .filter((a) => a.passage_ids.length),
      events: data.events
        .map((e) => ({ ...e, passage_ids: validIds(e.passage_ids, allowed) }))
        .filter((e) => e.passage_ids.length),
    };
  }

  // Offline heuristic: sentences that carry a time or date become candidates.
  const assertions = [];
  const events = [];
  for (const p of own) {
    for (const s of sentences(p.text)) {
      const times = [...s.matchAll(TIME_RE)].map((m) => m[1]);
      const dates = s.match(DATE_RE) || [];
      if (!times.length && !dates.length) continue;
      const who = p.speaker || source.custodian || source.name;
      assertions.push({ text: s, attributed_to: who, kind: "fact", passage_ids: [p.id], confidence: 0.4 });
      const mins = timeToMinutes(times[0]);
      events.push({
        title: s.length > 110 ? s.slice(0, 107) + "…" : s,
        date: "",
        time: mins == null ? "" : `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`,
        time_text: times[0] || dates[0] || "",
        location: "",
        actors: [who],
        passage_ids: [p.id],
      });
    }
  }
  return { mode: "offline", model: null, assertions, events };
}

// ---------------------------------------------------------------------------
// 3. Cross-source contradiction / corroboration candidates

export const CX_CATEGORIES = ["direct_conflict", "changed_recollection", "omission", "ambiguity", "different_vantage_point", "non_comparable_time"];

const CX_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["contradictions"],
  properties: {
    contradictions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["passage_a", "passage_b", "category", "description"],
        properties: {
          passage_a: { type: "string" },
          passage_b: { type: "string" },
          category: { type: "string", enum: CX_CATEGORIES },
          description: { type: "string", description: "Neutral description of how the two passages differ. No conclusion about who is right." },
        },
      },
    },
  },
};

export async function findContradictions({ caseRec, sources, passages, events = [] }) {
  const status = aiStatus("contradictions");
  if (status.mode === "claude") {
    const ctx = selectContext(passages, "time saw arrived left said statement");
    const allowed = new Set(ctx.map((p) => p.id));
    const { data, model } = await callClaude({
      system: GUARDRAILS,
      record: renderRecord(caseRec, sources, ctx),
      task: `Compare passages from DIFFERENT sources and list candidate discrepancies a reviewer should look at: differing times, descriptions, sequences, quantities, identities, or a fact present in one account and absent in another. Classify each carefully - do not call something a direct_conflict when it may be ambiguity, a different vantage point, or a non-comparable time. Only include pairs where both passages genuinely address the same point.`,
      schema: CX_SCHEMA,
      effort: "high",
    });
    const items = data.contradictions.filter((c) => allowed.has(c.passage_a) && allowed.has(c.passage_b) && c.passage_a !== c.passage_b);
    return { mode: "claude", model, contradictions: items };
  }

  // Offline: only compare times a reviewer has already tied to the SAME event.
  // Matching arbitrary passages by keywords produced mostly noise, so
  // cross-source detection is left to Claude.
  const pById = Object.fromEntries(passages.map((p) => [p.id, p]));
  const out = [];
  for (const e of events.filter((x) => x.state !== "rejected")) {
    const timed = e.supports
      .map((s) => ({ ...s, mins: timeToMinutes([...(s.claimedTime || "").matchAll(TIME_RE)][0]?.[1]) }))
      .filter((s) => s.mins != null && pById[s.passageId]);
    for (let i = 0; i < timed.length; i++) {
      for (let j = i + 1; j < timed.length; j++) {
        const a = timed[i];
        const b = timed[j];
        const diff = Math.abs(a.mins - b.mins);
        if (diff < 3 || pById[a.passageId].sourceId === pById[b.passageId].sourceId) continue;
        out.push({ passage_a: a.passageId, passage_b: b.passageId, category: "non_comparable_time", description: `Event "${e.title}": sources state "${a.claimedTime}" and "${b.claimedTime}" (${diff} minutes apart). Confirm whether clocks or estimates are comparable.` });
      }
    }
  }
  return { mode: "offline", model: null, contradictions: out, note: "Offline mode only compares differing times within the same timeline event. Add an Anthropic API key for cross-source contradiction detection." };
}

// ---------------------------------------------------------------------------
// 4. Review tables: answer each column's question for ONE source (one row).
// A row is processed once; the caller only asks for cells that are empty or
// stale, so adding a source or a column never re-extracts the rest.

const ROW_SCHEMA = (columnIds) => ({
  type: "object",
  additionalProperties: false,
  required: ["answers"],
  properties: {
    answers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["column_id", "not_stated", "answer", "passage_ids"],
        properties: {
          column_id: { type: "string", enum: columnIds },
          not_stated: { type: "boolean", description: "true if this source does not address the question" },
          answer: { type: "string", description: "Short answer (under 40 words) drawn only from this source; times and quotes exactly as worded. Empty when not_stated." },
          passage_ids: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
});

// Words that describe the question rather than its subject; they would make
// keyword retrieval match almost any passage.
const QUESTION_NOISE = /\b(what|which|when|where|who|how|does|did|this|source|state[sd]?|give|gives|describe[sd]?|mention(?:ed|s)?|any|each|and|for|as|worded|exactly|quote|say|says|said|about|according|person|speaker)\b/gi;

function bestSentence(text, query) {
  const q = new Set(query.toLowerCase().match(/[a-z0-9]+/g) || []);
  let best = null;
  for (const s of sentences(text)) {
    const words = s.toLowerCase().match(/[a-z0-9]+/g) || [];
    const score = words.filter((w) => q.has(w)).length;
    if (!best || score > best.score) best = { s, score };
  }
  return best?.s ?? text;
}

export async function fillReviewRow({ caseRec, sources, source, passages, columns }) {
  const own = passages.filter((p) => p.sourceId === source.id);
  const status = aiStatus("tables");
  if (status.mode === "claude") {
    const ctx = selectContext(own, columns.map((c) => `${c.label} ${c.question}`).join(" "), 300);
    const allowed = new Set(ctx.map((p) => p.id));
    const list = columns.map((c) => `- column_id "${c.id}" (${c.label}): ${c.question}`).join("\n");
    const { data, model } = await callClaude({
      system: GUARDRAILS,
      record: renderRecord(caseRec, sources, ctx),
      task: `You are filling one row of a review table. The row is the source "${source.name}". Answer each column's question using ONLY this source:\n${list}\n\nReturn exactly one answer per column_id. Keep each answer short and specific, keep times, dates and quotations exactly as the source words them, and cite the passage IDs that state it. If the source does not address a question, set not_stated to true and leave the answer empty. Do not reconcile this source with any other account.`,
      schema: ROW_SCHEMA(columns.map((c) => c.id)),
      effort: "medium",
    });
    return {
      mode: "claude",
      model,
      cells: columns.map((col) => {
        const a = data.answers.find((x) => x.column_id === col.id);
        if (!a || a.not_stated || !a.answer.trim()) return { columnId: col.id, status: "not_stated", value: "", passageIds: [] };
        const ids = validIds(a.passage_ids, allowed);
        return { columnId: col.id, status: ids.length ? "filled" : "unsupported", value: a.answer.trim(), passageIds: ids };
      }),
    };
  }

  // Offline: the best-matching sentence from this source, quoted verbatim.
  // "time" columns collect the sentences that carry a time or date instead.
  return {
    mode: "offline",
    model: null,
    cells: columns.map((col) => {
      if (col.kind === "time") {
        const hits = [];
        for (const p of own) {
          for (const s of sentences(p.text)) {
            if ((s.match(TIME_RE) || s.match(DATE_RE)) && hits.length < 4) hits.push({ s, p: p.id });
          }
        }
        if (!hits.length) return { columnId: col.id, status: "not_stated", value: "", passageIds: [] };
        const tidy = (s) => s.split(/\s+/).filter((w) => !/[<>@]/.test(w)).join(" ");
        return { columnId: col.id, status: "filled", value: hits.map((h) => tidy(h.s)).join(" … "), passageIds: [...new Set(hits.map((h) => h.p))] };
      }
      const query = `${col.label} ${col.question}`.replace(QUESTION_NOISE, " ");
      const [hit] = search(own, query, 1);
      if (!hit || hit.score < 1) return { columnId: col.id, status: "not_stated", value: "", passageIds: [] };
      // Transcripts and depositions: a question and its answer are separate
      // passages, so return the pair rather than half of it.
      const i = own.indexOf(hit.passage);
      const isQ = (p) => /^Q[.:]/.test(p?.text ?? "");
      const isA = (p) => /^A[.:]/.test(p?.text ?? "");
      if (isQ(hit.passage) && isA(own[i + 1])) return { columnId: col.id, status: "filled", value: `${hit.passage.text} ${own[i + 1].text}`, passageIds: [hit.passage.id, own[i + 1].id] };
      if (isA(hit.passage) && isQ(own[i - 1])) return { columnId: col.id, status: "filled", value: `${own[i - 1].text} ${hit.passage.text}`, passageIds: [own[i - 1].id, hit.passage.id] };
      return { columnId: col.id, status: "filled", value: bestSentence(hit.passage.text, query), passageIds: [hit.passage.id] };
    }),
  };
}

// ---------------------------------------------------------------------------
// 5. Adversarial case review (structured challenge, never a verdict)

const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["category", "text", "passage_ids"],
        properties: {
          category: { type: "string", enum: ["alternative_explanation", "facts_that_do_not_fit", "untested_assumption", "missing_evidence", "next_question"] },
          text: { type: "string" },
          passage_ids: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

const OFFLINE_REVIEW = [
  ["alternative_explanation", "What innocent or alternative explanation fits the same source material? Write it down before testing the working theory."],
  ["facts_that_do_not_fit", "List every accepted assertion that the working theory does not explain. Check the Contradictions tab for open items."],
  ["untested_assumption", "Which identifications, times or sequences rest on a single source? Mark them in the Assertion ledger."],
  ["missing_evidence", "Compare the evidence manifest against what is normally expected for this case type (e.g. dispatch logs, CAD records, video retention requests, HR files)."],
  ["next_question", "What one interview or record request would most change the picture if it came back differently?"],
];

export async function adversarialReview({ caseRec, sources, passages, theory }) {
  const status = aiStatus("adversarial");
  if (status.mode === "claude") {
    const allowed = new Set(passages.map((p) => p.id));
    const { data, model } = await callClaude({
      system: GUARDRAILS,
      record: renderRecord(caseRec, sources, selectContext(passages, theory || caseRec.title)),
      task: `Challenge the case team's working theory, as a careful opposing reviewer would. Working theory: ${theory || "(not stated - infer the theory the record appears to be built around)"}\n\nList alternative explanations, facts that do not fit, untested assumptions, missing evidence, and next questions. Cite passages where relevant. Do not rate the strength of the case, do not assess guilt or liability, and do not recommend charges, pleas or settlement.`,
      schema: REVIEW_SCHEMA,
      effort: "high",
    });
    return { mode: "claude", model, items: data.items.map((i) => ({ ...i, passage_ids: validIds(i.passage_ids, allowed) })) };
  }
  return { mode: "offline", model: null, items: OFFLINE_REVIEW.map(([category, text]) => ({ category, text, passage_ids: [] })) };
}


// ---------------------------------------------------------------------------
// 6. Work product drafting (reuses the guardrails, record rendering and
// citation validation above). Drafts are written from REVIEWED material only;
// legal authority is never supplied from memory, only marked as needed.

const DRAFT_RULES = `Drafting rules (in addition to the non-negotiable rules):
- Write in a neutral, professional register suitable for a legal work product. Short sentences. One claim per sentence.
- Use the reviewed propositions supplied in <reviewed> as the factual basis. You may use other case passages only to give context, and must cite them.
- Every factual sentence carries the passage IDs that support it. Attribute contested facts to their source ("Witness Park states...").
- Never supply case law, statutes or legal tests. Where the document needs law, emit a placeholder sentence "AUTHORITY NEEDED: <what is needed>".
- Never state a conclusion on guilt, liability, credibility, charging, plea, settlement or disclosure. Where the document needs such a decision, emit a placeholder sentence "ATTORNEY TO COMPLETE: <decision needed>".
- Where sources conflict, present each account with its citation. Do not resolve the conflict.`;

// Who the document is for. Prosecutors have duties of candour and disclosure
// that private counsel do not; both stay within the record.
function sideNote(caseRec) {
  return caseRec.mode === "prosecution"
    ? "You are drafting for the prosecuting office (the People). A prosecutor's duty is to seek justice, not only to win: present contrary and potentially exculpatory material fairly and never leave it out, and refer to the accused as the defendant, not as guilty."
    : "You are drafting for the law firm representing its client in this matter. Advocate for the client within the record, but still present contrary material with its citations so the team sees the whole picture. Never invent or overstate facts.";
}

const DRAFT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["sections"],
  properties: {
    sections: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["heading", "paragraphs"],
        properties: {
          heading: { type: "string" },
          paragraphs: {
            type: "array",
            items: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["text", "kind", "passage_ids"],
                properties: {
                  text: { type: "string" },
                  kind: { type: "string", enum: ["fact", "inference", "framing", "authority_needed", "attorney_to_complete", "gap"] },
                  passage_ids: { type: "array", items: { type: "string" } },
                },
              },
            },
          },
        },
      },
    },
  },
};

const PLACEHOLDER_KIND = { authority_needed: "AUTHORITY NEEDED", attorney_to_complete: "ATTORNEY TO COMPLETE", gap: "GAP" };

function composeSentence(s, allowed) {
  const raw = String(s.text || "").trim().replace(/^\[|\]$/g, "").replace(/^(AUTHORITY NEEDED|ATTORNEY TO COMPLETE|GAP):\s*/i, "");
  if (!raw) return "";
  if (PLACEHOLDER_KIND[s.kind]) return `[${PLACEHOLDER_KIND[s.kind]}: ${raw.replace(/[[\]]/g, "")}]`;
  const ids = validIds(s.passage_ids, allowed);
  const text = /[.!?]["')]?$/.test(raw) ? raw : `${raw}.`;
  if (!ids.length) return s.kind === "framing" ? text : `${text} [GAP: no valid citation for this statement]`;
  return `${text} ${ids.map((id) => `[[${id}]]`).join(" ")}`;
}

export async function draftDocument({ caseRec, sources, passages, title, skeleton, reviewed, instructions = "", tone = "", format = "", length = "", jurisdiction = "", precedents = [] }) {
  const status = aiStatus("drafting");
  if (status.mode !== "claude") return { mode: "offline", model: null, sections: null };
  const query = `${title} ${instructions} ${reviewed.map((r) => r.text).join(" ")}`;
  const ctx = selectContext(passages, query);
  const allowed = new Set(passages.map((p) => p.id));
  const reviewedXml = reviewed.map((r) => `<item kind="${r.kind}" ids="${r.ids.join(" ")}">${r.text}</item>`).join("\n");
  const outline = skeleton.map((s) => `- ${s.heading}: ${s.guide}`).join("\n");
  const prec = precedents.length
    ? `\n\n<precedents>\n${precedents.map((p) => `<precedent name="${p.name}">\n${p.text.slice(0, 15000)}\n</precedent>`).join("\n")}\n</precedents>\nThe precedents are examples of this office's past work. Follow their structure, headings, register and phrasing conventions. Never copy facts, names, dates, amounts or citations from a precedent: every fact must come from this case's record.`
    : "";
  const style = [tone && `Tone: ${tone}.`, format && `Format: ${format}.`, length && `Length: ${length}.`, jurisdiction && `Jurisdiction: ${jurisdiction} (for conventions only; do not state its law).`].filter(Boolean).join(" ");
  const { data, model } = await callClaude({
    system: `${GUARDRAILS}\n\n${DRAFT_RULES}\n\n${sideNote(caseRec)}`,
    record: renderRecord(caseRec, sources, ctx),
    task: `Draft the document "${title}" for ${caseRec.title}.\n${style}\n\nSections, in this order:\n${outline}\n\n<reviewed>\n${reviewedXml}\n</reviewed>${prec}\n\n${instructions ? `Instructions from the case team (follow them unless they conflict with the rules):\n${instructions}\n\n` : ""}Return every section in the order given, as paragraphs of sentences.`,
    schema: DRAFT_SCHEMA,
    effort: "high",
  });
  const sections = skeleton.map((sk, i) => {
    const got = data.sections.find((s) => s.heading.trim().toLowerCase() === sk.heading.toLowerCase()) ?? data.sections[i];
    const body = (got?.paragraphs ?? []).map((para) => para.map((s) => composeSentence(s, allowed)).filter(Boolean).join(" ")).filter(Boolean).join("\n\n");
    return { heading: sk.heading, body };
  });
  return { mode: "claude", model, sections };
}

const REWRITE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["text", "notes"],
  properties: {
    text: { type: "string", description: "The rewritten text, keeping [[passage-id]] tokens and [PLACEHOLDER: ...] markers" },
    notes: { type: "string", description: "One or two sentences on what changed, for the reviewer" },
  },
};

// Rewrites a whole section, or only `selected` (a passage inside `body`).
// `history` holds earlier instructions when this is a follow-up request, and
// `current` the latest proposed text being refined.
export async function rewriteSection({ caseRec, sources, passages, heading, body, selected = null, instruction, history = [], current = null }) {
  const status = aiStatus("drafting");
  if (status.mode !== "claude") {
    throw Object.assign(new Error("Rewriting with AI needs Claude. Set ANTHROPIC_API_KEY and restart the server; you can still edit the section by hand."), { status: 400 });
  }
  const target = current ?? selected ?? body;
  const citedIds = new Set([...body.matchAll(/\[\[([A-Za-z0-9][A-Za-z0-9._-]*)\]\]/g)].map((m) => m[1]));
  const extra = search(passages, `${instruction} ${target.replace(/\[\[[^\]]+\]\]/g, "")}`, 40).map((h) => h.passage.id);
  const keep = new Set([...citedIds, ...extra]);
  const ctx = passages.filter((p) => keep.has(p.id));
  const scope = selected
    ? `Rewrite ONLY the passage inside <selected>. The rest of the section is context and must not appear in your answer.\n\n<section>\n${body}\n</section>\n\n<selected>\n${target}\n</selected>`
    : `<section>\n${target}\n</section>`;
  const earlier = history.length ? `\nEarlier requests on this text, already applied: ${history.map((h) => `"${h}"`).join("; ")}.` : "";
  const { data, model } = await callClaude({
    system: `${GUARDRAILS}\n\n${DRAFT_RULES}\n\n${sideNote(caseRec)}`,
    record: renderRecord(caseRec, sources, ctx),
    task: `Rewrite one section of a legal work product.\n\nSection heading: ${heading}\nInstruction from the case team: ${instruction}${earlier}\n\n${scope}\n\nRules for the rewrite:\n- Citations are tokens like [[SRC-1a2b3c4d.p004]]. Keep each one with the claim it supports. Do not invent tokens.\n- Keep every placeholder such as [AUTHORITY NEEDED: ...] or [ATTORNEY TO COMPLETE: ...] unless the instruction asks to reword it; never fill one in.\n- Do not add facts that are not in the text or in a cited passage. Do not add legal authority.\n- Change wording, tone, order, length or structure only as the instruction asks. Keep paragraphs separated by a blank line.`,
    schema: REWRITE_SCHEMA,
    effort: "medium",
  });
  return { mode: "claude", model, text: String(data.text ?? ""), notes: String(data.notes ?? "") };
}

// ---------------------------------------------------------------------------
// 7. Instruction refinement for "describe what you need" drafts.

const REFINE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["refined", "questions"],
  properties: {
    refined: { type: "string", description: "The instructions rewritten to be specific: document, audience, purpose, scope, facts to emphasise, length, tone" },
    questions: { type: "array", items: { type: "string" }, description: "Up to 4 short questions whose answers would most improve the draft" },
  },
};

const ASPECTS = [
  ["audience", /\b(court|judge|client|victim|defen[cs]e|opposing|supervisor|partner|jury|agency|insurer|counsel|team)\b/i, "Who will read it (court, client, opposing counsel, supervisor)?"],
  ["purpose", /\b(to |so that|in order|purpose|seek|ask|request|explain|persuade|inform|summari[sz]e|respond)\b/i, "What should the reader do or understand after reading it?"],
  ["scope", /\b(witness|incident|event|issue|element|claim|search|stop|identification|termination|damages|timeline|statement)\b/i, "Which events, witnesses or issues should it cover?"],
  ["length", /\b(page|pages|short|brief|concise|long|detailed|words|paragraph)\b/i, "How long should it be?"],
];

export async function refineInstructions({ caseRec, instructions, docType = "", tone = "", format = "" }) {
  const text = String(instructions ?? "").trim();
  const status = aiStatus("drafting");
  if (status.mode === "claude" && text) {
    const { data, model } = await callClaude({
      system: GUARDRAILS,
      record: `<case title="${caseRec.title}" type="${caseRec.mode}" jurisdiction="${caseRec.jurisdiction}" stage="${caseRec.status}" />`,
      task: `A member of the case team wants a draft. Document: ${docType || format || "unspecified"}. Tone: ${tone || "unspecified"}.\nTheir instructions:\n${text}\n\nRewrite the instructions so a drafter knows exactly what to produce: the document, audience, purpose, what to cover and emphasise, length and tone. Keep everything they said. Do not add facts about the case or legal conclusions. Then list up to 4 questions whose answers would most improve the draft.`,
      schema: REFINE_SCHEMA,
      effort: "low",
    });
    return { mode: "claude", model, refined: data.refined, questions: data.questions.slice(0, 4) };
  }
  // Offline: structure what was given and ask for what is missing.
  const missing = ASPECTS.filter(([, re]) => !re.test(text)).map(([, , q]) => q);
  const lines = [
    `Document: ${docType || format || "[what kind of document?]"}`,
    `Case: ${caseRec.title}${caseRec.jurisdiction ? ` (${caseRec.jurisdiction})` : ""}`,
    tone ? `Tone: ${tone}` : null,
    `What it should do: ${text || "[describe the purpose]"}`,
    "Use only reviewed facts from the case record, each cited. Mark where legal authority or an attorney decision is needed.",
  ].filter(Boolean);
  return { mode: "offline", model: null, refined: lines.join("\n"), questions: missing };
}

// ---------------------------------------------------------------------------
// 8. Incoming document review: check each claim in a document received from
// outside (a defense motion, an opposing brief, a demand letter) against the
// case record. Never a verdict on who is right: supported / contradicted /
// not in the record, with the passages, for a person to review.

export const CLAIM_STATUSES = ["supported", "partly_supported", "contradicted", "not_in_record", "not_checked"];

const INCOMING_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["claims"],
  properties: {
    claims: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "kind", "status", "passage_ids", "explanation"],
        properties: {
          text: { type: "string", description: "The claim, quoted or closely paraphrased from the document" },
          kind: { type: "string", enum: ["fact", "law", "argument"] },
          status: { type: "string", enum: CLAIM_STATUSES },
          passage_ids: { type: "array", items: { type: "string" } },
          explanation: { type: "string", description: "One neutral sentence: what the record says about this claim" },
        },
      },
    },
  },
};

const ARGUMENT_RE = /\b(should|must|therefore|thus|clearly|plainly|obviously|it follows|warrants?|requires? (?:that|suppression|dismissal)|the court (?:should|must)|respectfully)\b/i;
const tokens = (s) => new Set(tokenize(s));

function offlineClaimCheck(sentenceText, passages) {
  const hits = search(passages, sentenceText, 3);
  const sTok = tokens(sentenceText);
  const best = hits[0];
  const overlap = best ? [...sTok].filter((w) => tokens(best.passage.text).has(w)).length / Math.max(1, sTok.size) : 0;
  const times = [...sentenceText.matchAll(TIME_RE)].map((m) => timeToMinutes(m[1])).filter((x) => x != null);
  if (best && overlap >= 0.3 && times.length) {
    const pTimes = [...best.passage.text.matchAll(TIME_RE)].map((m) => timeToMinutes(m[1])).filter((x) => x != null);
    if (pTimes.length && times.every((t) => pTimes.every((p) => Math.abs(p - t) >= 3))) {
      return { status: "contradicted", passage_ids: [best.passage.id], explanation: "Possible conflict: the closest passage in the record gives a different time. Check it." };
    }
  }
  if (best && overlap >= 0.5) return { status: "supported", passage_ids: hits.filter((h) => h.score >= best.score * 0.6).slice(0, 2).map((h) => h.passage.id), explanation: "Keyword match: a passage in the record uses the same terms. Read it to confirm it says the same thing." };
  if (best && overlap >= 0.3) return { status: "partly_supported", passage_ids: [best.passage.id], explanation: "Partial keyword match only. The record may address this differently." };
  return { status: "not_in_record", passage_ids: [], explanation: "No passage in the record matches this statement's terms." };
}

export async function reviewIncoming({ caseRec, sources, passages, name, text, sentences: splitter, legalRe }) {
  const status = aiStatus("incoming");
  if (status.mode === "claude") {
    const ctx = selectContext(passages, text.slice(0, 20000));
    const allowed = new Set(ctx.map((p) => p.id));
    const { data, model } = await callClaude({
      system: GUARDRAILS,
      record: renderRecord(caseRec, sources, ctx),
      task: `A document from outside the case team, "${name}", is below. List its claims in order: every factual claim (kind "fact"), every statement of law or citation of authority (kind "law"), and the main arguments (kind "argument"). For each factual claim, check it against the case record: "supported" if a passage states it, "partly_supported" if a passage states part of it, "contradicted" if a passage states something inconsistent, "not_in_record" if nothing in the record addresses it. Cite the passages. For "law" and "argument" use status "not_checked". Do not judge who is right, and do not assess credibility.\n\n<document>\n${text.slice(0, 60000)}\n</document>`,
      schema: INCOMING_SCHEMA,
      effort: "high",
    });
    return {
      mode: "claude",
      model,
      claims: data.claims.map((c) => {
        const ids = validIds(c.passage_ids, allowed);
        const needsIds = ["supported", "partly_supported", "contradicted"].includes(c.status);
        return { text: c.text, kind: c.kind, status: needsIds && !ids.length ? "not_in_record" : c.status, passageIds: ids, explanation: c.explanation };
      }),
    };
  }
  const claims = [];
  for (const s of splitter(text)) {
    const words = s.text.split(/\s+/).filter((w) => /[a-z]/i.test(w)).length;
    if (words < 6) continue;
    if (legalRe.test(s.text)) { claims.push({ text: s.text, kind: "law", status: "not_checked", passageIds: [], explanation: "Legal authority. Nyaya cannot verify case law or statutes: check it in your research service." }); continue; }
    if (ARGUMENT_RE.test(s.text)) { claims.push({ text: s.text, kind: "argument", status: "not_checked", passageIds: [], explanation: "Argument rather than a factual claim." }); continue; }
    const r = offlineClaimCheck(s.text, passages);
    claims.push({ text: s.text, kind: "fact", status: r.status, passageIds: r.passage_ids, explanation: r.explanation });
  }
  return { mode: "offline", model: null, claims };
}

// ---------------------------------------------------------------------------
// Reading scanned PDFs and photos (OCR). Claude transcribes the text exactly
// as it appears; nothing is summarised or corrected. The original file stays
// the evidence; the text is marked as machine-read so people check it.

export const OCR_IMAGE_TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp" };

const OCR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["pages", "notes"],
  properties: {
    pages: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["page", "text", "illegible"],
        properties: {
          page: { type: "integer" },
          text: { type: "string" },
          illegible: { type: "integer", description: "How many places were marked [illegible]" },
        },
      },
    },
    notes: { type: "string", description: "Handwriting, stamps, redactions, poor scan quality or anything a reviewer should know. Empty if none." },
  },
};

const OCR_SYSTEM = `You transcribe scanned documents and photographs for a legal evidence record. The transcription is checked against the original by a person and cited in court work, so it must be exact.

Rules:
- Copy the text exactly as it appears: same words, spelling, numbers, punctuation and line order. Do not correct errors, summarise, translate or fill gaps.
- Where text cannot be read, write [illegible]. Where a word is uncertain, write your best reading followed by [?].
- Describe non-text marks in square brackets where they appear, briefly: [signature], [stamp: RECEIVED MAR 18 2026], [redacted], [handwritten: ...], [checkbox ticked].
- Keep paragraphs separated by a blank line. One entry per page, numbered from 1.
- A photograph of a scene with no text: describe nothing; return the page with text "[no text]".
- Never add commentary inside the text; put observations about quality or handwriting in notes.`;

export async function readScanned({ buffer, ext, name }) {
  if (!client) throw new Error("Reading scans needs Claude. Set ANTHROPIC_API_KEY, or attach a typed transcript instead.");
  const block = ext === ".pdf"
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: buffer.toString("base64") } }
    : { type: "image", source: { type: "base64", media_type: OCR_IMAGE_TYPES[ext], data: buffer.toString("base64") } };
  if (ext !== ".pdf" && !OCR_IMAGE_TYPES[ext]) throw new Error(`Claude cannot read ${ext} images. Convert the file to PDF, PNG or JPEG, or attach a typed transcript.`);
  if (buffer.length > 30 * 1024 * 1024) throw new Error("The file is larger than 30 MB. Split it, or attach a typed transcript.");
  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 32000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: OCR_SYSTEM,
      output_config: { effort: "low", format: { type: "json_schema", schema: OCR_SCHEMA } },
      messages: [{ role: "user", content: [block, { type: "text", text: `Transcribe "${name}" page by page.` }] }],
    }, { timeout: 15 * 60e3 }); // long documents: allow up to 15 minutes
  } catch (err) {
    if (err instanceof Anthropic.APIError) throw new Error(`Claude could not read the file (${err.status ?? "error"}): ${err.message}`);
    throw err;
  }
  if (response.stop_reason === "refusal") throw new Error("Claude declined to read this file.");
  if (response.stop_reason === "max_tokens") throw new Error("The document is too long to read in one go. Split it into smaller files.");
  const data = JSON.parse(response.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
  const pages = data.pages.sort((a, b) => a.page - b.page);
  return {
    pages: pages.map((p) => (p.text.trim() === "[no text]" ? "" : p.text)),
    illegible: pages.reduce((n, p) => n + p.illegible, 0),
    notes: data.notes,
    model: response.model,
  };
}
