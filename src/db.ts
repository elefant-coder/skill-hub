// D1クエリ層。全テーブルのCRUD・楽観ロック更新・版snapshot・原子的invite claimを集約する。

import type {
  AuditRow,
  InviteRow,
  SkillFileRow,
  SkillRow,
  SkillVersionRow,
  TokenRow,
} from "./types";
import { nowIso } from "./types";

// --- tokens ---

export async function getTokenById(db: D1Database, id: string): Promise<TokenRow | null> {
  const row = await db.prepare("SELECT * FROM tokens WHERE id = ?").bind(id).first<TokenRow>();
  return row ?? null;
}

export async function insertToken(db: D1Database, row: TokenRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO tokens (id, token_hash, prefix, name, role, groups_json, created_at, expires_at, revoked_at, last_used_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      row.id,
      row.token_hash,
      row.prefix,
      row.name,
      row.role,
      row.groups_json,
      row.created_at,
      row.expires_at,
      row.revoked_at,
      row.last_used_at,
    )
    .run();
}

export async function listTokens(db: D1Database): Promise<TokenRow[]> {
  const res = await db.prepare("SELECT * FROM tokens ORDER BY created_at DESC").all<TokenRow>();
  return res.results ?? [];
}

export async function revokeToken(db: D1Database, id: string): Promise<void> {
  await db
    .prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(nowIso(), id)
    .run();
}

/** 有効(未失効・未期限切れ)なadmin数。excludeIdを渡すとそのトークンを除外して数える（失効前チェック用）。 */
export async function countActiveAdmins(db: D1Database, excludeId?: string): Promise<number> {
  const now = nowIso();
  const stmt = excludeId
    ? db
        .prepare(
          `SELECT COUNT(*) as c FROM tokens WHERE role='admin' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND id != ?`,
        )
        .bind(now, excludeId)
    : db
        .prepare(
          `SELECT COUNT(*) as c FROM tokens WHERE role='admin' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .bind(now);
  const row = await stmt.first<{ c: number }>();
  return row?.c ?? 0;
}

// --- skills ---

export async function getSkillByName(db: D1Database, name: string): Promise<SkillRow | null> {
  const row = await db.prepare("SELECT * FROM skills WHERE name = ?").bind(name).first<SkillRow>();
  return row ?? null;
}

export async function listAllSkills(db: D1Database): Promise<SkillRow[]> {
  const res = await db.prepare("SELECT * FROM skills ORDER BY name ASC").all<SkillRow>();
  return res.results ?? [];
}

export async function insertSkill(db: D1Database, row: SkillRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO skills (id, name, display_name, description, groups_json, content, version, published, updated_at, updated_by_token_id, updated_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      row.id,
      row.name,
      row.display_name,
      row.description,
      row.groups_json,
      row.content,
      row.version,
      row.published,
      row.updated_at,
      row.updated_by_token_id,
      row.updated_by,
    )
    .run();
}

function snapshotStatement(
  db: D1Database,
  skill: SkillRow,
  files: SkillFileRow[],
  savedBy: string,
): D1PreparedStatement {
  const filesJson = JSON.stringify(files.map((f) => ({ path: f.path, content: f.content })));
  return db
    .prepare(
      `INSERT INTO skill_versions (skill_id, version, display_name, description, groups_json, content, files_json, saved_at, saved_by)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      skill.id,
      skill.version,
      skill.display_name,
      skill.description,
      skill.groups_json,
      skill.content,
      filesJson,
      nowIso(),
      savedBy,
    );
}

export interface SkillUpdateInput {
  display_name: string;
  description: string;
  groups_json: string;
  content: string;
  published: number;
}

/**
 * 楽観ロック更新: 旧版をskill_versionsへsnapshotしつつ、
 * WHERE name=? AND version=expectedVersion の単一batchで更新する。
 * changesが0なら（レース含め）バージョン不一致とみなし呼び出し側は409を返す。
 */
export async function updateSkillWithVersionBump(
  db: D1Database,
  current: SkillRow,
  currentFiles: SkillFileRow[],
  expectedVersion: number,
  input: SkillUpdateInput,
  actorTokenId: string,
  actorName: string,
): Promise<{ ok: true; newVersion: number } | { ok: false }> {
  const newVersion = current.version + 1;
  const updateStmt = db
    .prepare(
      `UPDATE skills SET display_name=?, description=?, groups_json=?, content=?, version=?, published=?, updated_at=?, updated_by_token_id=?, updated_by=?
       WHERE name=? AND version=?`,
    )
    .bind(
      input.display_name,
      input.description,
      input.groups_json,
      input.content,
      newVersion,
      input.published,
      nowIso(),
      actorTokenId,
      actorName,
      current.name,
      expectedVersion,
    );

  try {
    const results = await db.batch([snapshotStatement(db, current, currentFiles, actorName), updateStmt]);
    const updateResult = results[1];
    if (!updateResult.success || (updateResult.meta?.changes ?? 0) === 0) {
      return { ok: false };
    }
    return { ok: true, newVersion };
  } catch {
    // skill_versions主キー衝突などはレースによるバージョン不一致とみなす
    return { ok: false };
  }
}

export async function rollbackSkill(
  db: D1Database,
  current: SkillRow,
  currentFiles: SkillFileRow[],
  target: SkillVersionRow,
  actorTokenId: string,
  actorName: string,
): Promise<number> {
  const newVersion = current.version + 1;
  const restoredFiles: { path: string; content: string }[] = JSON.parse(target.files_json);

  const stmts: D1PreparedStatement[] = [
    snapshotStatement(db, current, currentFiles, actorName),
    db
      .prepare(
        `UPDATE skills SET display_name=?, description=?, groups_json=?, content=?, version=?, updated_at=?, updated_by_token_id=?, updated_by=?
         WHERE id=?`,
      )
      .bind(
        target.display_name,
        target.description,
        target.groups_json,
        target.content,
        newVersion,
        nowIso(),
        actorTokenId,
        actorName,
        current.id,
      ),
    db.prepare("DELETE FROM skill_files WHERE skill_id = ?").bind(current.id),
    ...restoredFiles.map((f) =>
      db
        .prepare("INSERT INTO skill_files (skill_id, path, content) VALUES (?,?,?)")
        .bind(current.id, f.path, f.content),
    ),
  ];

  await db.batch(stmts);
  return newVersion;
}

export async function deleteSkill(
  db: D1Database,
  current: SkillRow,
  currentFiles: SkillFileRow[],
  actorName: string,
): Promise<void> {
  await db.batch([
    snapshotStatement(db, current, currentFiles, actorName),
    db.prepare("DELETE FROM skill_files WHERE skill_id = ?").bind(current.id),
    db.prepare("DELETE FROM skills WHERE id = ?").bind(current.id),
  ]);
}

export async function getSkillVersion(
  db: D1Database,
  skillId: string,
  version: number,
): Promise<SkillVersionRow | null> {
  const row = await db
    .prepare("SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?")
    .bind(skillId, version)
    .first<SkillVersionRow>();
  return row ?? null;
}

export async function listSkillVersions(db: D1Database, skillId: string): Promise<SkillVersionRow[]> {
  const res = await db
    .prepare("SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY version DESC")
    .bind(skillId)
    .all<SkillVersionRow>();
  return res.results ?? [];
}

// --- skill_files ---

export async function getSkillFiles(db: D1Database, skillId: string): Promise<SkillFileRow[]> {
  const res = await db
    .prepare("SELECT * FROM skill_files WHERE skill_id = ? ORDER BY path ASC")
    .bind(skillId)
    .all<SkillFileRow>();
  return res.results ?? [];
}

export async function getSkillFile(
  db: D1Database,
  skillId: string,
  path: string,
): Promise<SkillFileRow | null> {
  const row = await db
    .prepare("SELECT * FROM skill_files WHERE skill_id = ? AND path = ?")
    .bind(skillId, path)
    .first<SkillFileRow>();
  return row ?? null;
}

export async function replaceSkillFiles(
  db: D1Database,
  skillId: string,
  files: { path: string; content: string }[],
): Promise<void> {
  const stmts: D1PreparedStatement[] = [
    db.prepare("DELETE FROM skill_files WHERE skill_id = ?").bind(skillId),
    ...files.map((f) =>
      db
        .prepare("INSERT INTO skill_files (skill_id, path, content) VALUES (?,?,?)")
        .bind(skillId, f.path, f.content),
    ),
  ];
  await db.batch(stmts);
}

// --- invites ---

export async function insertInvite(db: D1Database, row: InviteRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO invites (code, name, role, groups_json, expires_at, claimed_at, created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    )
    .bind(
      row.code,
      row.name,
      row.role,
      row.groups_json,
      row.expires_at,
      row.claimed_at,
      row.created_by,
      row.created_at,
    )
    .run();
}

export async function listInvites(db: D1Database): Promise<InviteRow[]> {
  const res = await db.prepare("SELECT * FROM invites ORDER BY created_at DESC").all<InviteRow>();
  return res.results ?? [];
}

export async function getInvite(db: D1Database, code: string): Promise<InviteRow | null> {
  const row = await db.prepare("SELECT * FROM invites WHERE code = ?").bind(code).first<InviteRow>();
  return row ?? null;
}

export async function deleteInvite(db: D1Database, code: string): Promise<void> {
  await db.prepare("DELETE FROM invites WHERE code = ?").bind(code).run();
}

/**
 * 原子的claim（plan.md §5）。
 * 勝者判定は UPDATE ... RETURNING の1文のみで行う: claimed_at の NULL→非NULL 遷移は
 * 行単位で直列化されるため、同一ミリ秒の並行claimでも行を取得できるのは1リクエストだけ。
 * （claimed_atとタイムスタンプの一致でwinnerを判定してはいけない。同一msの2リクエストが両方通る。）
 * UPDATE成功後のINSERT失敗は「招待は消費・トークン未発行」の安全側で、adminの再発行で復旧する。
 * 戻り値のtokenInsertedがfalseなら「既にclaim済み/期限切れ/存在しない」を意味し呼び出し側は410を返す。
 */
export async function claimInviteAtomic(
  db: D1Database,
  code: string,
  ts: string,
  newTokenId: string,
  tokenHash: string,
  tokenPrefix: string,
  tokenExpiresAt: string,
  ip: string | null,
): Promise<{ tokenInserted: boolean }> {
  const won = await db
    .prepare(
      `UPDATE invites SET claimed_at = ? WHERE code = ? AND claimed_at IS NULL AND expires_at > ?
       RETURNING name, groups_json`,
    )
    .bind(ts, code, ts)
    .all<{ name: string; groups_json: string }>();
  const winner = won.results?.[0];
  if (!winner) return { tokenInserted: false };

  await db.batch([
    db
      .prepare(
        `INSERT INTO tokens (id, token_hash, prefix, name, role, groups_json, created_at, expires_at, revoked_at, last_used_at)
         VALUES (?, ?, ?, ?, 'member', ?, ?, ?, NULL, NULL)`,
      )
      .bind(newTokenId, tokenHash, tokenPrefix, winner.name, winner.groups_json, ts, tokenExpiresAt),
    db
      .prepare(
        `INSERT INTO audit_log (ts, token_id, actor, action, outcome, target, detail, ip)
         VALUES (?, ?, ?, 'invite.claim', 'ok', ?, NULL, ?)`,
      )
      .bind(ts, newTokenId, winner.name, code, ip),
  ]);
  return { tokenInserted: true };
}

// --- audit ---

export async function listAudit(
  db: D1Database,
  beforeId: number | undefined,
  limit: number,
): Promise<AuditRow[]> {
  const stmt = beforeId
    ? db.prepare("SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?").bind(beforeId, limit)
    : db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").bind(limit);
  const res = await stmt.all<AuditRow>();
  return res.results ?? [];
}
