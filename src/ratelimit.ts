// Worker内 in-memory 固定窓レートリミット（isolate単位・ベストエフォート。plan.md §5）
// KV/DOは使わない設計のため、isolateが入れ替わればリセットされる前提の防御であり、
// 恒久的な多層防御はCloudflare WAF Rate Limiting Rules側で行う（docs/security.md）。

interface Bucket {
  count: number;
  windowStart: number;
}

const WINDOW_MS = 60_000;
const MAX_TRACKED_KEYS = 5_000; // 無制限成長を避けるための簡易上限

const authFailBuckets = new Map<string, Bucket>();
const claimBuckets = new Map<string, Bucket>();
const tokenBuckets = new Map<string, Bucket>();

function hit(map: Map<string, Bucket>, key: string, limit: number): boolean {
  const now = Date.now();
  let bucket = map.get(key);
  if (!bucket || now - bucket.windowStart >= WINDOW_MS) {
    bucket = { count: 0, windowStart: now };
    map.set(key, bucket);
  }
  bucket.count += 1;

  if (map.size > MAX_TRACKED_KEYS) {
    for (const [k, b] of map) {
      if (now - b.windowStart >= WINDOW_MS) map.delete(k);
    }
  }

  return bucket.count <= limit;
}

/** IPあたり認証失敗10回/分。falseなら429を返す。 */
export function checkAuthFailRate(ip: string): boolean {
  return hit(authFailBuckets, ip, 10);
}

/** IPあたり招待claim試行10回/分。falseなら429を返す。 */
export function checkClaimRate(ip: string): boolean {
  return hit(claimBuckets, ip, 10);
}

/** 認証成功後、tokenあたり120回/分（API/MCP共通）。falseなら429を返す。 */
export function checkTokenRate(tokenId: string): boolean {
  return hit(tokenBuckets, tokenId, 120);
}
