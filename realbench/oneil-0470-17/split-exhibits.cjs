// Cut the O'Neil (DPA 0470-17) production into one PDF per exhibit.
// node split-exhibits.cjs <download dir> <out dir>   (needs pdf-lib: npm install pdf-lib in a scratch folder)
// Page ranges are 1-based and inclusive, from reading each part's headers.
// Held out on purpose: the DPA report and allegation forms (they are the
// answer key), training slide decks and course guides, training records.
const fs = require("fs");
const path = require("path");
const { PDFDocument } = require("pdf-lib");

const EXHIBITS = [
  ["A", 32, 46, "01 CAD event history, 211 carjacking call (Dec 1 2017).pdf"],
  ["A", 47, 49, "02 CAD unit history for 3C13C.pdf"],
  ["A", 50, 89, "03 SFPD incident report and officer statements.pdf"],
  ["A", 90, 120, "04 SFPD General Orders 1.03, 2.01, 5.05, 10.11.pdf"],
  ["A", 192, 297, "05 DPA interview of Officer Christopher Samayoa.pdf"],
  ["A", 298, 368, "06 DPA interview of Officer Edric Talusan.pdf"],
  ["A", 369, 401, "07 DPA interview of Sergeant Maris Goldsborough.pdf"],
  ["A", 402, 418, "08 DPA interview of Officer Natasha Valderrama.pdf"],
  ["A", 419, 424, "09 DPA interview of Sergeant Timothy O'Connor (FTO office).pdf"],
  ["B", 72, 218, "10 Internal Affairs interview of Officer Samayoa (Jan 17 2018).pdf"],
  ["B", 219, 411, "11 Internal Affairs interview of Officer Talusan (Jan 24 2018).pdf"],
  ["B", 412, 469, "12 Internal Affairs interview of Sergeant Goldsborough.pdf"],
  ["B", 470, 528, "13 Internal Affairs interview of Officer Valderrama.pdf"],
  ["B", 529, 565, "14 Internal Affairs interview of Sergeant Feliks Gasanyan.pdf"],
  ["B", 566, 618, "15 Internal Affairs interview of Sergeant Justin Bugarin.pdf"],
  ["B", 619, 642, "16 Internal Affairs interview of Sergeant Thomas Ly.pdf"],
  ["B", 643, 678, "17 Internal Affairs interview of James Petrie (pursuit policy).pdf"],
  ["B", 679, 699, "18 Internal Affairs interview of Ben Dorcy (BWC).pdf"],
  ["D", 1, 17, "19 Scene photographs.pdf"],
  ["D", 18, 35, "20 DPA fieldwork and canvass notes (Dec 6 2017).pdf"],
  ["D", 36, 39, "21 SFPD Homicide OIS scene forms.pdf"],
  ["D", 40, 43, "22 DPA memo and draft officer questions.pdf"],
  ["D", 44, 62, "23 Complaints from members of the public.pdf"],
  ["D", 63, 67, "24 DPA document requests and investigation log.pdf"],
];

(async () => {
  const [dl, out] = process.argv.slice(2);
  fs.mkdirSync(out, { recursive: true });
  const src = {};
  for (const part of ["A", "B", "D"]) src[part] = await PDFDocument.load(fs.readFileSync(path.join(dl, `oneil-dpa-part${part}.pdf`)), { ignoreEncryption: true });
  for (const [part, from, to, name] of EXHIBITS) {
    const doc = await PDFDocument.create();
    const pages = await doc.copyPages(src[part], Array.from({ length: to - from + 1 }, (_, i) => from - 1 + i));
    pages.forEach((p) => doc.addPage(p));
    const bytes = await doc.save();
    fs.writeFileSync(path.join(out, name), bytes);
    console.log(`${name}: part ${part} pages ${from}-${to}, ${(bytes.length / 1048576).toFixed(1)} MB`);
  }
})().catch((e) => { console.error(e); process.exit(1); });
