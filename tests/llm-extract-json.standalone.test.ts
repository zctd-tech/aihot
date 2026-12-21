import test from "node:test";
import assert from "node:assert/strict";
import { extractJson } from "../packages/backend/src/providers/llm.ts";

test("extractJson unwraps k3 array-wrapped JSON strings and thinking prefixes", () => {
  // 1. Plain JSON object
  assert.deepEqual(extractJson('{"summary":"结论","analysis_md":"正文"}'), {
    summary: "结论",
    analysis_md: "正文",
  });

  // 2. Single-element array wrapping a JSON-encoded string (e.g. receipt 11774)
  const wrapped = JSON.stringify([
    JSON.stringify({
      query: "The Verge AI",
      decisions: [{ id: "C1", relation: "UNRELATED" }],
      selection: { addsValue: true },
    }),
  ]);
  assert.deepEqual(extractJson(wrapped), {
    query: "The Verge AI",
    decisions: [{ id: "C1", relation: "UNRELATED" }],
    selection: { addsValue: true },
  });

  // 3. Single-element array wrapping a plain object
  assert.deepEqual(extractJson('[{"summary":"ok","analysis_md":"body"}]'), {
    summary: "ok",
    analysis_md: "body",
  });

  // 4. Prose + fenced code block
  assert.deepEqual(
    extractJson('以下是结果：\n```json\n{"summary":"ok","analysis_md":"line1\nline2"}\n```\n完成。'),
    { summary: "ok", analysis_md: "line1\nline2" },
  );

  // 5. Thinking array followed by actual JSON object
  assert.deepEqual(
    extractJson('[{"key":"thinking","value":"draft"}]\n{"summary":"ok","analysis_md":"final"}'),
    { summary: "ok", analysis_md: "final" },
  );

  // 6. Thinking-only array (e.g. receipt 11819) or scalar array (11757) must reject
  assert.throws(() => extractJson('[{"key":"thinking","value":"only thinking"}]'), /thinking block/);
  assert.throws(() => extractJson("[2026]"), /No JSON object/);
  assert.throws(() => extractJson('[{"quote":"a"},{"quote":"b"}]'), /got array/);
});
