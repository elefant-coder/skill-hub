#!/usr/bin/env node
// ローカルsmoke（plan.md §11・出荷ゲート①）。
// wrangler dev をローカルで自前起動し、12項目すべてPASSでexit 0、1つでもFAILならexit 1。

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const DB_NAME = "skill-hub-db";
const PORT = 18787;
const INSPECTOR_PORT = 18788;
const BASE = `http://localhost:${PORT}`;
const DEV_LOG = path.join(os.tmpdir(), "skillhub-smoke-wrangler-dev.log");

const results = [];
function check(n, label, pass, detail) {
  results.push({ n, label, pass, detail });
  const mark = pass ? "PASS" : "FAIL";
  console.log(`[${mark}] ${n}. ${label}${detail && !pass ? ` — ${detail}` : ""}`);
  return pass;
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}
function generateToken() {
  return `shk_${crypto.randomBytes(20).toString("hex")}`;
}
function nowIso() {
  return new Date().toISOString();
}

function run(args) {
  return execFileSync("npx", ["wrangler", ...args], { cwd: ROOT, encoding: "utf8" });
}

function execSqlLocal(sql) {
  const file = path.join(os.tmpdir(), `skillhub-smoke-${crypto.randomUUID()}.sql`);
  fs.writeFileSync(file, sql, "utf8");
  try {
    return run(["d1", "execute", DB_NAME, "--local", `--file=${file}`]);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

async function waitForHealth(timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch {
      // まだ起動していない
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

function startDevServer() {
  const child = spawn(
    "npx",
    ["wrangler", "dev", "--port", String(PORT), "--inspector-port", String(INSPECTOR_PORT)],
    { cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const logStream = fs.createWriteStream(DEV_LOG);
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);
  return child;
}

function stopDevServer(child) {
  if (!child || child.killed) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // 既に終了している
    }
  }
}

// --- HTTP helper ---

async function call(method, urlPath, { token, body, headers, raw } = {}) {
  const h = Object.assign({}, headers || {});
  if (token) h["Authorization"] = `Bearer ${token}`;
  if (body !== undefined && !h["Content-Type"]) h["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: h,
    body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, text, json, raw: raw ? res : undefined };
}

function mcp(token, rpc, headers) {
  return call("POST", "/mcp", { token, body: rpc, headers });
}

// --- テスト本体 ---

function wipeLocalState() {
  fs.rmSync(path.join(ROOT, ".wrangler"), { recursive: true, force: true });
}

function setupFreshDb(adminName) {
  run(["d1", "migrations", "apply", DB_NAME, "--local"]);
  const id = crypto.randomUUID();
  const plain = generateToken();
  const hash = sha256Hex(plain);
  execSqlLocal(
    `INSERT INTO tokens (id, token_hash, prefix, name, role, groups_json, created_at, expires_at, revoked_at, last_used_at) VALUES ('${id}', '${hash}', '${plain.slice(0, 12)}', '${adminName}', 'admin', '["*"]', '${nowIso()}', NULL, NULL, NULL);`,
  );
  return { id, plain };
}

async function withDevServer(label, fn) {
  const devServer = startDevServer();
  try {
    const healthy = await waitForHealth(30000);
    if (!healthy) {
      console.log(fs.readFileSync(DEV_LOG, "utf8"));
      throw new Error(`wrangler dev did not become healthy (${label})`);
    }
    return await fn();
  } finally {
    stopDevServer(devServer);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function main() {
  // レート制限テスト(12)はin-memoryバケットを他の認証失敗テスト(6)と共有すると汚染し合うため、
  // 完全に別プロセス(別isolate=別メモリ)のwrangler devで先に単独実行して隔離する。
  // ローカルdevはmini flareがCF-Connecting-IPを固定注入しX-Forwarded-Forより優先するため、
  // ヘッダでのIP分離はローカルでは効かない（本番のCloudflareエッジでは実IPが変わるため問題にならない）。
  console.log("--- setup(phase A): migrations + bootstrap admin (rate limit専用) ---");
  wipeLocalState();
  setupFreshDb("smoke-admin-phaseA");
  await withDevServer("phase A", async () => {
    console.log("--- 12) rate limit ---");
    const rlFakeToken = `shk_${crypto.randomBytes(20).toString("hex")}`;
    const statuses = [];
    for (let i = 0; i < 11; i++) {
      const res = await call("GET", "/api/me", { token: rlFakeToken });
      statuses.push(res.status);
    }
    const first10AllUnauthorized = statuses.slice(0, 10).every((s) => s === 401);
    const eleventhIsRateLimited = statuses[10] === 429;
    check(12, "レート制限: 偽トークン11連打→429", first10AllUnauthorized && eleventhIsRateLimited, JSON.stringify({ statuses }));
  });

  console.log("\n--- setup(phase B): migrations + bootstrap admin (本編) ---");
  wipeLocalState();
  const { id: bootstrapId, plain: bootstrapPlain } = setupFreshDb("smoke-admin");

  await withDevServer("phase B", async () => {
    check(1, "migrations apply --local + bootstrap + wrangler dev起動", true, "");

    // 2) admin: スキル2本作成 + 添付1件、下書き1本
    console.log("--- 2) admin creates skills ---");
    const salesCreate = await call("POST", "/api/skills", {
      token: bootstrapPlain,
      body: {
        name: "skill-sales",
        display_name: "営業スキル",
        description: "営業向けのサンプルスキル",
        groups: ["sales"],
        content: "Sales skill content v1",
        published: true,
      },
    });
    const engCreate = await call("POST", "/api/skills", {
      token: bootstrapPlain,
      body: {
        name: "skill-eng",
        display_name: "エンジニアスキル",
        description: "エンジニア向けのサンプルスキル",
        groups: ["eng"],
        content: "Eng skill content v1",
        published: true,
      },
    });
    const draftCreate = await call("POST", "/api/skills", {
      token: bootstrapPlain,
      body: {
        name: "skill-draft",
        display_name: "下書きスキル",
        description: "まだ公開していないスキル",
        groups: ["sales"],
        content: "Draft content",
        published: false,
      },
    });
    const filesRes = await call("PUT", "/api/skills/skill-sales/files", {
      token: bootstrapPlain,
      body: [{ path: "references/info.md", content: "sales reference content" }],
    });
    check(
      2,
      "admin: スキル2本作成(groups sales/eng・published=1)+添付1件、下書き1本",
      salesCreate.status === 201 && engCreate.status === 201 && draftCreate.status === 201 && filesRes.status === 200,
      JSON.stringify({ sales: salesCreate.status, eng: engCreate.status, draft: draftCreate.status, files: filesRes.status }),
    );

    // 3) トークン発行
    console.log("--- 3) issue tokens ---");
    const memberSalesRes = await call("POST", "/api/tokens", {
      token: bootstrapPlain,
      body: { name: "member-sales", role: "member", groups: ["sales"], expires_days: 90 },
    });
    const memberEngRes = await call("POST", "/api/tokens", {
      token: bootstrapPlain,
      body: { name: "member-eng", role: "member", groups: ["eng"], expires_days: 90 },
    });
    const editorSalesRes = await call("POST", "/api/tokens", {
      token: bootstrapPlain,
      body: { name: "editor-sales", role: "editor", groups: ["sales"], expires_days: 90 },
    });
    const expiredMemberRes = await call("POST", "/api/tokens", {
      token: bootstrapPlain,
      body: { name: "expired-member", role: "member", groups: ["sales"], expires_days: 1 },
    });
    const throwawayRes = await call("POST", "/api/tokens", {
      token: bootstrapPlain,
      body: { name: "throwaway", role: "member", groups: ["*"], expires_days: 90 },
    });

    const memberSales = memberSalesRes.json?.token;
    const memberEng = memberEngRes.json?.token;
    const editorSales = editorSalesRes.json?.token;
    const expiredMember = expiredMemberRes.json?.token;
    const throwaway = throwawayRes.json?.token;
    const throwawayId = throwawayRes.json?.id;

    // 期限切れを直接過去日付に書き換える（発行APIは正の日数しか受け付けないため）
    if (expiredMemberRes.json?.id) {
      execSqlLocal(`UPDATE tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = '${expiredMemberRes.json.id}';`);
    }

    check(
      3,
      "トークン: member(sales)/member(eng)/editor(sales)/期限切れmember を発行",
      Boolean(memberSales && memberEng && editorSales && expiredMember && throwaway),
      JSON.stringify({
        memberSales: memberSalesRes.status,
        memberEng: memberEngRes.status,
        editorSales: editorSalesRes.status,
        expiredMember: expiredMemberRes.status,
        throwaway: throwawayRes.status,
      }),
    );

    // 4) MCP: initialize(3版) → initialized(202) → tools/list
    console.log("--- 4) MCP initialize / tools/list ---");
    const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
    let initOk = true;
    for (const v of versions) {
      const res = await mcp(bootstrapPlain, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v } });
      if (res.status !== 200 || res.json?.result?.protocolVersion !== v) initOk = false;
    }
    const initUnsupported = await mcp(bootstrapPlain, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    if (initUnsupported.json?.result?.protocolVersion !== "2025-06-18") initOk = false;

    const initializedNotif = await mcp(bootstrapPlain, { jsonrpc: "2.0", method: "notifications/initialized" });
    const notifOk = initializedNotif.status === 202 && initializedNotif.text === "";

    const toolsListRes = await mcp(memberSales, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = toolsListRes.json?.result?.tools ?? [];
    const toolNames = tools.map((t) => t.name);
    const toolsOk =
      toolsListRes.status === 200 &&
      tools.length === 3 &&
      toolNames.includes("skill_skill_sales") &&
      toolNames.includes("list_skills") &&
      toolNames.includes("read_skill_file") &&
      !toolNames.includes("skill_skill_eng") &&
      !toolNames.includes("skill_skill_draft");

    check(
      4,
      "MCP: initialize(3版とも)→initialized(202)→tools/list（member(sales)にsalesのみ+共通2ツール・下書き不可視）",
      initOk && notifOk && toolsOk,
      JSON.stringify({ initOk, notifOk, toolsOk, toolNames }),
    );

    // 5) tools/call本文一致 / read_skill_file一致 / 権限外-32602 / 未知メソッド-32601
    console.log("--- 5) tools/call ---");
    const callSales = await mcp(memberSales, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "skill_skill_sales", arguments: {} },
    });
    const callSalesText = callSales.json?.result?.content?.[0]?.text ?? "";
    const callSalesOk = callSales.status === 200 && callSalesText.includes("Sales skill content v1");

    const readFileRes = await mcp(memberSales, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "read_skill_file", arguments: { skill: "skill-sales", path: "references/info.md" } },
    });
    const readFileOk =
      readFileRes.status === 200 && readFileRes.json?.result?.content?.[0]?.text === "sales reference content";

    const forbiddenCall = await mcp(memberSales, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "skill_skill_eng", arguments: {} },
    });
    const forbiddenOk = forbiddenCall.status === 200 && forbiddenCall.json?.error?.code === -32602;

    const unknownMethod = await mcp(memberSales, { jsonrpc: "2.0", id: 6, method: "foo/bar" });
    const unknownOk = unknownMethod.status === 200 && unknownMethod.json?.error?.code === -32601;

    check(
      5,
      "tools/call本文一致 / read_skill_file一致 / 権限外スキルcallは-32602 / 未知メソッド-32601",
      callSalesOk && readFileOk && forbiddenOk && unknownOk,
      JSON.stringify({ callSalesOk, readFileOk, forbiddenOk, unknownOk }),
    );

    // 6) 認証系
    console.log("--- 6) auth failures ---");
    const noAuth = await mcp(undefined, { jsonrpc: "2.0", id: 7, method: "ping" }, { "X-Forwarded-For": "203.0.113.10" });
    const noAuthOk = noAuth.status === 401 && Boolean(noAuth.headers.get("WWW-Authenticate"));

    const fakeToken = `shk_${crypto.randomBytes(20).toString("hex")}`;
    const fakeAuth = await mcp(fakeToken, { jsonrpc: "2.0", id: 8, method: "ping" }, { "X-Forwarded-For": "203.0.113.10" });
    const fakeAuthOk = fakeAuth.status === 401;

    await call("POST", `/api/tokens/${throwawayId}/revoke`, { token: bootstrapPlain });
    const revokedAuth = await mcp(throwaway, { jsonrpc: "2.0", id: 9, method: "ping" }, { "X-Forwarded-For": "203.0.113.10" });
    const revokedAuthOk = revokedAuth.status === 401;

    const expiredAuth = await mcp(expiredMember, { jsonrpc: "2.0", id: 10, method: "ping" }, { "X-Forwarded-For": "203.0.113.10" });
    const expiredAuthOk = expiredAuth.status === 401;

    const originMismatch = await mcp(bootstrapPlain, { jsonrpc: "2.0", id: 11, method: "ping" }, { Origin: "https://evil.example.test" });
    const originOk = originMismatch.status === 403;

    check(
      6,
      "認証なし401+WWW-Authenticate / 偽トークン401 / 失効401 / 期限切れ401 / Origin不一致403",
      noAuthOk && fakeAuthOk && revokedAuthOk && expiredAuthOk && originOk,
      JSON.stringify({ noAuthOk, fakeAuthOk, revokedAuthOk, expiredAuthOk, originOk }),
    );

    // 7) 権限マトリクス + 楽観ロック
    console.log("--- 7) permission matrix + optimistic lock ---");
    const memberCreateAttempt = await call("POST", "/api/skills", {
      token: memberSales,
      body: { name: "should-fail", display_name: "x", description: "x", groups: ["sales"], content: "x" },
    });
    const memberForbiddenOk = memberCreateAttempt.status === 403;

    const editorUpdatesEng = await call("PUT", "/api/skills/skill-eng", {
      token: editorSales,
      body: { display_name: "エンジニアスキル改", description: "改", groups: ["eng"], content: "x", expected_version: 1, published: true },
    });
    const editorEngForbiddenOk = editorUpdatesEng.status === 403;

    const editorUpdatesSalesV1 = await call("PUT", "/api/skills/skill-sales", {
      token: editorSales,
      body: {
        display_name: "営業スキル",
        description: "営業向けのサンプルスキル",
        groups: ["sales"],
        content: "Sales skill content v2 (editor update)",
        expected_version: 1,
        published: true,
      },
    });
    const editorUpdateOk = editorUpdatesSalesV1.status === 200 && editorUpdatesSalesV1.json?.skill?.version === 2;

    const staleUpdate = await call("PUT", "/api/skills/skill-sales", {
      token: editorSales,
      body: {
        display_name: "営業スキル",
        description: "営業向けのサンプルスキル",
        groups: ["sales"],
        content: "stale write",
        expected_version: 1,
        published: true,
      },
    });
    const staleConflictOk = staleUpdate.status === 409;

    check(
      7,
      "member POST 403 / editor(sales)がengスキル更新403・salesスキル更新200(version+1) / expected_version不一致409",
      memberForbiddenOk && editorEngForbiddenOk && editorUpdateOk && staleConflictOk,
      JSON.stringify({ memberForbiddenOk, editorEngForbiddenOk, editorUpdateOk, staleConflictOk }),
    );

    // 8) 招待の原子性
    console.log("--- 8) invite atomic claim ---");
    const inviteRes = await call("POST", "/api/invites", {
      token: bootstrapPlain,
      body: { name: "invite-test", groups: ["sales"], expires_hours: 72 },
    });
    const inviteCode = inviteRes.json?.code;

    const getOnJoin = await call("GET", `/api/invites/${inviteCode}/claim`);
    const getNotClaimedRoute = getOnJoin.status !== 200;

    const beforeClaimList = await call("GET", "/api/invites", { token: bootstrapPlain });
    const beforeEntry = beforeClaimList.json?.invites?.find((i) => i.code === inviteCode);
    const notClaimedYet = beforeEntry && beforeEntry.claimed_at === null;

    const claimRes = await call("POST", `/api/invites/${inviteCode}/claim`);
    const claimOk = claimRes.status === 200 && Boolean(claimRes.json?.token) && Boolean(claimRes.json?.connect_command);

    let claimedTokenWorks = false;
    if (claimRes.json?.token) {
      const pingRes = await mcp(claimRes.json.token, { jsonrpc: "2.0", id: 12, method: "tools/list" });
      const claimedTools = pingRes.json?.result?.tools?.map((t) => t.name) ?? [];
      claimedTokenWorks = pingRes.status === 200 && claimedTools.includes("skill_skill_sales");
    }

    const reclaimRes = await call("POST", `/api/invites/${inviteCode}/claim`);
    const reclaimOk = reclaimRes.status === 410;

    // 並行claim×6は成功1つだけ（同一ミリ秒衝突を起こしやすくするため多重化。
    // 真の保証はdb.tsのUPDATE...RETURNING勝者判定＝行遷移の直列化にある）
    const inviteRes2 = await call("POST", "/api/invites", {
      token: bootstrapPlain,
      body: { name: "invite-concurrent", groups: ["sales"], expires_hours: 72 },
    });
    const inviteCode2 = inviteRes2.json?.code;
    const concurrent = await Promise.all(
      Array.from({ length: 6 }, () => call("POST", `/api/invites/${inviteCode2}/claim`)),
    );
    const successCount = concurrent.filter((r) => r.status === 200).length;
    const failCount = concurrent.filter((r) => r.status === 410).length;
    const concurrentOk = successCount === 1 && failCount === 5;

    check(
      8,
      "招待: GETでclaimされない→POST claim成功→新トークン動作→並行claim×6は成功1つだけ→再claim 410",
      getNotClaimedRoute && notClaimedYet && claimOk && claimedTokenWorks && reclaimOk && concurrentOk,
      JSON.stringify({ getNotClaimedRoute, notClaimedYet, claimOk, claimedTokenWorks, reclaimOk, concurrentOk, successCount, failCount }),
    );

    // 9) rollback
    console.log("--- 9) rollback ---");
    const currentSales = await call("GET", "/api/skills/skill-sales", { token: bootstrapPlain });
    const v2 = currentSales.json?.skill?.version; // 2 (editorの更新後)
    const v2Content = currentSales.json?.skill?.content;

    const adminUpdateV3 = await call("PUT", "/api/skills/skill-sales", {
      token: bootstrapPlain,
      body: {
        display_name: "営業スキル",
        description: "営業向けのサンプルスキル",
        groups: ["sales"],
        content: "Sales skill content v3 (admin update)",
        expected_version: v2,
        published: true,
      },
    });
    const v3Ok = adminUpdateV3.status === 200 && adminUpdateV3.json?.skill?.version === v2 + 1;

    const rollbackRes = await call("POST", "/api/skills/skill-sales/rollback", {
      token: bootstrapPlain,
      body: { to_version: v2 },
    });
    const rollbackOk = rollbackRes.status === 200 && rollbackRes.json?.skill?.content === v2Content;

    check(9, "rollback: 更新→rollback→本文が旧版に一致", v3Ok && rollbackOk, JSON.stringify({ v3Ok, rollbackOk, v2, v2Content: v2Content?.slice(0, 40) }));

    // 10) 最後のadmin保護
    console.log("--- 10) last admin protection ---");
    const revokeLastAdmin = await call("POST", `/api/tokens/${bootstrapId}/revoke`, { token: bootstrapPlain });
    check(10, "admin失効保護: 最後のadmin revoke→400", revokeLastAdmin.status === 400, `status=${revokeLastAdmin.status}`);

    // 11) トークン一覧に平文なし / 監査ログ
    console.log("--- 11) tokens no plaintext / audit ---");
    const tokensListRes = await call("GET", "/api/tokens", { token: bootstrapPlain });
    const tokensText = tokensListRes.text;
    const knownPlains = [bootstrapPlain, memberSales, memberEng, editorSales, expiredMember, throwaway].filter(Boolean);
    const noPlaintext = knownPlains.every((p) => !tokensText.includes(p)) && !tokensText.includes("token_hash");

    const auditRes = await call("GET", "/api/audit?limit=500", { token: bootstrapPlain });
    const auditActions = new Set((auditRes.json?.items ?? []).map((i) => i.action));
    const auditOk =
      auditActions.has("tools/call") &&
      auditActions.has("token.issue") &&
      auditActions.has("auth.fail") &&
      auditActions.has("authz.deny");

    check(
      11,
      "GET /api/tokens に平文/ハッシュ不在 / audit_logにtools/call・token.issue・auth.fail・authz.denyが記録",
      noPlaintext && auditOk,
      JSON.stringify({ noPlaintext, auditOk, auditActions: [...auditActions] }),
    );
  });

  const failed = results.filter((r) => !r.pass);
  console.log("\n=== smoke結果 ===");
  console.log(`PASS: ${results.length - failed.length} / ${results.length}`);
  if (failed.length) {
    console.log("FAILした項目:");
    failed.forEach((f) => console.log(`  ${f.n}. ${f.label} — ${f.detail}`));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("smoke実行中に例外が発生しました:", err);
  process.exit(1);
});
