#!/usr/bin/env node
// Skill Hub セットアップ（plan.md §10）。冪等・状態確認型。
// 前提: `npx wrangler login` 済み。複数アカウントは CLOUDFLARE_ACCOUNT_ID で指定。

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.jsonc");
const DB_NAME = "skill-hub-db";
const SEED = process.argv.includes("--seed");

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : null;
}
const ADMIN_NAME_ARG = argValue("--admin-name");

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`使い方: node scripts/setup.mjs [オプション]

オプション:
  --seed                サンプルスキル3本を投入する
  --admin-name <名前>   初期adminの表示名（省略時: 対話で質問。非対話環境では「管理者」）
  --help                このヘルプを表示して終了する

前提: npx wrangler login 済み（非対話環境では CLOUDFLARE_API_TOKEN と CLOUDFLARE_ACCOUNT_ID を設定）`);
  process.exit(0);
}

function log(msg) {
  console.log(msg);
}

function run(args, opts = {}) {
  return execFileSync("npx", ["wrangler", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: opts.silent ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "inherit"],
    env: { ...process.env, CI: "1" },
  });
}

function runJson(args) {
  const out = run(args, { silent: true });
  return JSON.parse(out);
}

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a); }));
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function generateToken() {
  return `shk_${crypto.randomBytes(20).toString("hex")}`;
}

function execSqlRemote(sql) {
  const file = path.join(os.tmpdir(), `skillhub-setup-${Date.now()}.sql`);
  fs.writeFileSync(file, sql, "utf8");
  try {
    run(["d1", "execute", DB_NAME, "--remote", `--file=${file}`], { silent: true });
  } finally {
    fs.rmSync(file, { force: true });
  }
}

function step(n, title) {
  log(`\n[${n}] ${title}`);
}

async function main() {
  log("Skill Hub セットアップを開始します。");

  // 1) preflight
  step(1, "Cloudflareログイン確認");
  try {
    run(["whoami"], { silent: true });
    log("  OK: ログイン済みです。");
  } catch {
    log("  未ログインです。次を実行してから再実行してください:\n\n    npx wrangler login\n");
    process.exit(1);
  }

  // 2) D1データベース
  step(2, "D1データベースの確認/作成");
  let dbId;
  const listed = runJson(["d1", "list", "--json"]);
  const existing = Array.isArray(listed) ? listed.find((d) => d.name === DB_NAME) : null;
  if (existing) {
    dbId = existing.uuid;
    log(`  既存のDBを使用します: ${DB_NAME} (${dbId})`);
  } else {
    log(`  ${DB_NAME} が無いため作成します…`);
    run(["d1", "create", DB_NAME]);
    const relisted = runJson(["d1", "list", "--json"]);
    const created = relisted.find((d) => d.name === DB_NAME);
    if (!created) throw new Error("D1作成後にIDを取得できませんでした。`wrangler d1 list` を確認してください。");
    dbId = created.uuid;
    log(`  作成しました: ${dbId}`);
  }

  const cfg = fs.readFileSync(WRANGLER_CONFIG, "utf8");
  if (!cfg.includes(dbId)) {
    const updated = cfg.replace(/"database_id"\s*:\s*"[^"]*"/, `"database_id": "${dbId}"`);
    fs.writeFileSync(WRANGLER_CONFIG, updated, "utf8");
    log("  wrangler.jsonc の database_id を書き換えました。");
  } else {
    log("  wrangler.jsonc の database_id は既に正しい値です。");
  }

  // 3) migrations
  step(3, "マイグレーション適用（未適用分のみ）");
  run(["d1", "migrations", "apply", DB_NAME, "--remote"]);

  // 4) deploy
  step(4, "デプロイ");
  const deployOut = run(["deploy"], { silent: true });
  console.log(deployOut);
  const urlMatch = deployOut.match(/https:\/\/[^\s]+\.workers\.dev/);
  const url = urlMatch ? urlMatch[0] : "(deployログのURLを確認してください)";
  log(`  URL: ${url}`);

  // 5) bootstrap admin（有効adminが0の場合のみ）
  step(5, "初期adminトークンの確認/発行");
  const countRes = runJson([
    "d1",
    "execute",
    DB_NAME,
    "--remote",
    "--json",
    "--command",
    "SELECT COUNT(*) as c FROM tokens WHERE role='admin' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > datetime('now'))",
  ]);
  const activeAdmins = countRes?.[0]?.results?.[0]?.c ?? 0;

  let adminPlain = null;
  if (activeAdmins > 0) {
    log(`  既に有効なadminが ${activeAdmins} 件あるためスキップします。`);
  } else {
    adminPlain = generateToken();
    const hash = sha256Hex(adminPlain);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    // 非対話環境（Claude Code自走・CI）ではプロンプトで止まらないようフラグ/既定値を使う
    const adminName =
      ADMIN_NAME_ARG ||
      (process.stdin.isTTY ? (await ask("  初期adminの表示名を入力してください（例: 管理者）: ")) || "管理者" : "管理者");
    const sql = `INSERT INTO tokens (id, token_hash, prefix, name, role, groups_json, created_at, expires_at, revoked_at, last_used_at) VALUES ('${id}', '${hash}', '${adminPlain.slice(0, 12)}', '${adminName.replace(/'/g, "''")}', 'admin', '["*"]', '${now}', NULL, NULL, NULL);`;
    execSqlRemote(sql);
    log("  初期adminトークンを発行しました（このターミナルにしか表示されません）:");
    log(`\n    ${adminPlain}\n`);
  }

  // 6) seed
  if (SEED) {
    step(6, "サンプルスキルの投入");
    const seedToken = adminPlain || process.env.SKILLHUB_TOKEN;
    if (!seedToken) {
      log("  スキップ: 既存のadminがいるため新規トークンを表示できません。");
      log("  投入するには環境変数 SKILLHUB_TOKEN にeditor以上のトークンを設定し、次を実行してください:");
      log(`\n    node scripts/seed.mjs --remote --base-url ${url}\n`);
    } else {
      execFileSync("node", [path.join(ROOT, "scripts", "seed.mjs"), "--remote", "--base-url", url, "--token", seedToken], {
        cwd: ROOT,
        stdio: "inherit",
        env: process.env,
      });
    }
  }

  log("\n=== セットアップ完了 ===");
  log(`URL: ${url}`);
  log(`管理画面: ${url}/app`);
  if (adminPlain) log(`adminトークン（1回だけ表示・必ず控えてください）: ${adminPlain}`);
  log("\n次にやること:");
  log("  1. 管理画面にadminトークンでログインし、スキルを登録する");
  log("  2. メンバーを招待リンク（管理画面 > トークン・招待）で招待する");
  log("  3. Claude Codeで `claude mcp add ...` を実行して動作確認する");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
