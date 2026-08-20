// 共有の型定義とドメインヘルパー（plan.md §4・§5・§7 のバリデーション/権限判定ロジック）

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

export type Role = "admin" | "editor" | "member";

export interface TokenRow {
  id: string;
  token_hash: string;
  prefix: string;
  name: string;
  role: Role;
  groups_json: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface SkillRow {
  id: string;
  name: string;
  display_name: string;
  description: string;
  groups_json: string;
  content: string;
  version: number;
  published: number; // 0 | 1
  updated_at: string;
  updated_by_token_id: string;
  updated_by: string;
}

export interface SkillFileRow {
  skill_id: string;
  path: string;
  content: string;
}

export interface SkillVersionRow {
  skill_id: string;
  version: number;
  display_name: string;
  description: string;
  groups_json: string;
  content: string;
  files_json: string;
  saved_at: string;
  saved_by: string;
}

export interface InviteRow {
  code: string;
  name: string;
  role: "member";
  groups_json: string;
  expires_at: string;
  claimed_at: string | null;
  created_by: string;
  created_at: string;
}

export interface AuditRow {
  id: number;
  ts: string;
  token_id: string | null;
  actor: string;
  action: string;
  outcome: string;
  target: string | null;
  detail: string | null;
  ip: string | null;
}

// --- バリデーション定数（plan.md §4/§7） ---
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const GROUP_RE = /^[a-z0-9*][a-z0-9-]{0,30}$/;
export const PATH_RE = /^[a-z0-9][a-zA-Z0-9._/-]{0,120}$/;
export const ROLES: Role[] = ["admin", "editor", "member"];

export const MAX_CONTENT_BYTES = 32 * 1024;
export const MAX_FILE_BYTES = 64 * 1024;
export const MAX_FILES = 20;

export function isValidSlug(name: unknown): name is string {
  return typeof name === "string" && SLUG_RE.test(name);
}

export function isValidGroups(groups: unknown): groups is string[] {
  if (!Array.isArray(groups) || groups.length < 1 || groups.length > 20) return false;
  return groups.every((g) => typeof g === "string" && GROUP_RE.test(g));
}

export function isValidPath(path: unknown): path is string {
  return typeof path === "string" && PATH_RE.test(path) && !path.includes("..");
}

/** どちらかが"*"を含むか、積が空でなければ可視（OR判定・plan.md §5） */
export function groupsOverlap(a: string[], b: string[]): boolean {
  if (a.includes("*") || b.includes("*")) return true;
  return a.some((g) => b.includes(g));
}

/** inner(スキルのgroups) が outer(トークンのgroups) の部分集合か（editorの管理権限判定・plan.md §5） */
export function groupsSubset(inner: string[], outer: string[]): boolean {
  if (outer.includes("*")) return true;
  if (inner.includes("*")) return false;
  return inner.every((g) => outer.includes(g));
}

export function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function isoPlusDays(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

export function isoPlusHours(hours: number): string {
  return new Date(Date.now() + hours * 3_600_000).toISOString();
}

export function parseGroups(groupsJson: string): string[] {
  try {
    const v = JSON.parse(groupsJson);
    return Array.isArray(v) ? v : ["*"];
  } catch {
    return ["*"];
  }
}
