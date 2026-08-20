// REST API（/api/*・Bearer必須。claimとhealthのみ非認証。plan.md §7）

import { Hono, type Context } from "hono";
import { audit } from "./audit";
import { authenticateRequest, generateInviteCode, generateToken, getClientIp, isOriginAllowed, sha256Hex } from "./auth";
import {
  claimInviteAtomic,
  countActiveAdmins,
  deleteInvite,
  deleteSkill,
  getInvite,
  getSkillByName,
  getSkillFiles,
  getSkillVersion,
  getTokenById,
  insertInvite,
  insertSkill,
  insertToken,
  listAllSkills,
  listAudit,
  listInvites,
  listSkillVersions,
  listTokens,
  replaceSkillFiles,
  revokeToken,
  rollbackSkill,
  updateSkillWithVersionBump,
} from "./db";
import { checkAuthFailRate, checkClaimRate, checkTokenRate } from "./ratelimit";
import type { Env, InviteRow, Role, SkillFileRow, SkillRow, TokenRow } from "./types";
import {
  MAX_CONTENT_BYTES,
  MAX_FILES,
  MAX_FILE_BYTES,
  ROLES,
  byteLength,
  groupsOverlap,
  groupsSubset,
  isValidGroups,
  isValidPath,
  isValidSlug,
  isoPlusDays,
  isoPlusHours,
  nowIso,
  parseGroups,
} from "./types";

export const apiApp = new Hono<{ Bindings: Env }>();

apiApp.use("*", async (c, next) => {
  if (!isOriginAllowed(c.req.raw)) {
    return c.json({ error: "Origin not allowed" }, 403);
  }
  await next();
});

type AuthOutcome = { ok: true; token: TokenRow } | { ok: false; response: Response };

async function requireAuth(c: Context<{ Bindings: Env }>, allowedRoles?: Role[]): Promise<AuthOutcome> {
  const ip = getClientIp(c.req.raw);
  const result = await authenticateRequest(c.env, c.req.raw);
  if (!result.ok) {
    await audit(c.env, { token_id: null, actor: "anonymous", action: "auth.fail", outcome: "fail", target: c.req.path, ip });
    const within = checkAuthFailRate(ip);
    if (!within) return { ok: false, response: c.json({ error: "Too Many Requests" }, 429) };
    const res = c.json({ error: "Unauthorized" }, 401);
    res.headers.set("WWW-Authenticate", 'Bearer realm="skill-hub"');
    return { ok: false, response: res };
  }
  if (!checkTokenRate(result.token.id)) {
    return { ok: false, response: c.json({ error: "Too Many Requests" }, 429) };
  }
  if (allowedRoles && !allowedRoles.includes(result.token.role)) {
    await audit(c.env, {
      token_id: result.token.id,
      actor: result.token.name,
      action: "authz.deny",
      outcome: "deny",
      target: c.req.path,
      ip,
    });
    return { ok: false, response: c.json({ error: "Forbidden" }, 403) };
  }
  return { ok: true, token: result.token };
}

function isSkillVisible(skill: SkillRow, token: TokenRow): boolean {
  if (token.role === "admin") return true;
  const tokenGroups = parseGroups(token.groups_json);
  const skillGroups = parseGroups(skill.groups_json);
  if (skill.published === 1) return groupsOverlap(skillGroups, tokenGroups);
  if (token.role === "editor") return groupsSubset(skillGroups, tokenGroups);
  return false;
}

/** editorは対象skillのgroups⊆自groups の時のみ管理可（作成/更新で新groupsに移す場合はtargetGroupsも判定）。adminは常に可。 */
function canManageSkill(skill: SkillRow | null, token: TokenRow, targetGroups?: string[]): boolean {
  if (token.role === "admin") return true;
  if (token.role !== "editor") return false;
  const tokenGroups = parseGroups(token.groups_json);
  if (skill && !groupsSubset(parseGroups(skill.groups_json), tokenGroups)) return false;
  if (targetGroups && !groupsSubset(targetGroups, tokenGroups)) return false;
  return true;
}

function toSkillMeta(s: SkillRow) {
  return {
    name: s.name,
    display_name: s.display_name,
    description: s.description,
    groups: parseGroups(s.groups_json),
    version: s.version,
    published: s.published === 1,
    updated_at: s.updated_at,
    updated_by: s.updated_by,
  };
}

function toSkillFull(s: SkillRow, files: SkillFileRow[]) {
  return { ...toSkillMeta(s), content: s.content, files: files.map((f) => ({ path: f.path, content: f.content })) };
}

function originOf(c: Context<{ Bindings: Env }>): string {
  const url = new URL(c.req.url);
  return `${url.protocol}//${url.host}`;
}

// --- health / me ---

apiApp.get("/health", (c) => c.json({ ok: true }));

apiApp.get("/me", async (c) => {
  const auth = await requireAuth(c);
  if (!auth.ok) return auth.response;
  const t = auth.token;
  return c.json({
    name: t.name,
    role: t.role,
    groups: parseGroups(t.groups_json),
    prefix: t.prefix,
    expires_at: t.expires_at,
  });
});

// --- skills ---

apiApp.get("/skills", async (c) => {
  const auth = await requireAuth(c);
  if (!auth.ok) return auth.response;
  const all = await listAllSkills(c.env.DB);
  const visible = all.filter((s) => isSkillVisible(s, auth.token));
  return c.json({ skills: visible.map(toSkillMeta) });
});

apiApp.get("/skills/:name", async (c) => {
  const auth = await requireAuth(c);
  if (!auth.ok) return auth.response;
  const skill = await getSkillByName(c.env.DB, c.req.param("name"));
  if (!skill || !isSkillVisible(skill, auth.token)) return c.json({ error: "Not Found" }, 404);
  const files = await getSkillFiles(c.env.DB, skill.id);
  return c.json({ skill: toSkillFull(skill, files) });
});

apiApp.post("/skills", async (c) => {
  const auth = await requireAuth(c, ["admin", "editor"]);
  if (!auth.ok) return auth.response;
  const token = auth.token;
  const ip = getClientIp(c.req.raw);

  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "Invalid body" }, 400);
  const { name, display_name, description, groups, content, published } = body as Record<string, unknown>;

  if (!isValidSlug(name)) return c.json({ error: "Invalid name" }, 400);
  if (typeof display_name !== "string" || display_name.length === 0 || display_name.length > 200)
    return c.json({ error: "Invalid display_name" }, 400);
  if (typeof description !== "string" || description.length === 0 || description.length > 2000)
    return c.json({ error: "Invalid description" }, 400);
  if (!isValidGroups(groups)) return c.json({ error: "Invalid groups" }, 400);
  if (typeof content !== "string" || content.length === 0 || byteLength(content) > MAX_CONTENT_BYTES)
    return c.json({ error: "Invalid content" }, 400);

  const existing = await getSkillByName(c.env.DB, name);
  if (existing) return c.json({ error: "Already exists" }, 409);

  if (!canManageSkill(null, token, groups)) {
    await audit(c.env, { token_id: token.id, actor: token.name, action: "authz.deny", outcome: "deny", target: name, ip });
    return c.json({ error: "Forbidden" }, 403);
  }

  const row: SkillRow = {
    id: crypto.randomUUID(),
    name,
    display_name,
    description,
    groups_json: JSON.stringify(groups),
    content,
    version: 1,
    published: published ? 1 : 0,
    updated_at: nowIso(),
    updated_by_token_id: token.id,
    updated_by: token.name,
  };
  await insertSkill(c.env.DB, row);
  await audit(c.env, { token_id: token.id, actor: token.name, action: "skill.create", outcome: "ok", target: name, ip });
  return c.json({ skill: toSkillFull(row, []) }, 201);
});

apiApp.put("/skills/:name", async (c) => {
  const auth = await requireAuth(c, ["admin", "editor"]);
  if (!auth.ok) return auth.response;
  const token = auth.token;
  const ip = getClientIp(c.req.raw);
  const name = c.req.param("name");

  const current = await getSkillByName(c.env.DB, name);
  if (!current) return c.json({ error: "Not Found" }, 404);
  if (!canManageSkill(current, token)) return c.json({ error: "Forbidden" }, 403);

  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "Invalid body" }, 400);
  const { display_name, description, groups, content, expected_version, published } = body as Record<string, unknown>;

  if (typeof expected_version !== "number") return c.json({ error: "expected_version required" }, 400);
  if (typeof display_name !== "string" || display_name.length === 0 || display_name.length > 200)
    return c.json({ error: "Invalid display_name" }, 400);
  if (typeof description !== "string" || description.length === 0 || description.length > 2000)
    return c.json({ error: "Invalid description" }, 400);
  if (!isValidGroups(groups)) return c.json({ error: "Invalid groups" }, 400);
  if (typeof content !== "string" || content.length === 0 || byteLength(content) > MAX_CONTENT_BYTES)
    return c.json({ error: "Invalid content" }, 400);
  if (!canManageSkill(current, token, groups)) {
    await audit(c.env, { token_id: token.id, actor: token.name, action: "authz.deny", outcome: "deny", target: name, ip });
    return c.json({ error: "Forbidden" }, 403);
  }
  if (current.version !== expected_version) {
    return c.json({ error: "Version conflict", current_version: current.version }, 409);
  }

  const files = await getSkillFiles(c.env.DB, current.id);
  const result = await updateSkillWithVersionBump(
    c.env.DB,
    current,
    files,
    expected_version,
    { display_name, description, groups_json: JSON.stringify(groups), content, published: published ? 1 : 0 },
    token.id,
    token.name,
  );
  if (!result.ok) return c.json({ error: "Version conflict", current_version: current.version }, 409);

  await audit(c.env, { token_id: token.id, actor: token.name, action: "skill.update", outcome: "ok", target: name, ip });
  const wasPublished = current.published === 1;
  const nowPublished = !!published;
  if (wasPublished !== nowPublished) {
    await audit(c.env, {
      token_id: token.id,
      actor: token.name,
      action: "skill.publish",
      outcome: "ok",
      target: name,
      detail: nowPublished ? "on" : "off",
      ip,
    });
  }

  const updated = await getSkillByName(c.env.DB, name);
  const updatedFiles = await getSkillFiles(c.env.DB, updated!.id);
  return c.json({ skill: toSkillFull(updated!, updatedFiles) });
});

apiApp.post("/skills/:name/rollback", async (c) => {
  const auth = await requireAuth(c, ["admin", "editor"]);
  if (!auth.ok) return auth.response;
  const token = auth.token;
  const ip = getClientIp(c.req.raw);
  const name = c.req.param("name");

  const current = await getSkillByName(c.env.DB, name);
  if (!current) return c.json({ error: "Not Found" }, 404);
  if (!canManageSkill(current, token)) return c.json({ error: "Forbidden" }, 403);

  const body = await c.req.json().catch(() => null);
  const toVersion = body && typeof body === "object" ? (body as Record<string, unknown>).to_version : undefined;
  if (typeof toVersion !== "number") return c.json({ error: "to_version required" }, 400);

  const target = await getSkillVersion(c.env.DB, current.id, toVersion);
  if (!target) return c.json({ error: "Version not found" }, 404);

  const files = await getSkillFiles(c.env.DB, current.id);
  await rollbackSkill(c.env.DB, current, files, target, token.id, token.name);
  await audit(c.env, {
    token_id: token.id,
    actor: token.name,
    action: "skill.rollback",
    outcome: "ok",
    target: name,
    detail: `to v${toVersion}`,
    ip,
  });

  const updated = await getSkillByName(c.env.DB, name);
  const updatedFiles = await getSkillFiles(c.env.DB, updated!.id);
  return c.json({ skill: toSkillFull(updated!, updatedFiles) });
});

apiApp.delete("/skills/:name", async (c) => {
  const auth = await requireAuth(c, ["admin", "editor"]);
  if (!auth.ok) return auth.response;
  const token = auth.token;
  const ip = getClientIp(c.req.raw);
  const name = c.req.param("name");

  const current = await getSkillByName(c.env.DB, name);
  if (!current) return c.json({ error: "Not Found" }, 404);
  if (!canManageSkill(current, token)) return c.json({ error: "Forbidden" }, 403);

  const files = await getSkillFiles(c.env.DB, current.id);
  await deleteSkill(c.env.DB, current, files, token.name);
  await audit(c.env, { token_id: token.id, actor: token.name, action: "skill.delete", outcome: "ok", target: name, ip });
  return c.json({ ok: true });
});

apiApp.put("/skills/:name/files", async (c) => {
  const auth = await requireAuth(c, ["admin", "editor"]);
  if (!auth.ok) return auth.response;
  const token = auth.token;
  const ip = getClientIp(c.req.raw);
  const name = c.req.param("name");

  const current = await getSkillByName(c.env.DB, name);
  if (!current) return c.json({ error: "Not Found" }, 404);
  if (!canManageSkill(current, token)) return c.json({ error: "Forbidden" }, 403);

  const body = await c.req.json().catch(() => null);
  if (!Array.isArray(body)) return c.json({ error: "Invalid body" }, 400);
  if (body.length > MAX_FILES) return c.json({ error: "Too many files" }, 400);

  const files: { path: string; content: string }[] = [];
  const seen = new Set<string>();
  for (const f of body) {
    if (!f || typeof f !== "object") return c.json({ error: "Invalid file entry" }, 400);
    const { path, content } = f as Record<string, unknown>;
    if (!isValidPath(path)) return c.json({ error: `Invalid path: ${String(path)}` }, 400);
    if (typeof content !== "string" || byteLength(content) > MAX_FILE_BYTES)
      return c.json({ error: `Invalid content for ${String(path)}` }, 400);
    if (seen.has(path)) return c.json({ error: `Duplicate path: ${path}` }, 400);
    seen.add(path);
    files.push({ path, content });
  }

  await replaceSkillFiles(c.env.DB, current.id, files);
  await audit(c.env, {
    token_id: token.id,
    actor: token.name,
    action: "skill.update",
    outcome: "ok",
    target: name,
    detail: "files replaced",
    ip,
  });
  return c.json({ files });
});

apiApp.get("/skills/:name/versions", async (c) => {
  const auth = await requireAuth(c, ["admin", "editor"]);
  if (!auth.ok) return auth.response;
  const token = auth.token;
  const current = await getSkillByName(c.env.DB, c.req.param("name"));
  if (!current) return c.json({ error: "Not Found" }, 404);
  if (!canManageSkill(current, token)) return c.json({ error: "Forbidden" }, 403);

  const versions = await listSkillVersions(c.env.DB, current.id);
  return c.json({
    versions: versions.map((v) => ({
      version: v.version,
      display_name: v.display_name,
      description: v.description,
      groups: parseGroups(v.groups_json),
      saved_at: v.saved_at,
      saved_by: v.saved_by,
    })),
  });
});

// --- tokens (admin) ---

apiApp.get("/tokens", async (c) => {
  const auth = await requireAuth(c, ["admin"]);
  if (!auth.ok) return auth.response;
  const tokens = await listTokens(c.env.DB);
  return c.json({
    tokens: tokens.map((t) => ({
      id: t.id,
      prefix: t.prefix,
      name: t.name,
      role: t.role,
      groups: parseGroups(t.groups_json),
      created_at: t.created_at,
      expires_at: t.expires_at,
      revoked_at: t.revoked_at,
      last_used_at: t.last_used_at,
    })),
  });
});

function computeExpiry(role: Role, expiresDays: unknown): string | null {
  if (expiresDays === null) return null;
  if (typeof expiresDays === "number") {
    if (!Number.isFinite(expiresDays) || expiresDays <= 0) throw new Error("invalid expires_days");
    return isoPlusDays(expiresDays);
  }
  return role === "member" ? isoPlusDays(90) : null;
}

apiApp.post("/tokens", async (c) => {
  const auth = await requireAuth(c, ["admin"]);
  if (!auth.ok) return auth.response;
  const admin = auth.token;
  const ip = getClientIp(c.req.raw);

  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "Invalid body" }, 400);
  const { name, role, groups, expires_days } = body as Record<string, unknown>;

  if (typeof name !== "string" || name.length === 0 || name.length > 100) return c.json({ error: "Invalid name" }, 400);
  if (typeof role !== "string" || !ROLES.includes(role as Role)) return c.json({ error: "Invalid role" }, 400);
  if (!isValidGroups(groups)) return c.json({ error: "Invalid groups" }, 400);

  let expiresAt: string | null;
  try {
    expiresAt = computeExpiry(role as Role, expires_days);
  } catch {
    return c.json({ error: "Invalid expires_days" }, 400);
  }

  const plain = generateToken();
  const hash = await sha256Hex(plain);
  const row: TokenRow = {
    id: crypto.randomUUID(),
    token_hash: hash,
    prefix: plain.slice(0, 12),
    name,
    role: role as Role,
    groups_json: JSON.stringify(groups),
    created_at: nowIso(),
    expires_at: expiresAt,
    revoked_at: null,
    last_used_at: null,
  };
  await insertToken(c.env.DB, row);
  await audit(c.env, { token_id: row.id, actor: admin.name, action: "token.issue", outcome: "ok", target: row.id, detail: `role=${role}`, ip });

  return c.json({ id: row.id, token: plain, prefix: row.prefix, name, role, groups, expires_at: expiresAt }, 201);
});

apiApp.post("/tokens/:id/revoke", async (c) => {
  const auth = await requireAuth(c, ["admin"]);
  if (!auth.ok) return auth.response;
  const admin = auth.token;
  const ip = getClientIp(c.req.raw);
  const id = c.req.param("id");

  const target = await getTokenById(c.env.DB, id);
  if (!target) return c.json({ error: "Not Found" }, 404);
  if (target.role === "admin" && !target.revoked_at) {
    const remaining = await countActiveAdmins(c.env.DB, id);
    if (remaining < 1) return c.json({ error: "Cannot revoke the last active admin" }, 400);
  }
  await revokeToken(c.env.DB, id);
  await audit(c.env, { token_id: admin.id, actor: admin.name, action: "token.revoke", outcome: "ok", target: id, ip });
  return c.json({ ok: true });
});

// --- invites (admin issues / non-auth claims) ---

apiApp.get("/invites", async (c) => {
  const auth = await requireAuth(c, ["admin"]);
  if (!auth.ok) return auth.response;
  const invites = await listInvites(c.env.DB);
  return c.json({
    invites: invites.map((i) => ({
      code: i.code,
      name: i.name,
      groups: parseGroups(i.groups_json),
      expires_at: i.expires_at,
      claimed_at: i.claimed_at,
      created_by: i.created_by,
      created_at: i.created_at,
    })),
  });
});

apiApp.post("/invites", async (c) => {
  const auth = await requireAuth(c, ["admin"]);
  if (!auth.ok) return auth.response;
  const admin = auth.token;
  const ip = getClientIp(c.req.raw);

  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "Invalid body" }, 400);
  const { name, groups, expires_hours } = body as Record<string, unknown>;
  if (typeof name !== "string" || name.length === 0 || name.length > 100) return c.json({ error: "Invalid name" }, 400);
  if (!isValidGroups(groups)) return c.json({ error: "Invalid groups" }, 400);

  let hours = 72;
  if (expires_hours !== undefined) {
    if (typeof expires_hours !== "number" || !Number.isFinite(expires_hours) || expires_hours <= 0)
      return c.json({ error: "Invalid expires_hours" }, 400);
    hours = expires_hours;
  }

  const code = generateInviteCode();
  const row: InviteRow = {
    code,
    name,
    role: "member",
    groups_json: JSON.stringify(groups),
    expires_at: isoPlusHours(hours),
    claimed_at: null,
    created_by: admin.name,
    created_at: nowIso(),
  };
  await insertInvite(c.env.DB, row);
  await audit(c.env, { token_id: admin.id, actor: admin.name, action: "invite.create", outcome: "ok", target: code, ip });

  return c.json({ code, url: `${originOf(c)}/join?code=${code}`, expires_at: row.expires_at }, 201);
});

apiApp.delete("/invites/:code", async (c) => {
  const auth = await requireAuth(c, ["admin"]);
  if (!auth.ok) return auth.response;
  const admin = auth.token;
  const ip = getClientIp(c.req.raw);
  const code = c.req.param("code");
  await deleteInvite(c.env.DB, code);
  await audit(c.env, { token_id: admin.id, actor: admin.name, action: "invite.delete", outcome: "ok", target: code, ip });
  return c.json({ ok: true });
});

apiApp.post("/invites/:code/claim", async (c) => {
  const ip = getClientIp(c.req.raw);
  const within = checkClaimRate(ip);
  if (!within) return c.json({ error: "Too Many Requests" }, 429);

  const code = c.req.param("code");
  if (!/^[0-9a-f]{32}$/.test(code)) return c.json({ error: "Invalid or expired invite" }, 410);

  const ts = nowIso();
  const newTokenId = crypto.randomUUID();
  const plain = generateToken();
  const hash = await sha256Hex(plain);
  const prefix = plain.slice(0, 12);
  const expiresAt = isoPlusDays(90);

  const { tokenInserted } = await claimInviteAtomic(c.env.DB, code, ts, newTokenId, hash, prefix, expiresAt, ip);
  if (!tokenInserted) {
    return c.json({ error: "Invalid or expired invite" }, 410);
  }

  const invite = await getInvite(c.env.DB, code);
  return c.json({
    token: plain,
    name: invite?.name ?? "",
    groups: invite ? parseGroups(invite.groups_json) : [],
    expires_at: expiresAt,
    connect_command: `claude mcp add --transport http --scope user skillhub ${originOf(c)}/mcp --header "Authorization: Bearer ${plain}"`,
  });
});

// --- audit (admin) ---

apiApp.get("/audit", async (c) => {
  const auth = await requireAuth(c, ["admin"]);
  if (!auth.ok) return auth.response;
  const beforeIdRaw = c.req.query("before_id");
  let limit = parseInt(c.req.query("limit") || "100", 10);
  if (!Number.isFinite(limit) || limit <= 0) limit = 100;
  if (limit > 500) limit = 500;
  const beforeId = beforeIdRaw ? parseInt(beforeIdRaw, 10) : undefined;
  const items = await listAudit(c.env.DB, beforeId !== undefined && Number.isFinite(beforeId) ? beforeId : undefined, limit);
  return c.json({ items });
});
