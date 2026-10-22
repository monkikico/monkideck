/**
 * Remove comments from TypeScript source, leaving strings alone.
 *
 * # Why this exists, and why it is shared
 *
 * Several boundary tests in this repo work by **reading the sources** and
 * asserting a forbidden construct does not appear — `packages/plugins` must not
 * touch `globalThis.fetch`, `packages/ui` must not use
 * `dangerouslySetInnerHTML` or know a `pluginId`. ESLint cannot express those:
 * `no-restricted-globals` matches bare identifiers only, so `globalThis.fetch`
 * sails past it.
 *
 * A raw text scan gets those right and immediately gets something else wrong: it
 * fires on the *doc comments* that explain the very rule being enforced. A
 * boundary test that punishes documentation gets the documentation deleted, so
 * the scan has to run over code only.
 *
 * It lives in its own package because the alternative is a copy per boundary
 * test, and a security-relevant helper that exists twice will eventually differ
 * in one place. Its own tests live beside it.
 *
 * # A character walk, not a regular expression
 *
 * The cases that matter are exactly the ones a regex gets wrong: `"http://x"` is
 * not a comment, and neither is `` `${a}//${b}` ``. Newlines inside block
 * comments are preserved so line numbers still line up.
 *
 * It is not a parser. A regex literal containing a quote — `/["']/` — would
 * confuse it, and a division that looks like the start of a regex would too.
 * Neither appears in the sources it is pointed at, and if one ever does the
 * symptom is a *false positive* in a boundary test, which is the safe direction
 * to fail.
 */

export function stripComments(source: string): string {
  type Mode = "code" | "line" | "block" | "single" | "double" | "template";
  let mode: Mode = "code";
  let out = "";
  let index = 0;

  while (index < source.length) {
    const char = source[index] ?? "";
    const next = source[index + 1];

    if (mode === "code") {
      if (char === "/" && next === "/") {
        mode = "line";
        index += 2;
        continue;
      }
      if (char === "/" && next === "*") {
        mode = "block";
        index += 2;
        continue;
      }
      if (char === "'") mode = "single";
      else if (char === '"') mode = "double";
      else if (char === "`") mode = "template";
      out += char;
      index += 1;
      continue;
    }

    if (mode === "line") {
      if (char === "\n") {
        mode = "code";
        out += char;
      }
      index += 1;
      continue;
    }

    if (mode === "block") {
      if (char === "*" && next === "/") {
        mode = "code";
        index += 2;
        continue;
      }
      if (char === "\n") out += char;
      index += 1;
      continue;
    }

    // Inside a string or template. An escape consumes the next character, so a
    // `\"` does not end the string.
    if (char === "\\") {
      out += char + (next ?? "");
      index += 2;
      continue;
    }
    if (
      (mode === "single" && char === "'") ||
      (mode === "double" && char === '"') ||
      (mode === "template" && char === "`")
    ) {
      mode = "code";
    }
    out += char;
    index += 1;
  }

  return out;
}
