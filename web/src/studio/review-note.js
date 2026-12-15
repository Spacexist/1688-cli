import { esc } from "../shared-app/bootstrap.js";

const $ = id => document.getElementById(id);

// One editor, with a separate save queue for each product. A slow save may finish after
// the operator has moved on to a different product, or typed a second line.
export function createReviewNote({ api, state, onSend, showToast }) {
  const input = $("stNoteText");
  const send = $("stNoteSend");
  const pending = $("stNotePending");
  const sessions = new Map();
  let current = null;

  function backup(note) {
    // Keep only unacknowledged text across reloads, scoped to the login and the product row.
    try {
      if (note.text === note.base.text && !note.saving) sessionStorage.removeItem(note.key);
      else sessionStorage.setItem(note.key, JSON.stringify({ text: note.text, version: note.base.version }));
    } catch { /* A blocked storage API does not prevent saving to the workspace. */ }
  }

  function paint() {
    if (!current) return;
    const { text, base, saving, error, remote } = current;
    const duplicate = (state.workspace?.open_revisions || []).some(r =>
      r.items?.some(i => i.kind === "product" && i.note === text.trim()));
    const status = $("stNoteState");
    status.textContent = error ? "未保存" : saving || text !== base.text ? "保存中…" : base.version ? "已保存" : "自动保存";
    status.classList.toggle("is-error", Boolean(error));
    $("stNoteCount").textContent = text.length + " / 600";
    $("stNoteError").hidden = !error;
    $("stNoteMessage").textContent = remote ? "其他人已修改笔记。服务器内容如下\n" + (remote.text || "（空白）") : error || "";
    $("stNoteUseServer").hidden = !remote;
    $("stNoteRetry").textContent = remote ? "保留我的" : "重试";
    send.disabled = state.saving || duplicate || !text.trim() || Boolean(error);
    send.querySelector("span").textContent = duplicate ? "已退回，待处理" : "退回给 Agent";
    send.classList.toggle("is-sent", duplicate);
  }

  function sync(note = current) {
    if (!note) return Promise.resolve(true);
    clearTimeout(note.timer);
    if (note.saving) return note.saving;
    if (note.error || note.text === note.base.text) return Promise.resolve(!note.error);
    note.saving = (async () => {
      try {
        while (note.text !== note.base.text) {
          const result = await api.saveReviewNote(note.platform, note.id, { ...note.base, text: note.text });
          note.base = result.review_note;
          if (current === note && state.workspace) state.workspace.review_note = note.base;
        }
      } catch (err) {
        note.error = err.message || "笔记保存失败，请重试。";
        if (err.code === "STUDIO_NOTE_VERSION_CONFLICT") {
          const latest = await api.getWorkspace(note.platform, note.id).catch(() => null);
          const remote = latest?.review_note;
          if (remote?.product_id === note.base.product_id) {
            if (remote.text === note.text) {
              note.base = remote;
              note.error = "";
            } else note.remote = remote;
          }
        }
      } finally {
        note.saving = null;
        backup(note);
        if (note === current) paint();
        else if (!note.error) sessions.delete(note.key);
        else showToast(`商品 ${note.id} 的笔记未保存，请切回核对。`, "warn");
      }
      return !note.error;
    })();
    return note.saving;
  }

  function open(workspace) {
    const key = ["studio-note", state.tenantId, state.profile?.user?.id, workspace.review_note.product_id].join(":");
    if (current && current.key !== key) {
      sync();
      if (!current.saving && !current.error) sessions.delete(current.key);
    }
    const base = workspace.review_note;
    let note = sessions.get(key);
    if (!note) {
      const { platform, platform_id: id } = workspace.product;
      note = { key, platform, id, base, text: base.text };
      sessions.set(key, note);
      try {
        const recovered = JSON.parse(sessionStorage.getItem(key));
        if (typeof recovered?.text === "string" && recovered.text.length <= 600 && recovered.text !== base.text) {
          note.text = recovered.text;
          if (recovered.version !== base.version) {
            note.remote = base;
            note.error = "笔记版本冲突";
          }
        }
      } catch { /* No recoverable draft. */ }
    } else if (!note.saving && !note.error && note.text === note.base.text && base.version > note.base.version) {
      note.base = base;
      note.text = base.text;
    }
    if (current !== note) {
      pending.open = false;
      $("stNote").scrollTop = 0;
      input.scrollTop = 0;
    }
    current = note;
    if (input.value !== note.text) input.value = note.text;
    $("stNoteId").textContent = workspace.product.cargo_number || note.id;
    $("stNoteId").title = note.id;
    if (!note.saving) backup(note);
    if (!note.error && note.text !== note.base.text) sync(note);
  }

  function render() {
    const ws = state.workspace;
    $("stNote").hidden = !ws;
    if (!ws) {
      sync();
      current = null;
      input.value = "";
      return;
    }
    if (!ws.review_note) {
      current = null;
      input.value = "";
      input.disabled = send.disabled = true;
      $("stNoteState").textContent = "服务未更新";
      $("stNoteError").hidden = pending.hidden = true;
      return;
    }
    input.disabled = false;
    open(ws);
    const revisions = ws.open_revisions || [];
    pending.hidden = !revisions.length;
    pending.querySelector("summary").textContent = "待处理 · " + revisions.length;
    $("stNoteTickets").innerHTML = revisions.map(rev => {
      const issues = rev.items.map(item => [
        item.kind === "product" ? "" : item.label || item.target,
        ...(item.tags || []), item.note
      ].filter(Boolean).join(" · ")).join("\n");
      return `<div class="note-ticket"><p>${esc(issues || rev.summary)}</p>
        <button type="button" class="mini-btn" data-revision="${esc(rev.id)}">复制 Agent 指令</button></div>`;
    }).join("");
    paint();
  }

  input.addEventListener("input", () => {
    const note = current;
    if (!note) return;
    note.text = input.value;
    if (!note.remote) note.error = "";
    backup(note);
    clearTimeout(note.timer);
    if (!note.error) note.timer = setTimeout(() => sync(note), 450);
    paint();
  });
  input.addEventListener("blur", () => sync());
  window.addEventListener("pagehide", () => sync());
  $("stNoteRetry").onclick = () => {
    if (current.remote) current.base = current.remote;
    current.remote = null;
    current.error = "";
    backup(current);
    sync();
    paint();
  };
  $("stNoteUseServer").onclick = () => {
    current.text = input.value = current.remote.text;
    $("stNoteRetry").click();
  };
  send.onclick = async () => {
    const note = current;
    if (!note || send.disabled) return;
    input.readOnly = true;
    send.disabled = true;
    try {
      if (await sync(note) && current === note && !note.error) await onSend(note.text.trim());
    } finally {
      input.readOnly = false;
      paint();
    }
  };
  pending.addEventListener("click", async event => {
    const id = event.target.closest("button")?.dataset.revision;
    if (!id) return;
    const command = `请处理这张商品修单，运行 starspace feedback --rev ${id} --json 查看笔记，修改时带上 --revision ${id}。`;
    try {
      await navigator.clipboard.writeText(command);
      showToast("已复制 Agent 指令");
    } catch {
      showToast("复制失败，请检查剪贴板权限。", "err");
    }
  });
  return { render, sync, paint };
}
