/**
 * The stripper's own tests.
 *
 * These matter more than they look. Every boundary test that uses
 * `stripComments` becomes silently vacuous if it strips too much — a forbidden
 * construct removed along with a comment is a construct no assertion can see.
 * So "does not eat code" is the load-bearing case here, not an edge case.
 */

import { describe, expect, it } from "vitest";

import { stripComments } from "../strip-comments";

describe("stripComments", () => {
  it("removes line and block comments", () => {
    expect(stripComments("a // setInterval\nb")).toBe("a \nb");
    expect(stripComments("a /* setInterval */ b")).toBe("a  b");
    expect(stripComments("/** doc\n * setInterval\n */\ncode")).toBe("\n\n\ncode");
  });

  it("leaves strings alone, including ones that look like comments", () => {
    // The reason this is a character walk and not a regular expression.
    expect(stripComments('const u = "http://x";')).toBe('const u = "http://x";');
    expect(stripComments("const u = 'a /* b */ c';")).toBe("const u = 'a /* b */ c';");
    expect(stripComments("const u = `http://${ip}:9123`;")).toBe(
      "const u = `http://${ip}:9123`;",
    );
  });

  it("respects escapes inside strings", () => {
    expect(stripComments('const u = "a\\"// b";')).toBe('const u = "a\\"// b";');
  });

  it("does not eat code", () => {
    // The failure that matters: stripping too much hides a real call and makes
    // every assertion in every boundary test silently vacuous.
    const source = 'const a = 1; // note\nglobalThis.fetch("x");';
    expect(stripComments(source)).toContain('globalThis.fetch("x")');
  });

  it("keeps line numbers stable across a block comment", () => {
    // So a future message that reports a line number is not lying.
    const source = "one\n/* two\nthree\n*/\nfour";
    expect(stripComments(source).split("\n")).toHaveLength(5);
  });

  it("handles an unterminated comment without looping forever", () => {
    expect(stripComments("code /* never closed")).toBe("code ");
    expect(stripComments("code // never closed")).toBe("code ");
  });

  it("leaves source with no comments untouched", () => {
    const source = "export const a = 1;\nexport const b = `${a}`;\n";
    expect(stripComments(source)).toBe(source);
  });
});
