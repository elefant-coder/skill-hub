// 全応答（静的アセット含む）へのセキュリティヘッダ付与（plan.md §5「HTTP応答・ヘッダ」）

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'";

export function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("Content-Security-Policy", CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
