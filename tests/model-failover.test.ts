// Failure modes: outages keep charging the primary; concurrent recovery probes flood it; a restart
// forgets the outage; a saved backup answer is bought again; timeouts lose their billing history;
// budget, input and output errors accidentally trigger a second provider.
import { pointModels, Reply, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { sql, closeDb } from "@aihot/backend/db";
import { chatJson } from "@aihot/backend/providers/llm";
import { BudgetExceededError, failureKind, ModelOutputError, providerStopKey, ReceiptUnknownError } from "@aihot/backend/providers/receipts";
import { autoReleaseUnknownReceipts } from "@aihot/backend/operations/recover";
import { collectFindings } from "@aihot/backend/operations/alerts";
import { navCounts } from "@aihot/backend/admin/navigation";
import { runsOverview } from "@aihot/backend/admin/runs";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";

const answer = (value: string) => ({ choices: [{ message: { content: JSON.stringify({ value }) } }] });
let primaryAnswer: () => unknown = () => answer("primary");
let backupAnswer: () => unknown = () => answer("backup");
const primary = await stub(() => primaryAnswer());
const backup = await stub(() => backupAnswer());
pointModels(primary.url, ["deepseek-flash", "glm-5.3-flash"]);
pointModels(backup.url, ["qwen3.8-flash"]);
const T = tag();
const request = (name: string) => ({
  model: "deepseek-flash", fallbackModel: "qwen3.8-flash", purpose: "summarize_article",
  subject: `failover:${T}:${name}`, promptVersion: "failover-test", system: "Return the requested value.",
  user: `${T}:${name}`, schema: z.object({ value: z.string() }),
});
beforeEach(async () => {
  await sql`DELETE FROM settings WHERE key LIKE 'model.circuit.%'`;
  primaryAnswer = () => answer("primary"); backupAnswer = () => answer("backup");
});
after(async () => { await Promise.all([primary.close(), backup.close()]); await stopBoss(); await closeDb(); });

test("a 503 uses the backup and a retry reuses its saved answer after the primary recovers", async () => {
  primaryAnswer = () => new Reply(503, { error: "overloaded" });
  const first = await chatJson(request("saved"));
  assert.equal(first.model, "qwen3.8-flash");
  assert.equal(first.data.value, "backup");
  primaryAnswer = () => answer("primary");
  const calls = [primary.hits(), backup.hits()];
  const again = await chatJson(request("saved"));
  assert.equal(again.receiptId, first.receiptId);
  assert.equal(again.reused, true);
  assert.deepEqual([primary.hits(), backup.hits()], calls);
});

test("ten consecutive failures within five minutes stop primary calls across steps and a fresh process, then one probe restores it", async () => {
  primaryAnswer = () => new Reply(503, { error: "overloaded" });
  const before = primary.hits();
  for (let i = 0; i < 9; i++) await chatJson(request(`trip-${i}`));
  assert.equal(primary.hits(), before + 9);
  assert.equal((await sql`SELECT value FROM settings WHERE key='model.circuit.deepseek'`)[0]!.value.openUntil, 0);
  await chatJson(request("trip-9"));
  const calls = primary.hits();
  const grouped = await chatJson({ ...request("group-during-outage"), purpose: "group_signal" });
  assert.equal(grouped.model, "qwen3.8-flash");
  assert.equal(primary.hits(), calls);
  assert.equal((await sql`SELECT 1 FROM receipts WHERE subject = ${request("group-during-outage").subject} AND service = 'deepseek'`).length, 0,
    "an open circuit does not reserve budget or record an unsent attempt");
  const source = `import {z} from 'zod'; import {chatJson} from '@aihot/backend/providers/llm'; import {closeDb} from '@aihot/backend/db'; const r=await chatJson({...${JSON.stringify({ ...request("restart"), schema: undefined })},schema:z.object({value:z.string()})}); console.log(r.model); await closeDb();`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; let errors = "";
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { errors += chunk; });
  assert.equal(await new Promise(resolve => child.on("exit", resolve)), 0, errors);
  assert.match(output, /qwen3\.8-flash/);
  assert.equal(primary.hits(), calls);
  await sql`UPDATE settings SET value = jsonb_set(value, '{openUntil}', ${sql.json(Date.now() - 1)}) WHERE key = 'model.circuit.deepseek'`;
  let release!: () => void; let started!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  primaryAnswer = async () => { started(); await waiting; return answer("primary"); };
  const probe = chatJson(request("probe"));
  await entered;
  try {
    assert.equal((await chatJson(request("while-probing"))).model, "qwen3.8-flash");
    assert.equal(primary.hits(), calls + 1);
  } finally { release(); }
  assert.equal((await probe).model, "deepseek-flash");
  primaryAnswer = () => answer("primary");
  assert.equal((await chatJson(request("restored"))).model, "deepseek-flash");
  assert.equal(primary.hits(), calls + 2);
});

test("a failed recovery probe opens the circuit again without a new batch of primary attempts", async () => {
  primaryAnswer = () => new Reply(503, { error: "overloaded" });
  for (let i = 0; i < 10; i++) await chatJson(request(`reopen-${i}`));
  await sql`UPDATE settings SET value = jsonb_set(value, '{openUntil}', ${sql.json(Date.now() - 1)}) WHERE key = 'model.circuit.deepseek'`;
  const calls = primary.hits();
  await chatJson(request("failed-probe")); await chatJson(request("after-failed-probe"));
  assert.equal(primary.hits(), calls + 1);
});

test("a timed-out primary keeps its unknown receipt after the backup succeeds, and nothing asks anyone to release it", async () => {
  // The timeout is the backup's too: at 30 ms a busy CI runner's backup timed out as well and the test failed.
  primaryAnswer = () => new Promise(() => {});
  const result = await chatJson({ ...request("timeout"), timeoutMs: 300 });
  assert.equal(result.model, "qwen3.8-flash");
  const [original] = await sql`SELECT id, status, request, cost FROM receipts WHERE subject = ${request("timeout").subject} AND service = 'deepseek'`;
  assert.equal(original!.status, "unknown"); assert.equal(original!.cost, null);
  assert.equal(original!.request.fallbackReceiptId, result.receiptId);
  await sql`UPDATE receipts SET updated_at = now() - interval '31 minutes' WHERE id = ${original!.id}`;
  assert.equal((await autoReleaseUnknownReceipts()).released, 0);
  assert.equal((await sql`SELECT status FROM receipts WHERE id = ${original!.id}`)[0]!.status, "unknown");
  // Kept unknown for billing only: not on the admin badge, the runs page's list or the alerts, where
  // such primaries would pile up and push out the receipts that do block work.
  assert.equal((await navCounts()).runs, 0);
  await getBoss(); // the runs page and the alerts read the job tables
  assert.equal((await runsOverview()).receipts.issues.some((receipt) => receipt.id === original!.id), false);
  assert.equal((await collectFindings()).some((finding) => finding.key === "receipts.unknown"), false);
});

test("a timeout at both providers stops and repeated work cannot buy a third request", async () => {
  primaryAnswer = backupAnswer = () => new Promise(() => {});
  const opts = { ...request("both-timeout"), timeoutMs: 30 };
  await assert.rejects(chatJson(opts), ReceiptUnknownError);
  const calls = [primary.hits(), backup.hits()];
  await assert.rejects(chatJson(opts), ReceiptUnknownError);
  assert.deepEqual([primary.hits(), backup.hits()], calls);
});

test("input rejection, unusable output and a stopped budget do not switch provider", async () => {
  const calls = backup.hits();
  primaryAnswer = () => new Reply(400, { error: "invalid input" });
  await assert.rejects(chatJson(request("bad-input")), /400/);
  primaryAnswer = () => ({ choices: [{ message: { content: "broken" } }] });
  await assert.rejects(chatJson(request("bad-output")), ModelOutputError);
  await sql`UPDATE settings SET value = jsonb_set(value, '{openUntil}', ${sql.json(Date.now() + 300_000)}) WHERE key = 'model.circuit.deepseek'`;
  await sql`UPDATE budgets SET per_day = 0 WHERE service = 'deepseek'`;
  try { await assert.rejects(chatJson(request("budget")), BudgetExceededError); }
  finally { await sql`UPDATE budgets SET per_day = 30000 WHERE service = 'deepseek'`; }
  assert.equal(backup.hits(), calls);
});

// A permanent 429 must not buy a fallback or trip the temporary-outage circuit. A real
// rate limit still uses the existing fallback policy and keeps the original attempt failed.
test("429 account refusals stop at the primary while temporary throttling can use the backup", async () => {
  const calls = backup.hits();
  primaryAnswer = () => new Reply(429, { error: { code: "1113", message: "account unavailable" } });
  const opts = { ...request("429-balance"), model: "glm-5.3-flash" };
  await assert.rejects(chatJson(opts), (error: unknown) => failureKind(error) === "refused");
  assert.equal(backup.hits(), calls);
  assert.equal((await sql`SELECT value FROM settings WHERE key='model.circuit.zhipu'`)[0]!.value.failures, 0);
  assert.equal((await sql`SELECT status FROM receipt_attempts WHERE service='zhipu' ORDER BY id DESC LIMIT 1`)[0]!.status, "failed");
  // A spent account pauses the service for a cooldown (providers/receipts.ts); the throttle below is
  // about a service that can still be called.
  await sql`DELETE FROM settings WHERE key='provider.stop.zhipu:glm-5.3-flash'`;
  primaryAnswer = () => new Reply(429, { error: { code: "1302", message: "请求频率过高" } });
  assert.equal((await chatJson({ ...opts, subject: `${opts.subject}-rate`, user: "rate-limited" })).model, "qwen3.8-flash");
  assert.equal(backup.hits(), calls + 1);
});

test("Gemini CLI falls back to DeepSeek and throttles the WeChat alert", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aihot-gemini-failover-"));
  const cli = path.join(dir, "gemini-api.cjs");
  const alertScript = path.join(dir, "wechat-alert.cjs");
  const bodyFile = path.join(dir, "body.json");
  const alertFile = path.join(dir, "alerts.txt");
  await writeFile(cli, `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(process.env.AIHOT_TEST_CLI_BODY, fs.readFileSync(0, "utf8"));
const mode = process.env.FAKE_GEMINI_MODE || "ok";
if (mode === "deepseek") {
  process.stderr.write(JSON.stringify({ status_code: 429, error: { code: "too_many_requests", message: "temporary test limit" } }));
  process.exit(1);
}
process.stdout.write(JSON.stringify({ id: "int-fake", status: "completed", output_text: JSON.stringify({ value: "gemini-main" }), usage: { total_input_tokens: 11, total_output_tokens: 7, total_cached_tokens: 3 } }));
`, { mode: 0o755 });
  await writeFile(alertScript, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(process.env.AIHOT_TEST_ALERT_OUT, process.argv[2] + "\\n---\\n");
`, { mode: 0o755 });

  const deepseek = await stub(() => answer("deepseek"));
  const names = [
    "GEMINI_API_CLI_PATH", "GEMINI_API_KEY", "FAKE_GEMINI_MODE",
    "AIHOT_TEST_CLI_BODY", "AIHOT_WECHAT_ALERT_SCRIPT", "AIHOT_TEST_ALERT_OUT", "DEEPSEEK_BASE_URL", "DEEPSEEK_API_KEY",
  ];
  const saved: Record<string, string | undefined> = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const geminiRequest = (name: string) => ({
    model: "gemini-4-neon", purpose: "summarize_article", subject: `failover:${T}:gemini-${name}`,
    promptVersion: "failover-test", system: "Return the requested value.", user: `${T}:gemini-${name}`,
    schema: z.object({ value: z.string() }),
  });
  await sql`DELETE FROM settings WHERE key = 'model.gemini.deepseek-fallback-notice'`;
  try {
    process.env.GEMINI_API_CLI_PATH = cli;
    process.env.GEMINI_API_KEY = "main-key";
    process.env.AIHOT_TEST_CLI_BODY = bodyFile;
    process.env.AIHOT_WECHAT_ALERT_SCRIPT = alertScript;
    process.env.AIHOT_TEST_ALERT_OUT = alertFile;
    pointModels(deepseek.url, ["deepseek-flash"]);

    process.env.FAKE_GEMINI_MODE = "ok";
    const first = await chatJson(geminiRequest("primary"));
    assert.equal(first.model, "gemini-4-neon");
    assert.equal(first.data.value, "gemini-main");
    assert.equal(first.usage?.prompt_tokens, 11);
    assert.equal(first.usage?.completion_tokens, 7);
    const body = JSON.parse(await readFile(bodyFile, "utf8"));
    assert.equal(body.model, "gemini-4-neon");
    assert.equal(body.input, geminiRequest("primary").user);
    assert.equal(body.system_instruction, "Return the requested value.");
    assert.equal(body.store, false);
    assert.equal("stream" in body, false);
    assert.equal(body.response_format.mime_type, "application/json");
    assert.equal(body.generation_config.max_output_tokens, 9500);

    process.env.FAKE_GEMINI_MODE = "deepseek";
    const third = await chatJson(geminiRequest("deepseek"));
    assert.equal(third.model, "deepseek-flash");
    assert.equal(third.data.value, "deepseek");
    await assert.rejects(readFile(alertFile, "utf8"), "first transient degradation does not spam WeChat");
    const receipts = await sql<{ service: string; status: string }[]>`
      SELECT service, status FROM receipts WHERE subject = ${geminiRequest("deepseek").subject} ORDER BY id`;
    assert.deepEqual(receipts.map(r => [r.service, r.status]), [
      ["gemini-api", "failed"], ["deepseek", "received"],
    ]);
    const [budget] = await sql<{ service: string; per_day: number }[]>`
      SELECT service, per_day FROM budgets WHERE service = 'gemini-api'`;
    assert.equal(budget?.per_day, 10000);

    assert.equal((await chatJson(geminiRequest("deepseek-2"))).model, "deepseek-flash");
    await assert.rejects(readFile(alertFile, "utf8"), "second degradation still below threshold 3");

    assert.equal((await chatJson(geminiRequest("deepseek-3"))).model, "deepseek-flash");
    const alert = await readFile(alertFile, "utf8");
    assert.match(alert, /近 15 分钟内已累计降级 3 次/);
    assert.match(alert, /DeepSeek 结果：调用成功/);

    const fourth = await chatJson(geminiRequest("alert-throttled"));
    assert.equal(fourth.model, "deepseek-flash");
    assert.equal(await readFile(alertFile, "utf8"), alert, "a later degradation within 30 minutes does not re-notify");
  } finally {
    for (const name of names) {
      const value = saved[name];
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await sql`DELETE FROM settings WHERE key = 'model.gemini.deepseek-fallback-notice'`;
    await deepseek.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Kimi 3.1 Pro sends temperature=1 and fails over directly to DeepSeek", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aihot-kimi-failover-"));
  const alertScript = path.join(dir, "wechat-alert.cjs");
  const alertFile = path.join(dir, "alerts.txt");
  await writeFile(alertScript, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(process.env.AIHOT_TEST_ALERT_OUT, process.argv[2] + "\\n---\\n");
`, { mode: 0o755 });

  let kimiMode: "ok" | "fail" | "hang" | "truncated" | "weekly" = "ok";
  let lastKimiBody: Record<string, unknown> | null = null;
  const kimiServer = await stub((_hit, req) => {
    lastKimiBody = JSON.parse(req.body) as Record<string, unknown>;
    if (kimiMode === "hang") return new Promise(() => {});
    if (kimiMode === "weekly") return new Reply(429, {
      code: "exceeded_current_quota_error", message: "You've reached your weekly (7-day) usage limit.",
    });
    if (kimiMode === "fail") return new Reply(429, { error: { message: "rate limited" } });
    if (kimiMode === "truncated") {
      return { choices: [{ message: { content: "{\"value\": \"cut" }, finish_reason: "length" }] };
    }
    return answer("kimi-ok");
  });
  const deepseek = await stub(() => answer("deepseek-last"));
  const names = [
    "KIMI_BASE_URL", "KIMI_API_KEY", "AIHOT_WECHAT_ALERT_SCRIPT", "AIHOT_TEST_ALERT_OUT", "DEEPSEEK_BASE_URL", "DEEPSEEK_API_KEY",
  ];
  const saved: Record<string, string | undefined> = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const kimiRequest = (name: string) => ({
    model: "kimi-3.1-pro", purpose: "summarize_article", subject: `failover:${T}:kimi-${name}`,
    promptVersion: "failover-test", system: "Return the requested value.", user: `${T}:kimi-${name}`,
    schema: z.object({ value: z.string() }),
  });

  await sql`DELETE FROM settings WHERE key = 'model.gemini.deepseek-fallback-notice'`;
  try {
    process.env.KIMI_BASE_URL = `${kimiServer.url}/v1`;
    process.env.KIMI_API_KEY = "sk-kimi-test";
    process.env.AIHOT_WECHAT_ALERT_SCRIPT = alertScript;
    process.env.AIHOT_TEST_ALERT_OUT = alertFile;
    pointModels(deepseek.url, ["deepseek-flash"]);

    const first = await chatJson(kimiRequest("primary"));
    assert.equal(first.model, "kimi-3.1-pro");
    assert.equal(first.data.value, "kimi-ok");
    assert.equal((lastKimiBody as Record<string, unknown> | null)?.model, "k3.1-pro");
    assert.equal((lastKimiBody as Record<string, unknown> | null)?.temperature, 1);
    const [kimiBudget] = await sql<{ service: string; per_day: number }[]>`SELECT service, per_day FROM budgets WHERE service = 'kimi'`;
    assert.equal(kimiBudget?.per_day, 10000);

    kimiMode = "fail";
    const second = await chatJson(kimiRequest("deepseek-1"));
    assert.equal(second.model, "deepseek-flash");
    assert.equal(second.data.value, "deepseek-last");
    const receipts = await sql<{ service: string; status: string }[]>`
      SELECT service, status FROM receipts WHERE subject = ${kimiRequest("deepseek-1").subject} ORDER BY id`;
    assert.deepEqual(receipts.map(r => [r.service, r.status]), [["kimi", "failed"], ["deepseek", "received"]]);
    await assert.rejects(readFile(alertFile, "utf8"), "first Kimi degradation does not alert");

    assert.equal((await chatJson(kimiRequest("deepseek-2"))).model, "deepseek-flash");
    assert.equal((await chatJson(kimiRequest("deepseek-3"))).model, "deepseek-flash");
    const alert = await readFile(alertFile, "utf8");
    assert.match(alert, /Kimi（k3\.1-pro）近 15 分钟内已累计降级 3 次/);
    assert.match(alert, /DeepSeek 结果：调用成功/);

    // A Kimi timeout still falls back to DeepSeek, and replaying the request reuses DeepSeek's saved answer.
    kimiMode = "hang";
    const timeoutReq = { ...kimiRequest("timeout"), timeoutMs: 300 };
    const afterTimeout = await chatJson(timeoutReq);
    assert.equal(afterTimeout.model, "deepseek-flash");
    assert.equal(afterTimeout.data.value, "deepseek-last");
    const hitsAfterTimeout = [kimiServer.hits(), deepseek.hits()];
    const replayed = await chatJson(timeoutReq);
    assert.equal(replayed.receiptId, afterTimeout.receiptId);
    assert.equal(replayed.reused, true);
    assert.deepEqual([kimiServer.hits(), deepseek.hits()], hitsAfterTimeout);

    // Truncated or otherwise unusable Kimi output also falls back to DeepSeek.
    kimiMode = "truncated";
    const afterTruncated = await chatJson(kimiRequest("truncated"));
    assert.equal(afterTruncated.model, "deepseek-flash");
    assert.equal(afterTruncated.data.value, "deepseek-last");

    // Kimi 3 (primary preset) sends model="k3", temperature=1, and reports Kimi（k3） in WeChat alerts.
    await sql`DELETE FROM settings WHERE key = 'model.gemini.deepseek-fallback-notice'`;
    await rm(alertFile, { force: true });
    kimiMode = "ok";
    const kimi3Request = (name: string) => ({
      model: "kimi-3", purpose: "summarize_article", subject: `failover:${T}:kimi3-${name}`,
      promptVersion: "failover-test", system: "Return the requested value.", user: `${T}:kimi3-${name}`,
      schema: z.object({ value: z.string() }),
    });
    const k3Primary = await chatJson(kimi3Request("primary"));
    assert.equal(k3Primary.model, "kimi-3");
    assert.equal(k3Primary.data.value, "kimi-ok");
    assert.equal((lastKimiBody as Record<string, unknown> | null)?.model, "k3");
    assert.equal((lastKimiBody as Record<string, unknown> | null)?.temperature, 1);

    kimiMode = "fail";
    assert.equal((await chatJson(kimi3Request("deepseek-1"))).model, "deepseek-flash");
    assert.equal((await chatJson(kimi3Request("deepseek-2"))).model, "deepseek-flash");
    assert.equal((await chatJson(kimi3Request("deepseek-3"))).model, "deepseek-flash");
    const k3Alert = await readFile(alertFile, "utf8");
    assert.match(k3Alert, /Kimi（k3）近 15 分钟内已累计降级 3 次/);

    kimiMode = "weekly";
    const before = kimiServer.hits();
    assert.equal((await chatJson(kimi3Request("weekly-1"))).model, "deepseek-flash");
    assert.equal((await chatJson(kimi3Request("weekly-2"))).model, "deepseek-flash");
    assert.equal(kimiServer.hits(), before + 1, "new work uses the configured backup during the per-model cooldown");
    const earlier = await chatJson(kimi3Request("primary"));
    assert.equal(earlier.receiptId, k3Primary.receiptId);
    assert.equal(earlier.reused, true);
    kimiMode = "ok";
    assert.equal((await chatJson(kimiRequest("unaffected"))).model, "kimi-3.1-pro");
  } finally {
    await sql`DELETE FROM settings WHERE key=${providerStopKey("kimi", "k3")}`;
    for (const name of names) {
      const value = saved[name];
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await sql`DELETE FROM settings WHERE key = 'model.gemini.deepseek-fallback-notice'`;
    await Promise.all([kimiServer.close(), deepseek.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});
