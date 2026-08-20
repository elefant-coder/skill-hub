// Worker エントリポイント。/mcp・/api・静的UI(public/)を単一Workerでルーティングし、
// 全応答（アセット含む）にセキュリティヘッダを付与する（plan.md §3・§5）。

import { Hono } from "hono";
import { apiApp } from "./api";
import { withSecurityHeaders } from "./headers";
import { handleMcpRequest } from "./mcp";
import type { Env } from "./types";

const app = new Hono<{ Bindings: Env }>();

app.all("/mcp", async (c) => handleMcpRequest(c.env, c.req.raw));

app.route("/api", apiApp);

// 静的アセットは Cloudflare Workers Static Assets の既定の html_handling に任せる
// （"/" → index.html、"/app" → app.html、"/join" → join.html を自動解決する）。
// 自前でパスを書き換えると assets 側の正規化リダイレクトと衝突しループする。
app.all("*", async (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const response = await app.fetch(request, env, ctx);
    return withSecurityHeaders(response);
  },
};
