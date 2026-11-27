import { z } from "zod";
import { config, credential } from "@aihot/backend/config";
import { modelFor } from "@aihot/backend/editorial/models";
import { sha256 } from "@aihot/backend/lib/ids";
import { chatJson, MODELS, type ChatJsonResult } from "@aihot/backend/providers/llm";
import { isGeminiApiService } from "@aihot/backend/providers/gemini-api";
import {
  assertAccepted,
  completeReceipt,
  ModelUnavailableError,
  paidRequest,
  ProviderRejectedError,
} from "@aihot/backend/providers/receipts";
import { sql } from "@aihot/backend/db";

export async function runStockChatJson<S extends z.ZodType>(opts: {
  capability: "stockTelegraph" | "stockXwlb" | "stockReport" | "stockDaily" | "stockTradePlan" | "stockReview";
  purpose: string;
  subject: string;
  promptVersion: string;
  system: string;
  user: string;
  schema: S;
  maxTokens?: number;
  temperature?: number;
  attemptTag?: string;
}): Promise<ChatJsonResult<z.infer<S>>> {
  const model = await modelFor(opts.capability);
  const res = await chatJson({
    model,
    purpose: opts.purpose,
    subject: opts.subject,
    promptVersion: opts.promptVersion,
    system: opts.system,
    user: opts.user,
    schema: opts.schema,
    maxTokens: opts.maxTokens ?? 4096,
    temperature: opts.temperature ?? 0.2,
    attemptTag: opts.attemptTag,
  });
  await completeReceipt(sql, res.receiptId);
  return res;
}

/** 管理员按需流式解读：完整纳入 AIHOT paidRequest 回执与预算熔断体系。 */
export async function runStockStreamChat(opts: {
  capability: "stockTelegraph";
  purpose: string;
  subject: string;
  promptVersion: string;
  system: string;
  user: string;
  attemptTag: string;
  onDelta: (chunk: string) => void;
  signal?: AbortSignal;
}): Promise<{ text: string; receiptId: number }> {
  const modelKey = await modelFor(opts.capability);
  const spec = MODELS[modelKey];
  if (!spec) throw new Error(`Unknown model ${modelKey}`);
  if (!config.modelCallsEnabled) throw new ModelUnavailableError("Model calls are disabled (MODEL_CALLS_ENABLED=false)");
  if (isGeminiApiService(spec.service) || spec.fallbackChain?.length) {
    // 带多段降级链或非 OpenAI 流式通道使用完整响应，完成后一次性发出，避免主备切换时向管理员重复输出半截内容。
    const res = await chatJson({
      model: modelKey,
      purpose: opts.purpose,
      subject: opts.subject,
      promptVersion: opts.promptVersion,
      system: opts.system,
      user: opts.user,
      schema: z.string(),
      maxTokens: 2500,
      temperature: 0.2,
      attemptTag: opts.attemptTag,
      json: false,
      parse: content => content,
    });
    await completeReceipt(sql, res.receiptId);
    opts.onDelta(res.data);
    return { text: res.data, receiptId: res.receiptId };
  }
  const baseUrl = credential("models", spec.baseUrlEnv);
  const apiKey = credential("models", spec.apiKeyEnv);
  if (!baseUrl || !apiKey || !spec.model) {
    throw new ModelUnavailableError(`Model ${modelKey} is not configured`);
  }

  const maxTokens = 2500 + (spec.reasoningTokens ?? 0);
  const receipt = await paidRequest(
    {
      service: spec.service,
      model: spec.model,
      purpose: opts.purpose,
      subject: opts.subject,
      attemptTag: opts.attemptTag,
      identity: {
        model: spec.model,
        promptVersion: opts.promptVersion,
        system: sha256(opts.system),
        user: sha256(opts.user),
        stream: true,
        maxTokens,
      },
      requestSummary: {
        promptVersion: opts.promptVersion,
        userChars: opts.user.length,
        stream: true,
        maxTokens,
      },
    },
    async () => {
      const started = performance.now();
      const timeout = AbortSignal.timeout(120_000);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: spec.model,
            stream: true,
            temperature: 0.2,
            max_tokens: maxTokens,
            messages: [
              { role: "system", content: opts.system },
              { role: "user", content: opts.user },
            ],
            ...(spec.extra ?? {}),
          }),
          signal,
        });
      } catch (error) {
        throw new ProviderRejectedError(`connect failed: ${String(error)}`, null, true);
      }

      if (!res.ok) {
        const errBody = await res.text();
        assertAccepted(spec.service, res.status, errBody);
      }

      let fullText = "";
      let buffer = "";
      const reader = res.body?.getReader();
      if (!reader) throw new Error("Empty stream response body");
      const decoder = new TextDecoder();

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const json = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
            const delta = json.choices?.[0]?.delta?.content;
            if (delta) {
              fullText += delta;
              opts.onDelta(delta);
            }
          } catch {
            // 忽略分片中的半截 JSON
          }
        }
      }

      return {
        response: { content: fullText, _latencyMs: Math.round(performance.now() - started) },
        requestId: res.headers.get("x-request-id"),
        usage: null,
        cost: null,
      };
    },
  );

  await completeReceipt(sql, receipt.receiptId);
  const saved = (receipt.response as { content?: string } | null)?.content ?? "";
  return { text: saved, receiptId: receipt.receiptId };
}
