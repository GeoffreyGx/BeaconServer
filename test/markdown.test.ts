import { describe, expect, test } from 'bun:test';
import { renderMarkdown, renderText } from '../src/lib/markdown';

describe('markdown', () => {
  test('renders the common blocks', () => {
    const html = renderMarkdown(
      '# Title\n\nSome **bold** and *it*.\n\n- a\n  - nested\n- b\n\n1. one\n2. two\n\n| A | B |\n|---|--:|\n| 1 | 2 |\n\n> quote\n\n---',
    );
    expect(html).toContain('<h1>Title</h1>');
    expect(html).toContain('<p>Some <strong>bold</strong> and <em>it</em>.</p>');
    expect(html).toContain('<ul><li>a\n<ul><li>nested</li></ul></li><li>b</li></ul>');
    expect(html).toContain('<ol><li>one</li><li>two</li></ol>');
    expect(html).toContain('<th style="text-align:right">B</th>');
    expect(html).toContain('<blockquote><p>quote</p></blockquote>');
    expect(html).toContain('<hr>');
  });

  test('links: safe schemes only, autolinks', () => {
    expect(renderMarkdown('[site](https://ex.org/a_b)')).toBe('<p><a href="https://ex.org/a_b">site</a></p>');
    expect(renderMarkdown('[x](javascript:alert(1))')).not.toContain('<a');
    expect(renderMarkdown('mail me@ex.org or https://ex.org/x_y.')).toBe(
      '<p>mail <a href="mailto:me@ex.org">me@ex.org</a> or <a href="https://ex.org/x_y">https://ex.org/x_y</a>.</p>',
    );
  });

  test('escapes raw HTML', () => {
    expect(renderMarkdown('<script>alert(1)</script> <img src=x onerror=y>')).toBe(
      '<p>&lt;script&gt;alert(1)&lt;/script&gt; &lt;img src=x onerror=y&gt;</p>',
    );
    expect(renderMarkdown('```\n<b>\n```')).toBe('<pre><code>&lt;b&gt;</code></pre>');
  });

  test('plain text keeps paragraphs and line breaks', () => {
    expect(renderText('a *b* <i>\nc\n\nd')).toBe('<p>a *b* &lt;i&gt;<br>\nc</p>\n<p>d</p>');
  });
});
