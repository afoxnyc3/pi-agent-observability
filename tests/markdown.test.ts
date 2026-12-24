/**
 * Steelman chat markdown renderer (B32). Output is inserted with v-html, so
 * nothing the agent writes may come out as live markup.
 */
import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { REPO } from "./helpers";

const { renderMarkdown } = await import(path.join(REPO, "apps/steelman/web/src/markdown.ts"));

describe("B32 agent markdown cannot inject markup", () => {
  test("raw HTML is shown as text", () => {
    for (const src of [
      'hi <img src=x onerror="alert(1)"> there',
      "<script>alert(1)</script>",
      '<div onclick="x()">block</div>',
      "<iframe src=https://evil.example></iframe>",
      "text <svg/onload=alert(1)> more",
    ]) {
      const html = renderMarkdown(src);
      expect(html).not.toMatch(/<(img|script|div|iframe|svg)\b/i);
      expect(html).toContain("&lt;");
    }
  });

  test("a link URL cannot break out of the href attribute", () => {
    for (const src of [
      '[x](https://example.com/"onmouseover="alert(1)"x=")',
      '[x](<https://e.com/" onmouseover="alert(1)>)',
      '[x](https://e.com/"onmouseover=alert(1)//)',
      "[x](https://e.com/'onmouseover='alert(1))",
      '<https://e.com/"onmouseover=alert(1)//>',
    ]) {
      const tags = renderMarkdown(src).match(/<a\b[^>]*>/g) ?? [];
      expect(tags.length).toBe(1);
      // Exactly the three attributes the renderer writes, and nothing else.
      expect(tags[0]).toMatch(/^<a href="[^"'<>]*" target="_blank" rel="noopener noreferrer">$/);
    }
  });

  test("ampersands in URLs are encoded once, however the link is written", () => {
    const want = 'href="https://e.com/?a=1&amp;b=2"';
    expect(renderMarkdown("[t](https://e.com/?a=1&b=2)")).toContain(want);
    expect(renderMarkdown("<https://e.com/?a=1&b=2>")).toContain(want);
    expect(renderMarkdown("see https://e.com/?a=1&b=2 now")).toContain(want);
  });

  test("non-http links are neutralised", () => {
    expect(renderMarkdown("[x](javascript:alert(1))")).toContain('href="#"');
    expect(renderMarkdown("[x](data:text/html,<script>1</script>)")).not.toContain("data:text/html");
  });

  test("ordinary markdown still renders", () => {
    const html = renderMarkdown("## Title\n\n**bold** and `code` and [site](https://example.com/a?b=1&c=2) and @chart-1\n\n| a | b |\n|---|---|\n| 1 | 2 |");
    expect(html).toContain("<h2>Title</h2>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">site</a>');
    expect(html).toContain('<button type="button" class="ref" data-ref="chart-1">@chart-1</button>');
    expect(html).toContain("<table>");
  });
});
