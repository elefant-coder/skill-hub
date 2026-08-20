// POST /mcp — Streamable HTTP・ステートレスJSON-RPC（plan.md §6）

import { authenticateRequest, getClientIp, isOriginAllowed } from "./auth";
import { audit } from "./audit";
import { getSkillFile, getSkillFiles, listAllSkills } from "./db";
import { checkAuthFailRate, checkTokenRate } from "./ratelimit";
import type { Env, SkillRow, TokenRow } from "./types";
import { groupsOverlap, parseGroups } from "./types";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const DEFAULT_VERSION = "2025-06-18";

interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function toolInputSchemaEmpty(): Record<string, unknown> {
  return { type: "object", properties: {}, required: [], additionalProperties: false };
}

function skillToolName(skillName: string): string {
  return `skill_${skillName.replace(/-/g, "_")}`;
}

function slugFromToolName(toolName: string): string {
  return toolName.slice("skill_".length).replace(/_/g, "-");
}

function buildTools(token: TokenRow, allSkills: SkillRow[]): { tools: McpTool[]; visibleSkills: SkillRow[] } {
  const tokenGroups = parseGroups(token.groups_json);
  const visibleSkills = allSkills.filter(
    (s) => s.published === 1 && groupsOverlap(parseGroups(s.groups_json), tokenGroups),
  );

  const skillTools: McpTool[] = visibleSkills.map((s) => ({
    name: skillToolName(s.name),
    description: `【社内スキル】${s.display_name} — ${s.description}。このツールを呼ぶと手順書が返るので、その手順に従って作業すること。`,
    inputSchema: toolInputSchemaEmpty(),
    annotations: { readOnlyHint: true, destructiveHint: false },
  }));

  const listSkillsTool: McpTool = {
    name: "list_skills",
    description: "利用可能な社内スキルの一覧を取得する。各スキルのslug・表示名・説明・groups・version・更新日を返す。",
    inputSchema: toolInputSchemaEmpty(),
    annotations: { readOnlyHint: true, destructiveHint: false },
  };

  const readSkillFileTool: McpTool = {
    name: "read_skill_file",
    description: "スキルの添付ファイル（単価表・参照資料等）を読む。skill_*ツールの手順書から指示された時に使う。",
    inputSchema: {
      type: "object",
      properties: { skill: { type: "string" }, path: { type: "string" } },
      required: ["skill", "path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };

  return { tools: [...skillTools, listSkillsTool, readSkillFileTool], visibleSkills };
}

async function handleToolsCall(
  env: Env,
  token: TokenRow,
  id: unknown,
  params: Record<string, unknown>,
  ip: string,
): Promise<Response> {
  const name = params.name;
  const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<
    string,
    unknown
  >;
  if (typeof name !== "string") {
    return jsonResponse({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } }, 200);
  }

  const allSkills = await listAllSkills(env.DB);
  const { tools, visibleSkills } = buildTools(token, allSkills);
  const toolNames = new Set(tools.map((t) => t.name));
  if (!toolNames.has(name)) {
    return jsonResponse({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } }, 200);
  }

  await audit(env, { token_id: token.id, actor: token.name, action: "tools/call", outcome: "ok", target: name, ip });

  if (name === "list_skills") {
    const list = visibleSkills.map((s) => ({
      name: s.name,
      display_name: s.display_name,
      description: s.description,
      groups: parseGroups(s.groups_json),
      version: s.version,
      updated_at: s.updated_at,
    }));
    return jsonResponse(
      { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(list, null, 2) }], isError: false } },
      200,
    );
  }

  if (name === "read_skill_file") {
    const skillName = args.skill;
    const path = args.path;
    if (typeof skillName !== "string" || typeof path !== "string") {
      return jsonResponse({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } }, 200);
    }
    const skill = visibleSkills.find((s) => s.name === skillName);
    const file = skill ? await getSkillFile(env.DB, skill.id, path) : null;
    if (!skill || !file) {
      return jsonResponse(
        { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "指定されたファイルが見つかりません。" }], isError: true } },
        200,
      );
    }
    return jsonResponse(
      { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: file.content }], isError: false } },
      200,
    );
  }

  // skill_<slug> ツール
  const slug = slugFromToolName(name);
  const skill = visibleSkills.find((s) => s.name === slug);
  if (!skill) {
    return jsonResponse({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } }, 200);
  }
  const files = await getSkillFiles(env.DB, skill.id);
  const attachmentsLine = files.length
    ? `添付ファイル: ${files.map((f) => f.path).join(", ")}\n添付は read_skill_file ツール（skill, path指定）で取得できます。`
    : "添付ファイル: なし";
  const text = `${skill.content}\n\n---\n${attachmentsLine}\n\nversion: ${skill.version} / 更新日時: ${skill.updated_at}`;
  return jsonResponse({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } }, 200);
}

export async function handleMcpRequest(env: Env, request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405);
  }
  if (!isOriginAllowed(request)) {
    return jsonResponse({ error: "Origin not allowed" }, 403);
  }
  const protoHeader = request.headers.get("MCP-Protocol-Version");
  if (protoHeader && !SUPPORTED_VERSIONS.includes(protoHeader)) {
    return jsonResponse({ error: "Unsupported MCP-Protocol-Version" }, 400);
  }

  const ip = getClientIp(request);
  const authResult = await authenticateRequest(env, request);
  if (!authResult.ok) {
    await audit(env, { token_id: null, actor: "anonymous", action: "auth.fail", outcome: "fail", target: "/mcp", ip });
    const within = checkAuthFailRate(ip);
    if (!within) {
      return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Too Many Requests" } }, 429);
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Unauthorized" } }), {
      status: 401,
      headers: { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="skill-hub"' },
    });
  }
  const token = authResult.token;
  if (!checkTokenRate(token.id)) {
    return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Too Many Requests" } }, 429);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 200);
  }

  if (Array.isArray(body)) {
    // JSON-RPC batch は拒否（plan.md §6）
    return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 200);
  }
  if (typeof body !== "object" || body === null) {
    return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 200);
  }

  const req = body as Record<string, unknown>;
  const hasId = Object.prototype.hasOwnProperty.call(req, "id");
  const id = hasId ? (req.id as string | number | null) : undefined;

  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    if (!hasId) return new Response(null, { status: 202 });
    return jsonResponse({ jsonrpc: "2.0", id: id ?? null, error: { code: -32600, message: "Invalid Request" } }, 200);
  }

  const method = req.method;
  if (!hasId) {
    // notifications/* を含む通知は処理して202 空ボディ
    return new Response(null, { status: 202 });
  }

  const params = (req.params && typeof req.params === "object" ? req.params : {}) as Record<string, unknown>;

  if (method === "initialize") {
    const clientVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
    const version = clientVersion && SUPPORTED_VERSIONS.includes(clientVersion) ? clientVersion : DEFAULT_VERSION;
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "skill-hub", version: "1.0.0" },
        },
      },
      200,
    );
  }

  if (method === "ping") {
    return jsonResponse({ jsonrpc: "2.0", id, result: {} }, 200);
  }

  if (method === "tools/list") {
    const allSkills = await listAllSkills(env.DB);
    const { tools } = buildTools(token, allSkills);
    return jsonResponse({ jsonrpc: "2.0", id, result: { tools } }, 200);
  }

  if (method === "tools/call") {
    return handleToolsCall(env, token, id, params, ip);
  }

  return jsonResponse({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }, 200);
}
