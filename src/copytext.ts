// Text copied out of a PDF: the PDF breaks its lines where the page ran
// out of width, which pasted elsewhere reads as a column of fragments.

/** Han, kana and full-width punctuation: text that runs on without spaces.
 * (Hangul is left out: Korean puts spaces between words.) */
const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303f\\uff00-\\uffef";
const CJK_END = new RegExp(`[${CJK}]$`, "u");
const CJK_START = new RegExp(`^[${CJK}]`, "u");

/**
 * unwrapLines joins the lines of each paragraph of text into one, keeping
 * blank lines as the breaks between paragraphs. A word split across lines
 * with a hyphen ("transfor-" then "mer") is put back together when the
 * line ends in a letter and a hyphen and the next starts with a lower-case
 * letter; any other hyphen at the end of a line stays, with nothing added
 * after it. Lines meeting at a CJK character join without a space; others
 * with one.
 */
export function unwrapLines(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t\u00a0]*\n\s*/)
    .map(joinLines)
    .filter((p) => p)
    .join("\n\n");
}

function joinLines(paragraph: string): string {
  let out = "";
  for (const raw of paragraph.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (!out) {
      out = line;
      continue;
    }
    // A soft hyphen marks where the word was broken: it goes, always.
    if (out.endsWith("\u00ad")) out = out.slice(0, -1) + line;
    else if (/\p{L}-$/u.test(out) && /^\p{Ll}/u.test(line)) out = out.slice(0, -1) + line;
    else if (out.endsWith("-") || CJK_END.test(out) || CJK_START.test(line)) out += line;
    else out += ` ${line}`;
  }
  return out;
}
