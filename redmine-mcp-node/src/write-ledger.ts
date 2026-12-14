import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { JsonObject } from './formatting.js';
import { ToolError } from './tool-registry.js';

const retention = 7 * 86400000;
export function digest(value: unknown): string {
  const json = JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return createHash('sha256').update(json).digest('hex');
}

export interface Reservation {
  finish(state: 'sent' | 'unknown' | 'release', id?: number): void;
}

// No transaction spans a network request. A crash leaves a durable reservation
// that may turn into unknown, never an automatic retry.
export async function reserve(scope: string, fingerprint: string,
  directory = join(homedir(), '.redmine-mcp', 'writes')): Promise<{ prior: JsonObject } | Reservation> {
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const connection = db = new DatabaseSync(join(directory, 'operations.sqlite'));
    connection.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS writes (
        scope TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
        stamp INTEGER NOT NULL, issue_id INTEGER
      );
      BEGIN IMMEDIATE`);
    const now = Date.now();
    connection.prepare("DELETE FROM writes WHERE state='sent' AND stamp < ?").run(now - retention);
    const row = connection.prepare('SELECT * FROM writes WHERE scope=?').get(scope);
    if (row) {
      connection.exec('COMMIT');
      if (row.fingerprint !== fingerprint) throw new ToolError('操作鍵已用於不同內容，請核對原操作');
      if (row.state === 'sent') return { prior: { status: 'sent', replayed: true, id: row.issue_id,
        warning: '先前已送出，本次未重送。請回查原單確認欄位。' } };
      const pending = row.state === 'pending' && now - Number(row.stamp) < 120000;
      return { prior: { status: pending ? 'in_progress' : 'unknown', warning: '請先核對原操作，勿換鍵重送。' } };
    }
    connection.prepare("INSERT INTO writes VALUES (?, ?, 'pending', ?, NULL)").run(scope, fingerprint, now);
    connection.exec('COMMIT');
    db = undefined; // The reservation owns this connection until finish.
    return { finish(state, id) {
      try {
        if (state === 'release') connection.prepare('DELETE FROM writes WHERE scope=?').run(scope);
        else connection.prepare('UPDATE writes SET state=?, stamp=?, issue_id=? WHERE scope=?')
          .run(state, Date.now(), id ?? null, scope);
      } finally {
        connection.close();
      }
    } };
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError('無法取得操作紀錄，已停止寫入。請檢查資料目錄及 Node.js 的 node:sqlite 支援。');
  } finally {
    db?.close();
  }
}
