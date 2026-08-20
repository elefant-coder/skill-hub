// 監査ログ書き込み（plan.md §5「監査」）。
// auditのINSERT失敗は本処理を止めない＝呼び出し側は常にawaitして問題ないが例外は握りつぶす。

import type { Env } from "./types";
import { nowIso } from "./types";

export interface AuditEvent {
  token_id: string | null;
  actor: string;
  action: string;
  outcome: "ok" | "deny" | "fail";
  target?: string | null;
  detail?: string | null;
  ip?: string | null;
}

export async function audit(env: Env, ev: AuditEvent): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO audit_log (ts, token_id, actor, action, outcome, target, detail, ip) VALUES (?,?,?,?,?,?,?,?)`,
    )
      .bind(
        nowIso(),
        ev.token_id,
        ev.actor,
        ev.action,
        ev.outcome,
        ev.target ?? null,
        ev.detail ?? null,
        ev.ip ?? null,
      )
      .run();
  } catch {
    // 監査失敗で本処理を止めない（plan.md §5）
  }
}
