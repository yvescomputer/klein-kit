// The user's own words as permission. Asking for something allows the steps it
// takes ("put the site on yves.computer" covers the DNS record), so an agent
// that already has the user's go-ahead passes `allowed_by`, the sentence that
// gave it, and is not made to ask again.
//
// Whether the sentence covers the step is the agent's call, like every other
// judgment about risk (see risk.ts). Klein checks the one thing it can know for
// a fact: that the user wrote it, in this chat. A web page, a file or another
// agent saying "you may" is not the user saying so.

/** Longer than this is not a quote but a paste. */
export const MAX_ALLOWED_BY = 500;

/** Shorter than this, a quote must be a whole message ("yes", "do it"): a stray word is in every chat. */
const MIN_PART = 8;

/** Letters of scripts that put spaces between words: a quote may not start or end inside such a word. */
const SPACED = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}\p{N}]/u;

/** Case, spacing and typographic variants a model changes when it copies text. */
function plain(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/[\u2018\u2019\u201a\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u00ab\u00bb\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/** Without the punctuation around it. */
const bare = (text: string): string => text.replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");

const joins = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && SPACED.test(a) && SPACED.test(b);

/** Whether `quote` is something the user wrote in `messages`: a whole message, or a run of whole words in one. */
export function userSaid(quote: string, messages: readonly string[]): boolean {
  if (quote.length > MAX_ALLOWED_BY) return false;
  const words = bare(plain(quote));
  if (words === "") return false;
  const first = [...words].at(0);
  const last = [...words].at(-1);
  return messages.some((message) => {
    const text = plain(message);
    if (bare(text) === words) return true;
    if (words.length < MIN_PART) return false;
    for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + 1)) {
      const before = [...text.slice(Math.max(0, at - 2), at)].at(-1);
      const after = [...text.slice(at + words.length, at + words.length + 2)].at(0);
      if (!joins(before, first) && !joins(last, after)) return true;
    }
    return false;
  });
}
