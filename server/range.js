// HTTP Range requests, so a video player can fetch the part being watched.

// Parses a single "bytes=a-b" range. Returns null for no/invalid range and
// "unsatisfiable" when it lies outside the file.
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start;
  let end;
  if (m[1] === "") { start = Math.max(0, size - Number(m[2])); end = size - 1; } else { start = Number(m[1]); end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (start >= size || end < start) return "unsatisfiable";
  return { start, end };
}
