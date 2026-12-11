import { reserveTaskConnection } from "@aihot/backend/db";

// The API and worker share PostgreSQL. Keep the same session until the work finishes.
export async function acquireStockTaskLock(key: string, busyError: () => Error): Promise<() => Promise<void>> {
  const connection = await reserveTaskConnection();
  const lockKey = `stock:${key}`;
  try {
    const [row] = await connection<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_lock(hashtextextended(${lockKey}, 0)) AS acquired
    `;
    if (!row?.acquired) throw busyError();
  } catch (error) {
    connection.release();
    throw error;
  }
  return async () => {
    try {
      await connection`SELECT pg_advisory_unlock(hashtextextended(${lockKey}, 0))`;
    } finally {
      connection.release();
    }
  };
}
