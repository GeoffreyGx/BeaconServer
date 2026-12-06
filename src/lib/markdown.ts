// Small Markdown → HTML renderer for documents written by the maintainer (legal texts).
// Supports headings, paragraphs, line breaks, bold / italic / code, links and autolinks,
// lists (nested by indentation), quotes, horizontal rules, fenced code and GFM tables.
// Everything is HTML-escaped first: raw HTML in the source is shown as text, never run,
// and links only accept http(s), mailto, tel, anchors and relative URLs.

/* eslint no-control-regex: "off" -- \u0000 marks placeholders for already-rendered HTML. */

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

const SAFE_URL = /^(https?:\/\/|mailto:|tel:|#|\/(?!\/)|\.{0,2}\/|[^:/?#]+(?:[/?#]|$))/i;

/** Inline formatting of one block of text (already split from the block structure). */
export function inline(src: string): string {
  const slots: string[] = [];
  const hold = (html: string) => `\u0000${slots.push(html) - 1}\u0000`;

  let s = src.replace(/\u0000/g, '');
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, _t, code: string) =>
    hold(`<code>${escapeHtml(code.trim())}</code>`),
  );
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, (_, ch: string) => hold(escapeHtml(ch)));
  s = s.replace(/\[([^\]]+)\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/g, (whole, text: string, url: string) =>
    SAFE_URL.test(url) ? hold(`<a href="${escapeHtml(url)}">${emphasis(escapeHtml(text))}</a>`) : whole,
  );
  s = s.replace(/<((?:https?:\/\/|mailto:)[^\s>]+)>/gi, (_, url: string) =>
    hold(`<a href="${escapeHtml(url)}">${escapeHtml(url.replace(/^mailto:/i, ''))}</a>`),
  );
  s = autolink(s, hold);

  s = emphasis(escapeHtml(s));
  s = s.replace(/(?: {2,}|\\)\n/g, '<br>\n');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => slots[Number(i)]!);
}

/** Bare URLs and email addresses → links (replaced by placeholders from `hold`). */
function autolink(s: string, hold: (html: string) => string) {
  return s
    .replace(/\bhttps?:\/\/[^\s<>"\u0000]*[^\s<>".,;:!?)'\]\u0000]/gi, (url) =>
      hold(`<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`),
    )
    .replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, (mail) =>
      hold(`<a href="mailto:${escapeHtml(mail)}">${escapeHtml(mail)}</a>`),
    );
}

function emphasis(s: string) {
  return s
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, '$1<strong>$2</strong>')
    .replace(/\*(?=\S)([\s\S]*?\S)\*/g, '<em>$1</em>')
    .replace(/(^|[^\w])_(?=\S)([\s\S]*?\S)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
}

const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const FENCE = /^ {0,3}(```+|~~~+)/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());

export function renderMarkdown(src: string): string {
  return blocks(src.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'));
}

function blocks(lines: string[]): string {
  const out: string[] = [];
  let i = 0;
  const isBlank = (l: string | undefined) => l === undefined || l.trim() === '';
  const startsBlock = (l: string, next?: string) =>
    HEADING.test(l) ||
    RULE.test(l) ||
    FENCE.test(l) ||
    QUOTE.test(l) ||
    ITEM.test(l) ||
    (l.includes('|') && next !== undefined && TABLE_SEP.test(next));

  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) {
      i++;
      continue;
    }

    let m;
    if ((m = FENCE.exec(line))) {
      const fence = m[1]!;
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trimStart().startsWith(fence)) code.push(lines[i++]!);
      i++;
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
    } else if ((m = HEADING.exec(line))) {
      const n = m[1]!.length;
      out.push(`<h${n}>${inline(m[2]!)}</h${n}>`);
      i++;
    } else if (RULE.test(line)) {
      out.push('<hr>');
      i++;
    } else if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && !isBlank(lines[i]) && (QUOTE.test(lines[i]!) || !startsBlock(lines[i]!)))
        inner.push(lines[i++]!.replace(QUOTE, ''));
      out.push(`<blockquote>${blocks(inner)}</blockquote>`);
    } else if (line.includes('|') && TABLE_SEP.test(lines[i + 1] ?? '')) {
      const head = cells(line);
      const align = cells(lines[i + 1]!).map((c) =>
        c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : '',
      );
      const td = (tag: string, c: string, j: number) =>
        `<${tag}${align[j] ? ` style="text-align:${align[j]}"` : ''}>${inline(c)}</${tag}>`;
      i += 2;
      const rows: string[] = [];
      while (i < lines.length && !isBlank(lines[i]) && lines[i]!.includes('|')) {
        rows.push(
          `<tr>${cells(lines[i++]!)
            .slice(0, head.length)
            .map((c, j) => td('td', c, j))
            .join('')}</tr>`,
        );
      }
      out.push(
        `<div class="table"><table><thead><tr>${head.map((c, j) => td('th', c, j)).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`,
      );
    } else if ((m = ITEM.exec(line))) {
      const indent = m[1]!.length;
      const ordered = /\d/.test(m[2]!);
      const start = ordered ? parseInt(m[2]!, 10) : 1;
      const items: string[][] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        const im = ITEM.exec(l);
        if (im && im[1]!.length <= indent + 1 && /\d/.test(im[2]!) === ordered) {
          items.push([im[3]!]);
          i++;
        } else if (!isBlank(l) && (l.search(/\S/) > indent || (!im && !startsBlock(l)))) {
          // Continuation or nested content: keep it, minus the item's indentation.
          items.at(-1)!.push(l.slice(Math.min(l.search(/\S/), indent + 2)));
          i++;
        } else if (isBlank(l) && i + 1 < lines.length && lines[i + 1]!.search(/\S/) > indent) {
          items.at(-1)!.push('');
          i++;
        } else break;
      }
      const lis = items.map((it) => {
        const loose = it.includes('');
        const body = blocks(it);
        // A tight item's single paragraph is shown without <p> margins.
        return `<li>${loose ? body : body.replace(/^<p>([\s\S]*?)<\/p>/, '$1')}</li>`;
      });
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ''}>${lis.join('')}</${tag}>`);
    } else {
      const para: string[] = [];
      while (i < lines.length && !isBlank(lines[i]) && (para.length === 0 || !startsBlock(lines[i]!, lines[i + 1]))) {
        // Setext heading: a paragraph line underlined with === or ---.
        if (para.length && /^ {0,3}(=+|-+)\s*$/.test(lines[i]!)) break;
        para.push(lines[i++]!);
      }
      const under = lines[i];
      if (under !== undefined && para.length && /^ {0,3}(=+|-+)\s*$/.test(under)) {
        const n = under.trim()[0] === '=' ? 1 : 2;
        out.push(`<h${n}>${inline(para.join('\n').trim())}</h${n}>`);
        i++;
      } else {
        out.push(`<p>${inline(para.map((l) => l.replace(/^\s+/, '')).join('\n'))}</p>`);
      }
    }
  }
  return out.join('\n');
}

/** Plain text: paragraphs on blank lines, line breaks kept, URLs and emails made clickable. */
export function renderText(src: string): string {
  return src
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .filter((p) => p.trim())
    .map((p) => {
      const slots: string[] = [];
      const hold = (html: string) => `\u0000${slots.push(html) - 1}\u0000`;
      const linked = autolink(p, hold);
      return `<p>${escapeHtml(linked)
        .replace(/\n/g, '<br>\n')
        .replace(/\u0000(\d+)\u0000/g, (_, i: string) => slots[Number(i)]!)}</p>`;
    })
    .join('\n');
}
