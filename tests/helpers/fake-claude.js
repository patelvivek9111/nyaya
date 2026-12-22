// A stand-in for the Claude Messages API, for tests that need Nyaya's Claude
// mode without calling Anthropic or spending anything. Point the server at it
// with ANTHROPIC_BASE_URL. It answers every streamed request with a minimal
// valid answer for the schema it was asked for, and counts calls by kind so a
// test can prove what was (and was not) sent.
//
//   const fake = await startFakeClaude();
//   startServer({ offline: false, env: fake.env });
//   fake.calls.extraction  // how many extraction calls arrived
//   fake.failNext("extraction")  // the next extraction call gets a billing error
//   fake.failAfter("extraction", 2)  // two succeed, then one fails
import http from "node:http";

const KIND = (schema) => {
  const req = schema?.required ?? [];
  if (req.includes("assertions") && req.includes("events")) return "extraction";
  if (req.includes("sentences") && req.includes("abstained")) return "questions";
  if (req.includes("contradictions")) return "contradictions";
  if (req.includes("searches")) return "plan";
  if (req.includes("notes")) return "notes";
  if (req.includes("pairs")) return "match";
  if (req.includes("findings")) return "sort";
  return "other";
};

function answerFor(kind, ids, plan) {
  if (kind === "extraction") return { assertions: ids.map((id) => ({ text: `Claim read from ${id}.`, attributed_to: "Witness", kind: "fact", passage_ids: [id], confidence: 0.9 })), events: [] };
  if (kind === "questions") return { abstained: false, sentences: [{ heading: "", layout: "paragraph", text: "The record says so.", kind: "fact", passage_ids: ids.slice(0, 1) }], gaps: [] };
  if (kind === "contradictions") return { contradictions: [] };
  if (kind === "plan") return plan;
  if (kind === "notes") return { notes: [] };
  if (kind === "match") return { pairs: [] };
  if (kind === "sort") return { findings: [] };
  return {};
}

export async function startFakeClaude() {
  const calls = { extraction: 0, questions: 0, contradictions: 0, plan: 0, notes: 0, match: 0, sort: 0, other: 0 };
  const usage = {}; // kind -> (request text) => { input, output } tokens to report
  const answers = {}; // kind -> (request text, passage ids) => answer, to override the default
  const plan = { searches: [], documents: [] }; // the search plan it answers with
  const last = {}; // kind -> the last request's text
  const failing = new Map(); // kind -> calls to let through before failing once
  const cutting = new Set(); // kinds whose next answer is cut off (paid for, unusable)
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "POST" && req.url.startsWith("/cut/")) { cutting.add(req.url.slice(5)); res.writeHead(204).end(); return; }
      if (req.method === "GET" && req.url === "/calls") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(calls)); return; }
      if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) { res.writeHead(404).end(); return; }
      const msg = JSON.parse(body || "{}");
      const kind = KIND(msg.output_config?.format?.schema);
      if (failing.has(kind) && failing.get(kind) > 0) failing.set(kind, failing.get(kind) - 1);
      else if (failing.has(kind)) {
        failing.delete(kind);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }));
        return;
      }
      calls[kind]++;
      const text = (msg.messages ?? []).flatMap((m) => m.content ?? []).map((c) => c.text ?? "").join("\n");
      last[kind] = text;
      const ids = [...new Set([...text.matchAll(/<passage id="([^"]+)"/g)].map((m) => m[1]))];
      const out = JSON.stringify(answers[kind]?.(text, ids) ?? answerFor(kind, ids, plan));
      const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      ev("message_start", { message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model: msg.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage[kind]?.(text).input ?? 1000, output_tokens: 1 } } });
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: out } });
      ev("content_block_stop", { index: 0 });
      const cut = cutting.delete(kind);
      ev("message_delta", { delta: { stop_reason: cut ? "max_tokens" : "end_turn", stop_sequence: null }, usage: { output_tokens: usage[kind]?.(text).output ?? 100 } });
      ev("message_stop", {});
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    calls,
    answers,
    usage,
    plan,
    last,
    // A test key for the fake only; the base URL keeps every request local.
    env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "test-fake-claude-key" },
    failNext: (kind) => failing.set(kind, 0),
    failAfter: (kind, n) => failing.set(kind, n),
    cutNext: (kind) => cutting.add(kind), // also POST /cut/<kind>
    stop: () => new Promise((r) => server.close(r)),
  };
}
