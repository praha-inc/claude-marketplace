/**
 * How text that Claude wrote is shown. A summary or a history is written by a session that
 * read release notes and logs, which people outside the repository wrote. Nothing acts on
 * such text. It is kept on one line, cut to a length, and written so that it stays text
 * where it is shown: in Markdown it links nothing and mentions nobody, and in HTML it is
 * escaped. The one thing it may mark is code, between backticks.
 */
import { escapeHtml } from './shared.ts';

/**
 * Text on one line: every run of whitespace, and every character that is not shown, becomes
 * one space. The start of an HTML comment is taken apart as well: the markers of this plugin
 * are comments in a description, and such text must not be able to write one.
 */
export const oneLine = (text: string): string => {
  // Control characters, and the marks that hide text or change its direction. The two
  // that join letters stay: words of some scripts are written with them.
  return text
    .replaceAll(/(?:[\p{Cc}\p{Zl}\p{Zp}]|(?![‌‍])\p{Cf})+/gu, ' ')
    .replaceAll('<!--', '<! --')
    .replaceAll(/\s+/g, ' ')
    .trim();
};

/** How many characters a text on one line has. By characters, so that one that takes two units counts once. */
export const lengthOf = (text: string): number => [...oneLine(text)].length;

/** Text on one line, cut to a length. */
export const cut = (text: string, limit: number): string => {
  const characters = [...oneLine(text)];
  return characters.length <= limit ? characters.join('') : `${characters.slice(0, limit - 1).join('').trimEnd()}…`;
};

/** Text with the code in it told apart: what stands between two backticks is code. */
export const segments = (text: string): { code: boolean; text: string }[] => {
  const parts = text.split('`');
  // An odd backtick opens nothing: the last part is then text, with the backtick left out.
  const closed = parts.length % 2 === 1;
  return parts
    .map((part, index) => ({ code: index % 2 === 1 && (closed || index < parts.length - 1), text: part }))
    .filter((part) => part.text !== '');
};

/** Text as HTML: escaped, with its code in `<code>`. */
export const toHtml = (text: string): string => {
  return segments(text).map((part) => (part.code ? `<code>${escapeHtml(part.text)}</code>` : escapeHtml(part.text))).join('');
};

/**
 * Text that GitHub shows as it is written. Its Markdown is escaped, and a character that
 * is not shown is put where GitHub would otherwise make a link of it: after the `@` of a
 * mention, after the `#` or the `GH-` of a reference to an issue, inside the `://` of an
 * address and after a `www`. A backtick is escaped as well: code is told apart before this,
 * and a name has none.
 */
export const plainMarkdown = (text: string): string => {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll(/[\\*_[\]()|~!`]/g, String.raw`\$&`)
    // In one pass: what is put in holds a `#` itself.
    .replaceAll(/[@#]|:(?=\/\/)|\bwww\.|\bGH-(?=\d)/gi, '$&&#8203;');
};

/** Text as Markdown, with its code in a code span. */
export const toMarkdown = (text: string): string => {
  return segments(text).map((part) => (part.code ? `\`${part.text}\`` : plainMarkdown(part.text))).join('');
};
