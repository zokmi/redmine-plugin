import { wrapUntrusted, type JsonObject } from './formatting.js';

interface Heading {
  line: number;
  level: number;
  title: string;
  format: 'markdown' | 'textile';
}

const textileBlock = /^(h[1-6]|bc|pre|notextile|p|bq|table|fn\d+)(?:\([^)]*\)|\[[^\]]*\]|\{[^}]*\}|[<>=])*(\.{1,2})(?:[ \t]+(.*)|$)/s;

function opensComment(text: string): boolean {
  if (!text.includes('<!--')) return false;
  const tokens = [...text.matchAll(/\\.|`+|<!--|-->/g)];
  const lastTick = new Map<number, number>();
  for (const { 0: token, index } of tokens) if (token[0] === '`') lastTick.set(token.length, index);
  let ticks = 0, comment = false;
  for (const { 0: token, index } of tokens) {
    if (comment) {
      if (token === '-->') comment = false;
    } else if (ticks) {
      if (token[0] === '`' && token.length === ticks) ticks = 0;
    } else if (token === '<!--') {
      comment = true;
    } else if (token[0] === '`' && lastTick.get(token.length) !== index) {
      ticks = token.length;
    }
  }
  return comment;
}

// Recognize line-oriented headings in issue descriptions, without rendering external markup.
function* headings(lines: string[]): Generator<Heading> {
  let fenceEnd: RegExp | undefined;
  let htmlEnd = '';
  let textileCode = '';
  let paragraphStart: number | undefined;
  for (const [line, raw] of lines.entries()) {
    const text = raw.replace(/[\r\n]+$/, '');
    const previousParagraph: number | undefined = paragraphStart;
    paragraphStart = undefined;
    if (fenceEnd) {
      if (fenceEnd.test(text)) fenceEnd = undefined;
      continue;
    }
    if (htmlEnd) {
      const close = text.toLowerCase().indexOf(htmlEnd);
      if (close >= 0) htmlEnd = opensComment(text.slice(close + htmlEnd.length)) ? '-->' : '';
      continue;
    }
    const textile = textileBlock.exec(text);
    if (textileCode) {
      if (textileCode === '.') {
        if (!text.trim()) textileCode = '';
        continue;
      }
      // Extended Textile blocks end at the next explicit block after a blank line.
      if (lines[line - 1]?.trim() || !textile) continue;
      textileCode = '';
    }

    if (previousParagraph === undefined && /^(?: {4}| {0,3}\t)/.test(text)) continue;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/s.exec(text);
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      fenceEnd = new RegExp('^ {0,3}' + fence[1][0] + '{' + fence[1].length + ',}[ \\t]*$');
      continue;
    }
    const html = /^\s*<(pre|code|script|style|textarea)(?=[\s>]|$)/i.exec(text);
    if (html) {
      const end = '</' + html[1].toLowerCase() + '>';
      if (!text.toLowerCase().includes(end)) htmlEnd = end;
      continue;
    }
    if (textile && ['bc', 'pre', 'notextile'].includes(textile[1])) {
      textileCode = textile[2];
      continue;
    }
    if (opensComment(text)) htmlEnd = '-->';
    const markdown = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/s.exec(text);
    if (markdown) {
      const title = (markdown[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim();
      yield { line, level: markdown[1].length, title, format: 'markdown' };
      continue;
    }
    if (textile) {
      if (textile[1][0] === 'h') {
        yield { line, level: Number(textile[1][1]), title: (textile[3] ?? '').trim(), format: 'textile' };
      }
      continue;
    }
    const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(text);
    if (underline && previousParagraph !== undefined) {
      const title = lines.slice(previousParagraph, line).map(value => value.trim()).join(' ');
      yield { line: previousParagraph, level: underline[1][0] === '=' ? 1 : 2, title, format: 'markdown' };
      continue;
    }
    if (!text.trim() || htmlEnd || /^(?: {4}|\t| {0,3}(?:>|<|[-+*][ \t]|\d+[.)][ \t]|(?:[-*_][ \t]*){3,}$))/.test(text)) continue;
    paragraphStart = previousParagraph ?? line;
  }
}

export function formatIssueSection(issue: JsonObject, title: string): JsonObject {
  const identity = { id: issue.id ?? null, updated_on: issue.updated_on ?? null };
  const source = typeof issue.description === 'string' ? issue.description : '';
  // Markdown ATX, Setext underlines and Textile headings all start with one of these markers.
  if (!/^(?: {0,3}(?:#{1,6}(?=[ \t\r\n]|$)|(?:=+|-+)[ \t]*$)|h[1-6])/m.test(source)) return { ...identity, section_status: 'not_found' };
  // Keep the exact line endings, including an unterminated final line.
  const lines = source.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  let format: Heading['format'] | undefined;
  let start: Heading | undefined;
  let end = lines.length;
  let matchingLines: number[] | undefined;
  for (const heading of headings(lines)) {
    if (format && format !== heading.format) return { ...identity, section_status: 'mixed_format' };
    format = heading.format;
    if (start && end === lines.length && heading.level <= start.level) end = heading.line;
    if (heading.title !== title) continue;
    if (start) {
      matchingLines ??= [start.line + 1];
      matchingLines.push(heading.line + 1);
    } else {
      start = heading;
    }
  }
  if (!start) return { ...identity, section_status: 'not_found' };
  if (matchingLines) return { ...identity, section_status: 'ambiguous', matching_lines: matchingLines };
  return { ...identity, section_status: 'found', start_line: start.line + 1, end_line: end,
    content: wrapUntrusted(lines.slice(start.line, end).join('')) };
}
