#!/usr/bin/env node
// skills-samples/ 配下のSKILL.md（frontmatter付き）をAPI経由で投入する（plan.md §9・§10）。
// 使い方:
//   node scripts/seed.mjs --local  --base-url http://localhost:8787 --token shk_...
//   node scripts/seed.mjs --remote --base-url https://xxx.workers.dev --token shk_...
// トークンは editor 以上（--token か環境変数 SKILLHUB_TOKEN で指定）。

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const SAMPLES_DIR = path.join(ROOT, "skills-samples");

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { mode: "local" };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--local") opts.mode = "local";
    else if (args[i] === "--remote") opts.mode = "remote";
    else if (args[i] === "--base-url") opts.baseUrl = args[++i];
    else if (args[i] === "--token") opts.token = args[++i];
  }
  return opts;
}

function parseSkillMd(raw) {
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") throw new Error("frontmatter開始(---)が見つかりません");
  let i = 1;
  const meta = {};
  for (; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      i++;
      break;
    }
    const line = lines[i];
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key === "groups") meta.groups = JSON.parse(value);
    else meta[key] = value;
  }
  const content = `${lines
    .slice(i)
    .join("\n")
    .replace(/^\n+/, "")
    .trimEnd()}\n`;
  return { meta, content };
}

function listSampleSkillDirs() {
  return fs
    .readdirSync(SAMPLES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(SAMPLES_DIR, d.name));
}

function collectFiles(dir) {
  const refDir = path.join(dir, "references");
  if (!fs.existsSync(refDir)) return [];
  const out = [];
  function walk(d, prefix) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else out.push({ path: `references/${rel}`, content: fs.readFileSync(full, "utf8") });
    }
  }
  walk(refDir, "");
  return out;
}

async function apiFetch(baseUrl, token, urlPath, opts = {}) {
  const headers = Object.assign({ Authorization: `Bearer ${token}` }, opts.headers || {});
  if (opts.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
  return fetch(`${baseUrl}${urlPath}`, { ...opts, headers });
}

async function upsertSkill(baseUrl, token, meta, content) {
  const getRes = await apiFetch(baseUrl, token, `/api/skills/${encodeURIComponent(meta.name)}`);
  if (getRes.status === 404) {
    const res = await apiFetch(baseUrl, token, "/api/skills", {
      method: "POST",
      body: JSON.stringify({
        name: meta.name,
        display_name: meta.display_name,
        description: meta.description,
        groups: meta.groups,
        content,
        published: true,
      }),
    });
    if (!res.ok) throw new Error(`作成失敗 ${meta.name}: ${res.status} ${await res.text()}`);
    return (await res.json()).skill;
  }
  if (!getRes.ok) throw new Error(`取得失敗 ${meta.name}: ${getRes.status}`);
  const current = (await getRes.json()).skill;
  const res = await apiFetch(baseUrl, token, `/api/skills/${encodeURIComponent(meta.name)}`, {
    method: "PUT",
    body: JSON.stringify({
      display_name: meta.display_name,
      description: meta.description,
      groups: meta.groups,
      content,
      published: true,
      expected_version: current.version,
    }),
  });
  if (!res.ok) throw new Error(`更新失敗 ${meta.name}: ${res.status} ${await res.text()}`);
  return (await res.json()).skill;
}

async function main() {
  const opts = parseArgs();
  const baseUrl = opts.baseUrl || (opts.mode === "local" ? "http://localhost:8787" : null);
  if (!baseUrl) throw new Error("--remote 指定時は --base-url が必須です。");
  const token = opts.token || process.env.SKILLHUB_TOKEN;
  if (!token) throw new Error("トークンが必要です。--token か環境変数 SKILLHUB_TOKEN を指定してください（editor以上）。");

  const dirs = listSampleSkillDirs();
  if (dirs.length === 0) {
    console.log("skills-samples/ にスキルが見つかりませんでした。");
    return;
  }

  let count = 0;
  for (const dir of dirs) {
    const raw = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
    const { meta, content } = parseSkillMd(raw);
    if (!meta.name) meta.name = path.basename(dir);
    console.log(`投入中: ${meta.name} …`);
    const skill = await upsertSkill(baseUrl, token, meta, content);
    const files = collectFiles(dir);
    if (files.length) {
      const res = await apiFetch(baseUrl, token, `/api/skills/${encodeURIComponent(skill.name)}/files`, {
        method: "PUT",
        body: JSON.stringify(files),
      });
      if (!res.ok) throw new Error(`添付投入失敗 ${skill.name}: ${res.status} ${await res.text()}`);
      console.log(`  添付 ${files.length} 件を投入しました。`);
    }
    count++;
  }
  console.log(`完了: ${count} 件のスキルを投入しました。`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
