// index.html（ログイン）と app.html（管理画面）で共有するロジック。
// innerHTML は使わず、要素生成は createElement / textContent のみで行う（plan.md §8）。

(function () {
  "use strict";

  const TOKEN_KEY = "skillhub_token";

  function getToken() {
    return sessionStorage.getItem(TOKEN_KEY);
  }
  function setToken(t) {
    sessionStorage.setItem(TOKEN_KEY, t);
  }
  function clearToken() {
    sessionStorage.removeItem(TOKEN_KEY);
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  /** class/text/on* イベント/その他属性を指定して要素を作る軽量ヘルパー。style属性は扱わない(CSP対策)。 */
  function el(tag, opts, children) {
    const e = document.createElement(tag);
    if (opts) {
      for (const key of Object.keys(opts)) {
        const value = opts[key];
        if (key === "class") e.className = value;
        else if (key === "text") e.textContent = value;
        else if (key.slice(0, 2) === "on" && typeof value === "function") e.addEventListener(key.slice(2), value);
        else e.setAttribute(key, value);
      }
    }
    (children || []).forEach((c) => {
      if (c === null || c === undefined) return;
      e.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return e;
  }

  function showNotice(container, kind, text) {
    clearChildren(container);
    container.appendChild(el("div", { class: `notice ${kind}` , text}));
  }

  function roleLabel(role) {
    return { admin: "管理者", editor: "編集者", member: "メンバー" }[role] || role;
  }

  async function apiFetch(path, opts) {
    opts = opts || {};
    const headers = Object.assign({}, opts.headers || {});
    const token = getToken();
    if (token) headers["Authorization"] = `Bearer ${token}`;
    if (opts.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    return fetch(path, Object.assign({}, opts, { headers }));
  }

  // ===================== ログインページ =====================

  async function initLogin() {
    if (getToken()) {
      const res = await apiFetch("/api/me");
      if (res.ok) {
        window.location.href = "/app";
        return;
      }
      clearToken();
    }
    const btn = document.getElementById("login-btn");
    const input = document.getElementById("token-input");
    const notice = document.getElementById("login-notice");

    async function doLogin() {
      const v = input.value.trim();
      if (!v) {
        showNotice(notice, "error", "トークンを入力してください。");
        return;
      }
      btn.disabled = true;
      setToken(v);
      const res = await apiFetch("/api/me");
      if (res.ok) {
        window.location.href = "/app";
        return;
      }
      clearToken();
      btn.disabled = false;
      showNotice(notice, "error", "トークンが無効です。発行者に確認してください。");
    }

    btn.addEventListener("click", doLogin);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") doLogin();
    });
  }

  // ===================== アプリページ =====================

  let ME = null;
  let ACTIVE_TAB = "catalog";

  async function initApp() {
    if (!getToken()) {
      window.location.href = "/";
      return;
    }
    const res = await apiFetch("/api/me");
    if (!res.ok) {
      clearToken();
      window.location.href = "/";
      return;
    }
    ME = await res.json();

    document.getElementById("me-info").textContent = `${ME.name}（${roleLabel(ME.role)}）`;
    document.getElementById("logout-btn").addEventListener("click", () => {
      clearToken();
      window.location.href = "/";
    });

    renderTabs();
    renderTab();
  }

  function availableTabs() {
    const tabs = [{ id: "catalog", label: "カタログ" }];
    if (ME.role === "admin" || ME.role === "editor") tabs.push({ id: "manage", label: "スキル管理" });
    if (ME.role === "admin") {
      tabs.push({ id: "tokens", label: "トークン・招待" });
      tabs.push({ id: "audit", label: "監査ログ" });
    }
    return tabs;
  }

  function renderTabs() {
    const nav = document.getElementById("tabs");
    clearChildren(nav);
    availableTabs().forEach((t) => {
      const b = el("button", {
        text: t.label,
        onclick: () => {
          ACTIVE_TAB = t.id;
          renderTabs();
          renderTab();
        },
      });
      if (t.id === ACTIVE_TAB) b.className = "active";
      nav.appendChild(b);
    });
  }

  function renderTab() {
    const view = document.getElementById("view");
    clearChildren(view);
    if (ACTIVE_TAB === "catalog") return renderCatalog(view);
    if (ACTIVE_TAB === "manage") return renderManage(view);
    if (ACTIVE_TAB === "tokens") return renderTokens(view);
    if (ACTIVE_TAB === "audit") return renderAudit(view);
  }

  // --- カタログ ---

  async function renderCatalog(view) {
    if (ME.role === "member") {
      const origin = window.location.origin;
      const token = getToken();
      const cmd = `claude mcp add --transport http --scope user skillhub ${origin}/mcp --header "Authorization: Bearer ${token}"`;
      view.appendChild(
        el("div", { class: "card" }, [
          el("h2", { text: "あなたの接続コマンド" }),
          el("p", { class: "muted", text: "このコマンドを一度 Claude Code に貼ると、以後 --scope user の全プロジェクトでスキルが使えます。" }),
          el("pre", { class: "code", text: cmd }),
        ]),
      );
    }

    const listEl = el("div", { class: "skill-list" });
    view.appendChild(el("div", { class: "card" }, [el("h2", { text: "利用可能なスキル" }), listEl]));

    const res = await apiFetch("/api/skills");
    if (!res.ok) {
      showNotice(view, "error", "スキル一覧の取得に失敗しました。");
      return;
    }
    const { skills } = await res.json();
    if (skills.length === 0) {
      listEl.appendChild(el("p", { class: "muted", text: "表示できるスキルがまだありません。" }));
    }
    skills.forEach((s) => {
      const badgeRow = el("div", { class: "mt-8" }, [
        ...s.groups.map((g) => el("span", { class: "badge", text: g })),
        el("span", { class: `badge ${s.published ? "published" : "draft"}`, text: s.published ? "公開中" : "下書き" }),
      ]);
      const item = el("div", { class: "skill-item" }, [
        el("div", { class: "name", text: s.display_name }),
        el("div", { class: "muted", text: s.description }),
        badgeRow,
      ]);
      item.addEventListener("click", () => renderSkillDetail(view, s.name));
      listEl.appendChild(item);
    });
  }

  async function renderSkillDetail(view, name) {
    const res = await apiFetch(`/api/skills/${encodeURIComponent(name)}`);
    if (!res.ok) {
      showNotice(view, "error", "スキルの取得に失敗しました。");
      return;
    }
    const { skill } = await res.json();
    clearChildren(view);

    view.appendChild(el("button", { class: "secondary", text: "← 一覧に戻る", onclick: () => renderTab() }));

    const card = el("div", { class: "card mt-12" });
    card.appendChild(el("h2", { text: skill.display_name }));
    card.appendChild(el("p", { class: "muted", text: skill.description }));
    card.appendChild(
      el("div", {}, [
        ...skill.groups.map((g) => el("span", { class: "badge", text: g })),
        el("span", { class: "badge", text: `v${skill.version}` }),
        el("span", { class: `badge ${skill.published ? "published" : "draft"}`, text: skill.published ? "公開中" : "下書き" }),
      ]),
    );
    card.appendChild(el("h3", { class: "mt-16", text: "本文プレビュー" }));
    card.appendChild(el("pre", { class: "code", text: skill.content }));

    if (skill.files.length) {
      card.appendChild(el("h3", { text: "添付ファイル" }));
      skill.files.forEach((f) => {
        const details = document.createElement("details");
        details.appendChild(el("summary", { text: f.path }));
        details.appendChild(el("pre", { class: "code", text: f.content }));
        card.appendChild(details);
      });
    }
    view.appendChild(card);
  }

  // --- スキル管理（editor/admin） ---

  function canManageClientSide(skillGroups, tokenGroups) {
    if (tokenGroups.includes("*")) return true;
    if (skillGroups.includes("*")) return false;
    return skillGroups.every((g) => tokenGroups.includes(g));
  }

  async function renderManage(view) {
    const notice = el("div");
    view.appendChild(notice);
    view.appendChild(el("button", { text: "+ 新規スキル作成", onclick: () => renderSkillForm(view, null) }));

    const tbody = document.createElement("tbody");
    const table = el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { text: "名前" }),
          el("th", { text: "groups" }),
          el("th", { text: "状態" }),
          el("th", { text: "更新" }),
          el("th", { text: "" }),
        ]),
      ]),
      tbody,
    ]);
    view.appendChild(el("div", { class: "card mt-12" }, [el("h2", { text: "管理対象スキル" }), table]));

    const res = await apiFetch("/api/skills");
    if (!res.ok) {
      showNotice(notice, "error", "取得に失敗しました。");
      return;
    }
    const { skills } = await res.json();
    const myGroups = ME.groups;
    skills.forEach((s) => {
      const manageable = ME.role === "admin" || canManageClientSide(s.groups, myGroups);
      const td = document.createElement("td");
      if (manageable) {
        td.appendChild(el("button", { class: "secondary", text: "編集", onclick: () => renderSkillForm(view, s.name) }));
      } else {
        td.appendChild(el("span", { class: "muted", text: "権限外" }));
      }
      tbody.appendChild(
        el("tr", {}, [
          el("td", { text: s.display_name }),
          el("td", { text: s.groups.join(", ") }),
          el("td", { text: s.published ? "公開中" : "下書き" }),
          el("td", { text: s.updated_at }),
          td,
        ]),
      );
    });
  }

  async function renderSkillForm(view, name) {
    clearChildren(view);
    const isEdit = !!name;
    let skill = null;
    let versions = [];
    if (isEdit) {
      const res = await apiFetch(`/api/skills/${encodeURIComponent(name)}`);
      if (!res.ok) {
        showNotice(view, "error", "取得に失敗しました。");
        return;
      }
      skill = (await res.json()).skill;
      const vRes = await apiFetch(`/api/skills/${encodeURIComponent(name)}/versions`);
      if (vRes.ok) versions = (await vRes.json()).versions;
    }

    view.appendChild(el("button", { class: "secondary", text: "← 一覧に戻る", onclick: () => renderTab() }));
    const notice = el("div", { class: "mt-12" });
    view.appendChild(notice);

    const card = el("div", { class: "card mt-12" });
    card.appendChild(el("h2", { text: isEdit ? `編集: ${skill.display_name}` : "新規スキル作成" }));

    const nameInput = el("input", { type: "text", id: "f-name" });
    nameInput.value = isEdit ? name : "";
    if (isEdit) nameInput.disabled = true;
    const displayInput = document.createElement("input");
    displayInput.type = "text";
    displayInput.value = isEdit ? skill.display_name : "";
    const descInput = document.createElement("textarea");
    descInput.className = "small";
    descInput.value = isEdit ? skill.description : "";
    const groupsInput = document.createElement("input");
    groupsInput.type = "text";
    groupsInput.value = isEdit ? skill.groups.join(",") : "*";
    const contentInput = document.createElement("textarea");
    contentInput.value = isEdit ? skill.content : "";
    const publishedCheckbox = document.createElement("input");
    publishedCheckbox.type = "checkbox";
    publishedCheckbox.checked = isEdit ? skill.published : false;

    card.appendChild(el("label", { text: "スキル名（slug・小文字英数とハイフン。作成後は変更不可）" }));
    card.appendChild(nameInput);
    card.appendChild(el("label", { text: "表示名" }));
    card.appendChild(displayInput);
    card.appendChild(el("label", { text: "説明（ツールの発動条件になります）" }));
    card.appendChild(descInput);
    card.appendChild(el("label", { text: "groups（カンマ区切り。* は全員が対象）" }));
    card.appendChild(groupsInput);
    card.appendChild(el("label", { text: "本文（SKILL.md相当）" }));
    card.appendChild(contentInput);

    const pubLabel = el("label", { class: "flex-label" }, [publishedCheckbox, document.createTextNode("公開する（オフだと下書き。memberには見えません）")]);
    card.appendChild(pubLabel);

    card.appendChild(el("h3", { class: "mt-20", text: "添付ファイル" }));
    const filesContainer = document.createElement("div");
    card.appendChild(filesContainer);

    const fileRows = [];
    function addFileRow(path, content) {
      const pathInput = document.createElement("input");
      pathInput.type = "text";
      pathInput.placeholder = "references/tanka.md";
      pathInput.value = path || "";
      const contentArea = document.createElement("textarea");
      contentArea.className = "small";
      contentArea.value = content || "";
      const row = el("div", { class: "file-row" }, [
        el("label", { text: "パス" }),
        pathInput,
        el("label", { text: "内容" }),
        contentArea,
      ]);
      const entry = { pathInput, contentArea, row };
      const removeBtn = el("button", {
        class: "danger mt-8",
        text: "このファイルを削除",
        onclick: () => {
          row.remove();
          const idx = fileRows.indexOf(entry);
          if (idx >= 0) fileRows.splice(idx, 1);
        },
      });
      row.appendChild(removeBtn);
      filesContainer.appendChild(row);
      fileRows.push(entry);
    }
    (isEdit ? skill.files : []).forEach((f) => addFileRow(f.path, f.content));
    card.appendChild(el("button", { class: "secondary", text: "+ 添付ファイルを追加", onclick: () => addFileRow("", "") }));

    const actions = el("div", { class: "row mt-20" });
    const saveBtn = el("button", { text: isEdit ? "保存する" : "作成する" });
    actions.appendChild(saveBtn);
    if (isEdit) {
      actions.appendChild(
        el("button", {
          class: "danger",
          text: "削除する",
          onclick: async () => {
            if (!window.confirm(`「${skill.display_name}」を削除します。よろしいですか？`)) return;
            const res = await apiFetch(`/api/skills/${encodeURIComponent(name)}`, { method: "DELETE" });
            if (res.ok) {
              ACTIVE_TAB = "manage";
              renderTabs();
              renderTab();
            } else {
              showNotice(notice, "error", "削除に失敗しました。");
            }
          },
        }),
      );
    }
    card.appendChild(actions);
    view.appendChild(card);

    saveBtn.addEventListener("click", async () => {
      const groups = groupsInput.value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const payload = {
        display_name: displayInput.value.trim(),
        description: descInput.value.trim(),
        groups,
        content: contentInput.value,
        published: publishedCheckbox.checked,
      };
      let res;
      if (isEdit) {
        payload.expected_version = skill.version;
        res = await apiFetch(`/api/skills/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify(payload) });
      } else {
        payload.name = nameInput.value.trim();
        res = await apiFetch("/api/skills", { method: "POST", body: JSON.stringify(payload) });
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "保存に失敗しました。" }));
        showNotice(notice, "error", err.error || "保存に失敗しました。");
        return;
      }
      const saved = (await res.json()).skill;
      const files = fileRows
        .map((r) => ({ path: r.pathInput.value.trim(), content: r.contentArea.value }))
        .filter((f) => f.path);
      const filesRes = await apiFetch(`/api/skills/${encodeURIComponent(saved.name)}/files`, {
        method: "PUT",
        body: JSON.stringify(files),
      });
      if (!filesRes.ok) {
        showNotice(notice, "error", "本体は保存しましたが添付ファイルの保存に失敗しました。");
        return;
      }
      renderSkillForm(view, saved.name);
    });

    if (isEdit && versions.length) {
      const vBody = document.createElement("tbody");
      versions.forEach((v) => {
        const td = document.createElement("td");
        td.appendChild(
          el("button", {
            class: "secondary",
            text: "この版に戻す",
            onclick: async () => {
              if (!window.confirm(`v${v.version} の内容に戻します。現行版は履歴に保存されます。よろしいですか？`)) return;
              const res = await apiFetch(`/api/skills/${encodeURIComponent(name)}/rollback`, {
                method: "POST",
                body: JSON.stringify({ to_version: v.version }),
              });
              if (res.ok) renderSkillForm(view, name);
              else showNotice(notice, "error", "ロールバックに失敗しました。");
            },
          }),
        );
        vBody.appendChild(
          el("tr", {}, [el("td", { text: `v${v.version}` }), el("td", { text: v.saved_at }), el("td", { text: v.saved_by }), td]),
        );
      });
      const vTable = el("table", {}, [vBody]);
      view.appendChild(el("div", { class: "card" }, [el("h3", { text: "バージョン履歴" }), vTable]));
    }
  }

  // --- トークン・招待（admin） ---

  async function renderTokenList(container) {
    clearChildren(container);
    const res = await apiFetch("/api/tokens");
    if (!res.ok) {
      container.appendChild(el("p", { class: "muted", text: "取得に失敗しました。" }));
      return;
    }
    const { tokens } = await res.json();
    const tbody = document.createElement("tbody");
    tokens.forEach((t) => {
      const td = document.createElement("td");
      if (!t.revoked_at) {
        td.appendChild(
          el("button", {
            class: "danger",
            text: "失効",
            onclick: async () => {
              if (!window.confirm(`${t.name} のトークンを失効させます。よろしいですか？`)) return;
              const r = await apiFetch(`/api/tokens/${encodeURIComponent(t.id)}/revoke`, { method: "POST" });
              if (r.ok) renderTokenList(container);
              else {
                const err = await r.json().catch(() => ({ error: "失効に失敗しました。" }));
                window.alert(err.error || "失効に失敗しました。");
              }
            },
          }),
        );
      }
      tbody.appendChild(
        el("tr", {}, [
          el("td", { text: t.name }),
          el("td", { text: roleLabel(t.role) }),
          el("td", { text: t.groups.join(", ") }),
          el("td", { text: t.prefix }),
          el("td", { text: t.expires_at || "無期限" }),
          el("td", { text: t.revoked_at ? "失効済み" : "有効" }),
          td,
        ]),
      );
    });
    container.appendChild(
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { text: "名前" }),
            el("th", { text: "ロール" }),
            el("th", { text: "groups" }),
            el("th", { text: "prefix" }),
            el("th", { text: "期限" }),
            el("th", { text: "状態" }),
            el("th", { text: "" }),
          ]),
        ]),
        tbody,
      ]),
    );
  }

  async function renderInviteList(container) {
    clearChildren(container);
    const res = await apiFetch("/api/invites");
    if (!res.ok) {
      container.appendChild(el("p", { class: "muted", text: "取得に失敗しました。" }));
      return;
    }
    const { invites } = await res.json();
    const tbody = document.createElement("tbody");
    invites.forEach((i) => {
      const td = document.createElement("td");
      td.appendChild(
        el("button", {
          class: "danger",
          text: "取消",
          onclick: async () => {
            const r = await apiFetch(`/api/invites/${encodeURIComponent(i.code)}`, { method: "DELETE" });
            if (r.ok) renderInviteList(container);
          },
        }),
      );
      tbody.appendChild(
        el("tr", {}, [
          el("td", { text: i.name }),
          el("td", { text: i.groups.join(", ") }),
          el("td", { text: i.expires_at }),
          el("td", { text: i.claimed_at ? "使用済み" : "未使用" }),
          td,
        ]),
      );
    });
    container.appendChild(
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { text: "名前" }),
            el("th", { text: "groups" }),
            el("th", { text: "期限" }),
            el("th", { text: "状態" }),
            el("th", { text: "" }),
          ]),
        ]),
        tbody,
      ]),
    );
  }

  async function renderTokens(view) {
    // トークン発行
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.placeholder = "表示名（例: 田中さん）";
    const roleSelect = document.createElement("select");
    ["member", "editor", "admin"].forEach((r) => {
      const opt = document.createElement("option");
      opt.value = r;
      opt.textContent = roleLabel(r);
      roleSelect.appendChild(opt);
    });
    const groupsInput = document.createElement("input");
    groupsInput.type = "text";
    groupsInput.value = "*";
    const expirySelect = document.createElement("select");
    [
      ["30", "30日"],
      ["90", "90日（既定）"],
      ["365", "365日"],
      ["", "無期限"],
    ].forEach(([v, l]) => {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = l;
      if (v === "90") opt.selected = true;
      expirySelect.appendChild(opt);
    });

    const issueResult = document.createElement("div");
    const issueBtn = el("button", { class: "mt-14", text: "発行する" });
    const tokenListEl = document.createElement("div");

    issueBtn.addEventListener("click", async () => {
      const groups = groupsInput.value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const body = { name: nameInput.value.trim(), role: roleSelect.value, groups };
      body.expires_days = expirySelect.value ? Number(expirySelect.value) : null;
      const res = await apiFetch("/api/tokens", { method: "POST", body: JSON.stringify(body) });
      if (!res.ok) {
        showNotice(issueResult, "error", "発行に失敗しました。");
        return;
      }
      const data = await res.json();
      clearChildren(issueResult);
      issueResult.appendChild(el("div", { class: "notice error", text: "このトークンは今だけ表示されます。必ずコピーしてください。" }));
      issueResult.appendChild(el("pre", { class: "code", text: data.token }));
      renderTokenList(tokenListEl);
    });

    view.appendChild(
      el("div", { class: "card" }, [
        el("h2", { text: "トークン発行" }),
        el("label", { text: "表示名" }),
        nameInput,
        el("label", { text: "ロール" }),
        roleSelect,
        el("label", { text: "groups（カンマ区切り）" }),
        groupsInput,
        el("label", { text: "有効期限" }),
        expirySelect,
        issueBtn,
        issueResult,
      ]),
    );

    view.appendChild(el("div", { class: "card mt-12" }, [el("h2", { text: "発行済みトークン" }), tokenListEl]));
    await renderTokenList(tokenListEl);

    // 招待
    const iNameInput = document.createElement("input");
    iNameInput.type = "text";
    iNameInput.placeholder = "表示名";
    const iGroupsInput = document.createElement("input");
    iGroupsInput.type = "text";
    iGroupsInput.value = "*";
    const iHoursInput = document.createElement("input");
    iHoursInput.type = "number";
    iHoursInput.value = "72";
    const iResult = document.createElement("div");
    const inviteListEl = document.createElement("div");

    const iBtn = el("button", { class: "mt-14", text: "招待リンクを発行" });
    iBtn.addEventListener("click", async () => {
      const groups = iGroupsInput.value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const body = { name: iNameInput.value.trim(), groups, expires_hours: Number(iHoursInput.value) || 72 };
      const res = await apiFetch("/api/invites", { method: "POST", body: JSON.stringify(body) });
      if (!res.ok) {
        showNotice(iResult, "error", "発行に失敗しました。");
        return;
      }
      const data = await res.json();
      clearChildren(iResult);
      iResult.appendChild(el("pre", { class: "code", text: data.url }));
      iResult.appendChild(
        el("button", {
          class: "secondary",
          text: "リンクをコピー",
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(data.url);
            } catch {
              // クリップボードAPI非対応環境は手動コピーに委ねる
            }
          },
        }),
      );
      renderInviteList(inviteListEl);
    });

    view.appendChild(
      el("div", { class: "card mt-12" }, [
        el("h2", { text: "招待リンク発行（member限定）" }),
        el("label", { text: "表示名" }),
        iNameInput,
        el("label", { text: "groups（カンマ区切り）" }),
        iGroupsInput,
        el("label", { text: "有効期限（時間・既定72）" }),
        iHoursInput,
        iBtn,
        iResult,
      ]),
    );

    view.appendChild(el("div", { class: "card mt-12" }, [el("h2", { text: "招待一覧" }), inviteListEl]));
    await renderInviteList(inviteListEl);
  }

  // --- 監査ログ（admin） ---

  async function renderAudit(view) {
    const tbody = document.createElement("tbody");
    const table = el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { text: "時刻" }),
          el("th", { text: "actor" }),
          el("th", { text: "action" }),
          el("th", { text: "outcome" }),
          el("th", { text: "target" }),
          el("th", { text: "ip" }),
        ]),
      ]),
      tbody,
    ]);
    const moreBtn = el("button", { class: "secondary mt-12", text: "もっと見る" });
    view.appendChild(el("div", { class: "card" }, [el("h2", { text: "監査ログ" }), table, moreBtn]));

    let cursor;
    async function loadMore() {
      const qs = cursor ? `?before_id=${cursor}&limit=100` : "?limit=100";
      const res = await apiFetch(`/api/audit${qs}`);
      if (!res.ok) return;
      const { items } = await res.json();
      items.forEach((row) => {
        tbody.appendChild(
          el("tr", {}, [
            el("td", { text: row.ts }),
            el("td", { text: row.actor }),
            el("td", { text: row.action }),
            el("td", { text: row.outcome }),
            el("td", { text: row.target || "" }),
            el("td", { text: row.ip || "" }),
          ]),
        );
      });
      if (items.length > 0) cursor = items[items.length - 1].id;
      if (items.length < 100) moreBtn.disabled = true;
    }
    moreBtn.addEventListener("click", loadMore);
    await loadMore();
  }

  document.addEventListener("DOMContentLoaded", () => {
    const page = document.body.dataset.page;
    if (page === "login") initLogin();
    else if (page === "app") initApp();
  });
})();
