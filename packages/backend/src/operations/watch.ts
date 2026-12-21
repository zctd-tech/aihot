// The worker watchdog, run from the api process (the worker cannot report its own death). It keeps its
// state in settings and sends its own alerts.
import { reserveTaskConnection } from "../db.ts";
import { wakeAgent, flushAgentEvents } from "../notify/agent.ts";
import { formatAlert, formatRecovery, sendAlert, type Finding } from "../notify/feishu.ts";

// The process manager restarts a crashed worker within seconds and a deploy restarts it on purpose;
// half an hour without a heartbeat means those did not help.
const WORKER_STALE_MS = 30 * 60_000;

const WORKER_DOWN: Finding = {
  key: "worker",
  level: "now",
  title: "后台处理服务停了，网站不会出现新内容",
  impact: "新内容的采集、处理、推送和日报全部暂停，网站停在旧内容上",
  heals: "系统自动重启没有成功",
  action: "把这条发给 AI 排查重启",
};

/**
 * Runs in the api process: alerts once when the worker's heartbeat is older than half an hour, and once
 * when it recovers. The stored state moves only after the message went out, so a failed send is tried
 * again at the next check; a session advisory lock keeps two api processes from both sending without
 * holding a database transaction open across outbound HTTP requests.
 */
export async function checkWorkerHeartbeat(): Promise<void> {
  const conn = await reserveTaskConnection();
  try {
    await conn`SELECT pg_advisory_lock(hashtext('watchdog.worker'))`;
    try {
      const [hb] = await conn<{ updated_at: Date }[]>`SELECT updated_at FROM settings WHERE key = 'heartbeat.worker'`;
      if (!hb) {
        await flushAgentEvents();
        return;
      }
      const [prior] = await conn<{ value: { state: "up" | "down"; since: string } }[]>`SELECT value FROM settings WHERE key = 'watchdog.worker'`;
      const now = Date.now();
      const stale = now - hb.updated_at.getTime() > WORKER_STALE_MS;
      const state = stale ? "down" : "up";
      if (prior?.value.state === state) {
        // Re-check wake once per poll while still down; hub deduplicates by occurrence ID.
        if (stale) await wakeAgent({ ...WORKER_DOWN, since: new Date(prior.value.since) }, now);
        await flushAgentEvents();
        return;
      }
      // A first check that finds the worker running only records it.
      if (stale) {
        const woken = await wakeAgent({ ...WORKER_DOWN, since: hb.updated_at }, now);
        const shown = woken
          ? { ...WORKER_DOWN, action: "已自动通知 AI 排查重启；如果半小时还没收到“已恢复”再问 AI" }
          : WORKER_DOWN;
        const msg = formatAlert(shown, hb.updated_at, now);
        await sendAlert(msg.title, msg.lines);
      } else if (prior) {
        const msg = formatRecovery(WORKER_DOWN.title, new Date(prior.value.since), now);
        await sendAlert(msg.title, msg.lines);
      }
      // "since" of a down state is the last heartbeat, so the recovery can say how long it lasted.
      const since = stale ? hb.updated_at : new Date(now);
      await conn`INSERT INTO settings (key, value, updated_by) VALUES ('watchdog.worker', ${conn.json({ state, since: since.toISOString() })}, 'api')
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
      await flushAgentEvents();
    } finally {
      await conn`SELECT pg_advisory_unlock(hashtext('watchdog.worker'))`.catch(() => {});
    }
  } finally {
    conn.release();
  }
}

export function startWorkerWatchdog(): NodeJS.Timeout {
  const timer = setInterval(() => void checkWorkerHeartbeat().catch(() => {}), 5 * 60_000);
  timer.unref();
  return timer;
}
