// /join ページ専用ロジック。GETでは絶対にclaimしない（plan.md §5）。
// ボタン押下による明示的なPOSTのみでトークンを発行する。

(function () {
  "use strict";

  function qs(sel) {
    return document.querySelector(sel);
  }

  function clearChildren(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function showNotice(el, kind, text) {
    clearChildren(el);
    const div = document.createElement("div");
    div.className = `notice ${kind}`;
    div.textContent = text;
    el.appendChild(div);
  }

  function getCode() {
    const params = new URLSearchParams(window.location.search);
    return params.get("code") || "";
  }

  function init() {
    const desc = qs("#join-desc");
    const notice = qs("#join-notice");
    const action = qs("#join-action");
    const code = getCode();

    if (!code) {
      desc.textContent = "招待コードが見つかりません。招待リンクをもう一度確認してください。";
      return;
    }

    desc.textContent =
      "このリンクは Skill Hub の利用者トークンを1回だけ発行できる招待です。「トークンを発行する」を押すと、あなた専用のトークンと Claude Code への接続コマンドが表示されます。";

    const btn = document.createElement("button");
    btn.id = "claim-btn";
    btn.textContent = "トークンを発行する";
    btn.addEventListener("click", () => claim(code, btn, notice));
    action.appendChild(btn);
  }

  async function claim(code, btn, notice) {
    btn.disabled = true;
    clearChildren(notice);
    try {
      const res = await fetch(`/api/invites/${encodeURIComponent(code)}/claim`, { method: "POST" });
      if (res.status === 410) {
        showNotice(notice, "error", "この招待は既に使用されたか、期限切れです。発行者に新しい招待を依頼してください。");
        btn.disabled = true;
        return;
      }
      if (res.status === 429) {
        showNotice(notice, "error", "試行回数が多すぎます。しばらく待ってから再度お試しください。");
        btn.disabled = false;
        return;
      }
      if (!res.ok) {
        showNotice(notice, "error", "トークンの発行に失敗しました。時間を置いて再度お試しください。");
        btn.disabled = false;
        return;
      }
      const data = await res.json();
      renderResult(data);
    } catch {
      showNotice(notice, "error", "通信に失敗しました。ネットワークを確認して再度お試しください。");
      btn.disabled = false;
    }
  }

  function renderResult(data) {
    qs("#join-card").hidden = true;
    const resultCard = qs("#result-card");
    resultCard.hidden = false;
    qs("#result-token").textContent = data.token;
    qs("#result-command").textContent = data.connect_command;

    qs("#copy-command-btn").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(data.connect_command);
        const b = qs("#copy-command-btn");
        const original = b.textContent;
        b.textContent = "コピーしました";
        setTimeout(() => {
          b.textContent = original;
        }, 1500);
      } catch {
        // クリップボードAPIが使えない環境では選択コピーに任せる
      }
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
