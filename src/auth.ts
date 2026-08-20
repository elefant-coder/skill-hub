// トークン生成・検証・Origin検証（plan.md §5「認証・権限設計」）

import type { Env, TokenRow } from "./types";
import { nowIso } from "./types";

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** shk_ + 20バイト(40hex)。crypto.getRandomValues使用（plan.md §5）。 */
export function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `shk_${hex}`;
}

/** 32hexの招待コード（plan.md §5）。 */
export function generateInviteCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type AuthResult = { ok: true; token: TokenRow } | { ok: false };

/**
 * Authorizationヘッダを検証しトークン行を返す。
 * SHA-256でハッシュ化した上でDB照合し、返ってきたハッシュとの定数時間比較まで行う。
 * last_used_atは1時間スロットルで更新（失敗しても本処理は止めない）。
 */
export async function authenticateRequest(env: Env, request: Request): Promise<AuthResult> {
  const header = request.headers.get("Authorization") || "";
  const match = /^Bearer\s+(.+)$/.exec(header.trim());
  if (!match) return { ok: false };
  const plain = match[1].trim();
  if (!plain.startsWith("shk_")) return { ok: false };

  const hash = await sha256Hex(plain);
  const row = await env.DB.prepare("SELECT * FROM tokens WHERE token_hash = ?")
    .bind(hash)
    .first<TokenRow>();
  if (!row) return { ok: false };
  if (!constantTimeEqual(row.token_hash, hash)) return { ok: false };
  if (row.revoked_at) return { ok: false };
  if (row.expires_at && row.expires_at <= nowIso()) return { ok: false };

  await touchLastUsed(env, row);
  return { ok: true, token: row };
}

async function touchLastUsed(env: Env, token: TokenRow): Promise<void> {
  const now = Date.now();
  if (token.last_used_at) {
    const last = Date.parse(token.last_used_at);
    if (!Number.isNaN(last) && now - last < 3_600_000) return;
  }
  try {
    await env.DB.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?")
      .bind(nowIso(), token.id)
      .run();
  } catch {
    // last_used_at更新の失敗で本処理を止めない
  }
}

/** DNS rebinding対策: Originヘッダが存在し自ホストと不一致なら拒否（plan.md §5）。 */
export function isOriginAllowed(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    const selfUrl = new URL(request.url);
    return originUrl.host === selfUrl.host;
  } catch {
    return false;
  }
}

export function getClientIp(request: Request): string {
  const cf = request.headers.get("CF-Connecting-IP");
  if (cf) return cf;
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}
