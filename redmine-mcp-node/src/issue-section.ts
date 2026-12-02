import { wrapUntrusted, type JsonObject } from './formatting.js';

interface Position { line: number; offset: number }
interface Heading extends Position {
  level: number;
  matches: boolean;
  format: 'markdown' | 'textile';
}
interface Paragraph extends Position { matched: number }

// Setext titles join the trimmed paragraph lines with single spaces. Retain the
// position and how much of the requested title matched, not the paragraph text.
function paragraphLine(previous: Paragraph | undefined, line: number, offset: number, text: string, title: string): Paragraph {
  const paragraph = previous ?? { line, offset, matched: 0 };
  if (paragraph.matched < 0) return paragraph;
  if (previous && title[paragraph.matched++] !== ' ') paragraph.matched = -1;
  else {
    const part = text.trim();
    paragraph.matched = title.startsWith(part, paragraph.matched) ? paragraph.matched + part.length : -1;
  }
  return paragraph;
}

const textileBlock = /^(h[1-6]|bc|pre|notextile|p|bq|table|fn\d+)(?:\([^)]*\)|\[[^\]]*\]|\{[^}]*\}|[<>=])*(\.{1,2})(?:[ \t]+(.*)|$)/s;

function opensComment(text: string): boolean {
  if (!text.includes('<!--')) return false;
  if (!text.includes('`') && !text.includes('\\')) {
    let open = text.indexOf('<!--');
    while (open >= 0) {
      const close = text.indexOf('-->', open + 4);
      if (close < 0) return true;
      open = text.indexOf('<!--', close + 3);
    }
    return false;
  }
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
function* headings(source: string, title: string): Generator<Heading, number> {
  let fenceEnd: RegExp | undefined;
  let htmlEnd = '';
  let textileCode = '';
  let paragraph: Paragraph | undefined;
  let previousText = '', count = 0;
  const lines = /([^\r\n]*)(?:\r\n|\r|\n|$)/gy;
  while (lines.lastIndex < source.length) {
    const { 1: text, index: offset } = lines.exec(source)!;
    const line = count++;
    const previousLine = previousText;
    previousText = text;
    const previous: Paragraph | undefined = paragraph;
    paragraph = undefined;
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
      if (previousLine.trim() || !textile) continue;
      textileCode = '';
    }

    // Ordinary Latin and CJK prose cannot start a block marker. A comment can
    // still begin inside that prose and hide headings on subsequent lines.
    if (!textile && /^[A-Za-z\u3400-\u9fff]/.test(text) && !text.includes('<!--')) {
      paragraph = paragraphLine(previous, line, offset, text, title);
      continue;
    }
    if (previous === undefined && /^(?: {4}| {0,3}\t)/.test(text)) continue;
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
      const label = (markdown[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim();
      yield { line, offset, level: markdown[1].length, matches: label === title, format: 'markdown' };
      continue;
    }
    if (textile) {
      if (textile[1][0] === 'h') {
        yield { line, offset, level: Number(textile[1][1]), matches: (textile[3] ?? '').trim() === title, format: 'textile' };
      }
      continue;
    }
    const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(text);
    if (underline && previous) {
      yield { line: previous.line, offset: previous.offset, level: underline[1][0] === '=' ? 1 : 2,
        matches: previous.matched === title.length, format: 'markdown' };
      continue;
    }
    if (!text.trim() || htmlEnd || /^(?: {4}|\t| {0,3}(?:>|<|[-+*][ \t]|\d+[.)][ \t]|(?:[-*_][ \t]*){3,}$))/.test(text)) continue;
    paragraph = paragraphLine(previous, line, offset, text, title);
  }
  return count;
}

export function formatIssueSection(issue: JsonObject, title: string): JsonObject {
  const identity = { id: issue.id ?? null, updated_on: issue.updated_on ?? null };
  const source = typeof issue.description === 'string' ? issue.description : '';
  // Markdown ATX, Setext underlines and Textile headings all start with one of these markers.
  if (!/^(?: {0,3}(?:#{1,6}(?=[ \t\r\n]|$)|(?:=+|-+)[ \t]*$)|h[1-6])/m.test(source)) return { ...identity, section_status: 'not_found' };
  const scanner = headings(source, title);
  let format: Heading['format'] | undefined;
  let start: Heading | undefined;
  let end: Position | undefined;
  let matchingLines: number[] | undefined;
  for (;;) {
    const next = scanner.next();
    if (next.done) {
      end ??= { offset: source.length, line: next.value };
      break;
    }
    const heading = next.value;
    if (format && format !== heading.format) return { ...identity, section_status: 'mixed_format' };
    format = heading.format;
    if (start && !end && heading.level <= start.level) end = heading;
    if (!heading.matches) continue;
    if (start) {
      matchingLines ??= [start.line + 1];
      matchingLines.push(heading.line + 1);
    } else {
      start = heading;
    }
  }
  if (!start) return { ...identity, section_status: 'not_found' };
  if (matchingLines) return { ...identity, section_status: 'ambiguous', matching_lines: matchingLines };
  return { ...identity, section_status: 'found', start_line: start.line + 1, end_line: end.line,
    content: wrapUntrusted(source.slice(start.offset, end.offset)) };
}
