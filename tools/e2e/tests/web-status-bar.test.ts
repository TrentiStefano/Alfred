import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const INDEX_HTML_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../apps/client/web/index.html",
);
const INDEX_HTML = readFileSync(INDEX_HTML_PATH, "utf8");

describe("iPhone status-bar configuration in web/index.html", () => {
  it("uses black-translucent status-bar style, theme-color #f1f3f7, and viewport-fit=cover", () => {
    expect(INDEX_HTML).toMatch(/<meta\s+name="viewport"\s+content="[^"]*viewport-fit=cover[^"]*"/);
    expect(INDEX_HTML).toMatch(/<meta\s+name="theme-color"\s+content="#f1f3f7"/);
    expect(INDEX_HTML).toMatch(
      /<meta\s+name="apple-mobile-web-app-status-bar-style"\s+content="black-translucent"/,
    );
  });

  it("paints the launch placeholder header seamlessly with #f1f3f7 instead of a darker #e6e9f0 band", () => {
    expect(INDEX_HTML).not.toMatch(/#alfred-placeholder\s+\.bar\s*\{[^}]*#e6e9f0/);
    expect(INDEX_HTML).toMatch(
      /#alfred-placeholder\s+\.bar\s*\{[^}]*linear-gradient\([^)]*#f1f3f7/,
    );
  });

  it("declares Inter @font-face and disables iOS text-size-adjust for matching DOM text selection metrics", () => {
    expect(INDEX_HTML).toMatch(/font-family:\s*"Inter"/);
    expect(INDEX_HTML).toContain("assets/assets/fonts/inter/Inter-Regular.ttf");
    expect(INDEX_HTML).toContain("-webkit-text-size-adjust: 100%");
  });
});
