/* 德州扑克前端逻辑（vanilla JS） */
"use strict";

const $ = (sel) => document.querySelector(sel);

const PHASE_NAMES = {
  waiting: "等待中", preflop: "翻牌前", flop: "翻牌", turn: "转牌",
  river: "河牌", showdown: "摊牌",
};

const state = {
  ws: null,
  room: null,
  data: null,        // 最近一次服务端状态
  mySeat: -1,
  raiseTo: 0,
  timerId: null,
  joined: false,
};

/* ---------------- 工具 ---------------- */

function toast(msg, ok = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.className = ok ? "ok" : "";
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 2600);
}

function suitInfo(card) {
  // "As" -> {rank:"A", suit:"s", symbol:"♠", red:false}
  const rank = card[0] === "T" ? "10" : card[0];
  const suit = card[1];
  const symbol = { s: "♠", h: "♥", d: "♦", c: "♣" }[suit];
  return { rank, suit, symbol, red: suit === "h" || suit === "d" };
}

function cardEl(card, small = false) {
  const div = document.createElement("div");
  if (!card) {
    div.className = "card back" + (small ? " small" : "");
    return div;
  }
  const info = suitInfo(card);
  div.className = `card ${info.red ? "red" : "black"}${small ? " small" : ""}`;
  div.innerHTML = `<span class="rank">${info.rank}</span>` +
    `<span class="big-suit">${info.symbol}</span>` +
    `<span class="suit">${info.symbol}</span>`;
  return div;
}

function fmtChips(n) { return Number(n).toLocaleString("en-US"); }

/* ---------------- WebSocket ---------------- */

function connect(room, name) {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: "join", room, name }));
    state.joined = true;
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "state") {
      if (!state.data) {           // 首次收到状态，切换到牌桌界面
        $("#login-screen").hidden = true;
        $("#game-screen").hidden = false;
        rescaleTable();
        renderChat(msg.chat);
      }
      state.data = msg;
      state.mySeat = msg.you ? msg.you.seat : -1;
      render();
    } else if (msg.type === "chat") {
      appendChatNode(msg.name, msg.text);
    } else if (msg.type === "error") {
      toast(msg.message);
    }
  };
  ws.onclose = () => {
    if (!state.joined) return;
    state.joined = false;
    toast("与服务器断开连接，请刷新页面重试");
  };
  ws.onerror = () => {};
}

function send(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
  }
}

/* ---------------- 渲染 ---------------- */

function seatPos(index, count) {
  // 座位均匀分布在椭圆上，索引 0 固定在正下方（自己）
  const cx = 500, cy = 250;
  const rx = 425, ry = 205;
  const angle = Math.PI / 2 + (index * 2 * Math.PI) / count;
  return { x: cx + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) };
}

function render() {
  const d = state.data;
  if (!d) return;
  $("#room-code").textContent = d.room.toUpperCase();
  $("#hand-no").textContent = d.hand_no > 0 ? `第 ${d.hand_no} 手` : "";
  $("#me-chips").textContent = d.you ? `我的筹码 ${fmtChips(d.you.chips)}` : "";
  $("#phase-badge").textContent = PHASE_NAMES[d.phase] || d.phase;
  $("#pot").textContent = d.pot > 0 ? `底池 ${fmtChips(d.pot)}` : "";

  renderCommunity(d);
  renderSeats(d);
  renderAction(d);
  renderLeaderboard(d.leaderboard);
  renderLog(d);
}

function renderCommunity(d) {
  // 5 个持久槽位: 只在牌面变化时替换节点, 避免整桌刷新感
  const box = $("#community");
  if (box.children.length !== 5) {
    box.innerHTML = "";
    for (let i = 0; i < 5; i++) box.appendChild(document.createElement("div"));
  }
  const comm = d.community;
  for (let i = 0; i < 5; i++) {
    const slot = box.children[i];
    const want = comm[i] || null;
    const sig = want || "empty";
    if (slot.dataset.sig === sig) continue;
    slot.dataset.sig = sig;
    const card = cardEl(want, false);
    if (!want) card.style.opacity = ".15";
    slot.replaceChildren(card);
  }
}

const seatEls = {};   // seat -> 持久化座位节点

function renderSeats(d) {
  const seats = d.players.filter(Boolean);
  const box = $("#seats");
  const myIdx = seats.findIndex((p) => p.seat === state.mySeat);
  const ordered = seats
    .map((p, i) => ({ p, order: (i - myIdx + seats.length) % seats.length }))
    .sort((a, b) => a.order - b.order);

  // 移除已消失的座位（被踢出/离开）
  for (const key of Object.keys(seatEls)) {
    if (!seats.some((p) => p.seat === Number(key))) {
      seatEls[key].root.remove();
      delete seatEls[key];
    }
  }

  for (const { p, order } of ordered) {
    const pos = seatPos(order, seats.length);
    let el = seatEls[p.seat];
    if (!el) {
      const root = document.createElement("div");
      root.className = "seat";
      root.innerHTML =
        `<div class="cards"></div>` +
        `<div class="plate"><div class="badges"></div><div class="name"></div>` +
        `<div class="chips"></div></div>` +
        `<div class="hand-desc" hidden></div>` +
        `<div class="won" hidden></div>` +
        `<div class="bet-chip" hidden></div>`;
      box.appendChild(root);
      el = seatEls[p.seat] = {
        root,
        cardsBox: root.querySelector(".cards"),
        plate: root.querySelector(".plate"),
        desc: root.querySelector(".hand-desc"),
        won: root.querySelector(".won"),
        bet: root.querySelector(".bet-chip"),
        cls: null, left: null, top: null, sigCards: null,
      };
    }

    // 类名/位置: 仅在变化时更新, 避免动画重启
    const cls = "seat" +
      (p.is_turn ? " turn" : "") +
      (p.folded ? " folded" : "") +
      (p.won > 0 ? " winner" : "") +
      (order === 0 ? " south" : "");
    if (el.cls !== cls) { el.root.className = cls; el.cls = cls; }
    if (el.left !== pos.x || el.top !== pos.y) {
      el.root.style.left = pos.x + "px";
      el.root.style.top = pos.y + "px";
      el.left = pos.x; el.top = pos.y;
    }

    // 底牌: 签名不变则不动 DOM（不发牌动画）
    let sig = "none";
    if (p.in_hand && p.cards && p.cards.length) sig = "face:" + p.cards.join(",");
    else if (p.in_hand && !p.folded) sig = "back:2";
    if (el.sigCards !== sig) {
      el.sigCards = sig;
      el.cardsBox.replaceChildren();
      if (sig.startsWith("face:")) {
        p.cards.forEach((c) => el.cardsBox.appendChild(cardEl(c, true)));
      } else if (sig === "back:2") {
        el.cardsBox.appendChild(cardEl(null, true));
        el.cardsBox.appendChild(cardEl(null, true));
      }
    }

    // 铭牌
    let badges = "";
    if (p.is_dealer) badges += `<span class="badge dealer">D</span>`;
    if (p.all_in) badges += `<span class="badge allin">全下</span>`;
    if (!p.connected) badges += `<span class="badge off">离线</span>`;
    if (p.folded && p.in_hand) badges += `<span class="badge off">弃牌</span>`;
    el.plate.innerHTML =
      `<div class="badges">${badges}</div>` +
      `<div class="name">${escapeHtml(p.name)}${p.seat === state.mySeat ? "（我）" : ""}</div>` +
      `<div class="chips">💰 ${fmtChips(p.chips)}</div>`;

    // 描述/赢家/下注额
    if (p.hand_desc) {
      el.desc.textContent = p.hand_desc;
      el.desc.hidden = false;
    } else el.desc.hidden = true;
    if (p.won > 0) {
      el.won.textContent = `+${fmtChips(p.won)}`;
      el.won.hidden = false;
    } else el.won.hidden = true;
    if (p.bet > 0) {
      el.bet.textContent = `⊙ ${fmtChips(p.bet)}`;
      el.bet.hidden = false;
    } else el.bet.hidden = true;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

/* ---------------- 行动栏 ---------------- */

function renderAction(d) {
  const controls = $("#action-controls");
  const status = $("#action-status");
  const rebuy = $("#btn-rebuy");
  const autoBtn = $("#btn-auto");
  const you = d.you;

  rebuy.hidden = !(you && you.can_rebuy);
  autoBtn.textContent = you && you.auto ? "托管: 开" : "托管: 关";
  autoBtn.classList.toggle("auto-on", !!(you && you.auto));
  autoBtn.hidden = !you;

  if (!you || !you.can_act) {
    controls.hidden = true;
    if (you && you.can_rebuy) {
      status.textContent = "你已输光筹码，等待下一手开始后可补充筹码。";
    } else if (d.phase === "waiting") {
      status.textContent = `等待玩家加入（至少 2 人开局）· 盲注 ${d.sb}/${d.bb}`;
    } else if (you && !you.in_hand && d.phase !== "showdown") {
      status.textContent = "你在观战，下一手自动加入。";
    } else {
      status.textContent = d.phase === "showdown" ? "本手结束，稍后自动开始下一手…" : "等待其他玩家行动…";
    }
    stopTimer();
    return;
  }

  controls.hidden = false;
  status.textContent = you.auto ? "托管中，将自动决策：强牌下大注，其余跟注或弃牌（也可手动操作）…" : "";
  const callAmount = you.call_amount;

  $("#btn-check").hidden = callAmount > 0;
  $("#btn-call").hidden = callAmount === 0;
  $("#btn-call").textContent = callAmount >= you.chips
    ? `全下跟注 ${fmtChips(you.chips)}`
    : `跟注 ${fmtChips(callAmount)}`;

  const raiseBtn = $("#btn-raise");
  raiseBtn.hidden = !you.can_raise;
  $("#raise-panel").style.display = you.can_raise ? "flex" : "none";

  if (you.can_raise) {
    const slider = $("#raise-slider");
    const step = d.sb;
    slider.min = Math.ceil(you.min_raise_to / step) * step;
    slider.max = Math.floor(you.max_raise_to / step) * step;
    if (!state.raiseTo || state.raiseTo < you.min_raise_to || state.raiseTo > you.max_raise_to) {
      state.raiseTo = you.min_raise_to;
    }
    slider.value = state.raiseTo;
    updateRaiseUI(you, d);
  }
  startTimer(d.turn_deadline, d.turn_total || 30);
}

function updateRaiseUI(you, d) {
  state.raiseTo = Math.round(state.raiseTo / d.sb) * d.sb;
  state.raiseTo = Math.max(you.min_raise_to, Math.min(you.max_raise_to, state.raiseTo));
  $("#raise-slider").value = state.raiseTo;
  $("#raise-label").textContent = fmtChips(state.raiseTo);
  $("#raise-value").textContent = `加注到 ${fmtChips(state.raiseTo)}` +
    (state.raiseTo >= you.max_raise_to ? "（全下）" : "");
}

function startTimer(deadline, total) {
  stopTimer();
  const fill = $("#turn-timer-fill");
  total = total || 30;
  const tick = () => {
    const remain = deadline - Date.now() / 1000;
    const ratio = Math.max(0, Math.min(1, remain / total));
    fill.style.transform = `scaleX(${ratio})`;
    if (ratio <= 0) stopTimer();
  };
  tick();
  state.timerId = setInterval(tick, 200);
}

function stopTimer() {
  if (state.timerId) clearInterval(state.timerId);
  state.timerId = null;
}

/* ---------------- 排行榜 ---------------- */

const MEDALS = ["🥇", "🥈", "🥉"];

function renderLeaderboard(rows) {
  const table = $("#leaderboard");
  table.innerHTML =
    "<tr><th>玩家</th><th>净胜</th><th>筹码</th><th>手数</th></tr>";
  (rows || []).forEach((r, i) => {
    const tr = document.createElement("tr");
    if (r.name === (state.data && state.data.you && state.data.you.name)) tr.className = "me";
    if (!r.online) tr.classList.add("off");
    const cls = r.net > 0 ? "net-pos" : r.net < 0 ? "net-neg" : "net-zero";
    const sign = r.net > 0 ? "+" : "";
    const name = (MEDALS[i] || `${i + 1}.`) + " " + r.name + (r.online ? "" : " ·");
    tr.innerHTML =
      `<td class="rank" title="${escapeHtml(r.name)}">${escapeHtml(name)}</td>` +
      `<td class="${cls}">${sign}${fmtChips(r.net)}</td>` +
      `<td>${fmtChips(r.chips)}</td>` +
      `<td>${r.hands}</td>`;
    table.appendChild(tr);
  });
}

/* ---------------- 日志（增量追加） ---------------- */

const logState = { count: 0, first: null };

function renderLog(d) {
  const box = $("#log-list");
  const logs = d.logs;
  // 服务端只发最近 60 条: 首条相同且未变短 → 增量追加; 否则全量重建
  const sameBase = logState.count > 0 && logState.first === logs[0] &&
    logs.length >= logState.count;
  if (!sameBase) {
    box.innerHTML = "";
    logState.count = 0;
  }
  logState.first = logs[0] ?? null;
  let appended = false;
  for (let i = logState.count; i < logs.length; i++) {
    const div = document.createElement("div");
    if (logs[i].startsWith("——")) div.className = "sep";
    div.textContent = logs[i];
    box.appendChild(div);
    appended = true;
  }
  logState.count = logs.length;
  if (appended) box.scrollTop = box.scrollHeight;
}

/* ---------------- 聊天 ---------------- */

function appendChatNode(name, text) {
  const box = $("#chat-list");
  const div = document.createElement("div");
  div.className = "chat-msg" +
    (state.data && state.data.you && state.data.you.name === name ? " self" : "");
  const b = document.createElement("b");
  b.textContent = name;
  div.appendChild(b);
  div.appendChild(document.createTextNode("：" + text));
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function renderChat(messages) {
  $("#chat-list").innerHTML = "";
  (messages || []).forEach((m) => appendChatNode(m.name, m.text));
}

function sendChat() {
  const input = $("#chat-input");
  const text = input.value.trim();
  if (!text || !state.joined) return;
  send({ type: "chat", text });
  input.value = "";
  input.focus();
}

$("#btn-chat-send").addEventListener("click", sendChat);
$("#chat-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendChat();
});

/* ---------------- 桌面缩放 ---------------- */

function rescaleTable() {
  const wrap = $("#table-wrap");
  if (!wrap.clientWidth || !wrap.clientHeight) return;   // 界面尚未显示
  const scale = Math.max(0.25, Math.min(
    1,
    (wrap.clientWidth - 8) / 1000,
    (wrap.clientHeight - 8) / 560
  ));
  $("#table-scale").style.transform = `scale(${scale})`;
  $("#table-scale").style.height = `${560 * scale}px`;
  $("#table-scale").style.width = `${1000 * scale}px`;
}
window.addEventListener("resize", rescaleTable);

/* ---------------- 事件绑定 ---------------- */

function randomCode() {
  const words = ["sun", "moon", "star", "lake", "wind", "tiger", "eagle", "panda", "river", "cloud"];
  const w = words[Math.floor(Math.random() * words.length)];
  const n = Math.floor(100 + Math.random() * 900);
  return `${w}-${n}`;
}

function doJoin() {
  const name = $("#input-name").value.trim();
  const room = $("#input-room").value.trim().toLowerCase();
  const err = $("#login-error");
  err.hidden = true;
  if (!name) { err.textContent = "请输入昵称"; err.hidden = false; return; }
  if (!room || room.length < 2) { err.textContent = "请输入至少 2 个字符的房间口令"; err.hidden = false; return; }
  connect(room, name);
}

$("#btn-join").addEventListener("click", doJoin);
$("#input-room").addEventListener("keydown", (e) => { if (e.key === "Enter") doJoin(); });
$("#input-name").addEventListener("keydown", (e) => { if (e.key === "Enter") doJoin(); });
$("#btn-random-room").addEventListener("click", () => {
  $("#input-room").value = randomCode();
});

function sendAction(action, amount) {
  send({ type: "action", action, amount });
  stopTimer();
}

$("#btn-fold").addEventListener("click", () => sendAction("fold"));
$("#btn-check").addEventListener("click", () => sendAction("check"));
$("#btn-call").addEventListener("click", () => sendAction("call"));
$("#btn-raise").addEventListener("click", () => sendAction("raise", state.raiseTo));

$("#raise-slider").addEventListener("input", (e) => {
  const d = state.data;
  if (!d || !d.you) return;
  state.raiseTo = parseInt(e.target.value, 10);
  updateRaiseUI(d.you, d);
});

document.querySelectorAll(".preset").forEach((btn) => {
  btn.addEventListener("click", () => {
    const d = state.data;
    if (!d || !d.you || !d.you.can_raise) return;
    const you = d.you;
    const pot = d.pot + you.call_amount;
    let target;
    switch (btn.dataset.preset) {
      case "min": target = you.min_raise_to; break;
      case "half": target = d.current_bet + Math.round(pot * 0.5); break;
      case "pot": target = d.current_bet + pot; break;
      case "allin": target = you.max_raise_to; break;
    }
    state.raiseTo = target;
    updateRaiseUI(you, d);
  });
});

$("#btn-rebuy").addEventListener("click", () => send({ type: "rebuy" }));

$("#btn-auto").addEventListener("click", () => {
  const you = state.data && state.data.you;
  if (!state.joined || !you) return;
  send({ type: "auto", on: !you.auto });
  toast(you.auto ? "已关闭托管" : "已开启托管，将自动决策", true);
});

$("#btn-leave").addEventListener("click", () => location.reload());

$("#room-chip").addEventListener("click", () => {
  const code = $("#room-code").textContent;
  navigator.clipboard?.writeText(code)
    .then(() => toast(`已复制口令「${code}」`, true))
    .catch(() => {});
});

// 预填上次使用的昵称/房间
$("#input-name").value = localStorage.getItem("poker-name") || "";
$("#input-room").value = localStorage.getItem("poker-room") || "";
$("#btn-join").addEventListener("click", () => {
  localStorage.setItem("poker-name", $("#input-name").value.trim());
  localStorage.setItem("poker-room", $("#input-room").value.trim());
});

rescaleTable();
