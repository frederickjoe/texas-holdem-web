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
  tableScale: 1,     // #table-scale 当前缩放(筹码坐标换算用)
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
  // 坐标系: #table-inner 内边盒(与 #chip-layer 同一坐标系)
  const cx = 530, cy = 290;
  const rx = 488, ry = 252;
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
  chipSync(d);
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
    const out = p.chips === 0 && !p.in_hand;   // 输光出局(参战全下者 chips 也是 0, 但 in_hand)
    const cls = "seat" +
      (p.is_turn ? " turn" : "") +
      (p.folded ? " folded" : "") +
      (out ? " out" : "") +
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
    if (out) badges += `<span class="badge off">出局</span>`;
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

/* ---------------- 筹码系统 ----------------
 * 每枚筹码都是持久实体({id,denom,el,x,y}), 底池筹码只通过"下注飞行"累积,
 * 绝不根据底池金额重新生成; 结算时同一批实体逐枚飞向赢家。
 * 坐标系: #chip-layer(#table-inner 内边盒), 与 seatPos 相同。 */

const CHIP_DENOMS = [500, 100, 50, 20, 10, 5];
const CHIP_COLORS = {
  500: "#E1B12C", 100: "#C0392B", 50: "#2E9E5B",
  20: "#2E6FD9", 10: "#222222", 5: "#4A4A4A", 1: "#8A8A8A",
};
const CHIP_SIZE = 30;                      // 所有面额筹码统一大小
const TABLE_CENTER = { x: 530, y: 292 };   // #table-inner 内边盒中心

const chipModel = {
  seq: 0,
  handNo: 0,
  seededHand: -1,
  initDone: false,
  winFlying: false,
  pendingFlights: 0,       // 正在飞行的筹码数(任何动画期间跳过对账重建)
  pot: [],                 // [{id,denom,el,x,y}] 筹码区里的持久实体
  flying: new Set(),       // 飞行中的筹码实体
  seats: {},               // seat -> {list:[], sum}  玩家面前的筹码堆
  trackedBet: {},          // seat -> 上次见到的 total_bet
  pendingShowdown: null,   // 摊牌时还有筹码在飞: 存下状态, 等全部落定后补跑结算
};

function lightenHex(hex, f) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(c + (255 - c) * f);
  return `rgb(${mix(n >> 16 & 255)},${mix(n >> 8 & 255)},${mix(n & 255)})`;
}

/* 面额拆分: 贪心大面额优先, 5 的倍数一定拆尽; 余数用 1 面额灰筹码兜底 */
function decompose(amount) {
  const out = {};
  let rest = Math.max(0, Math.round(amount));
  for (const v of CHIP_DENOMS) {
    while (rest >= v) { out[v] = (out[v] || 0) + 1; rest -= v; }
  }
  if (rest > 0) out[1] = (out[1] || 0) + rest;
  return out;
}

function chipGradient(denom, rot) {
  const base = CHIP_COLORS[denom] || CHIP_COLORS[1];
  const spot = lightenHex(base, 0.55);
  const w = 0.30 * 180 / Math.PI;          // 色斑弧长 ≈ 17.19°(8 等分均匀分布)
  const parts = [];
  for (let i = 0; i < 8; i++) {
    const c = i * 45;
    parts.push(`${spot} ${c}deg ${c + w}deg`);
    parts.push(`${base} ${c + w}deg ${c + 45}deg`);
  }
  return `radial-gradient(circle, #f5f2e8 0 50%, rgba(0,0,0,0) 50.6%),` +
    `conic-gradient(from ${(rot - w / 2).toFixed(2)}deg, ${parts.join(",")})`;
}

function makeChipEl(denom) {
  const el = document.createElement("div");
  el.className = "chip";
  return el;
}

/* 正视图(圆形带面值) / 侧视图(扁条码堆) 双形态; 同一实体在两种形态间切换 */
function convertChipView(chip, side) {
  const el = chip.el;
  const s = CHIP_SIZE;
  el.replaceChildren();
  if (side) {
    el.className = "chip side";
    el.style.width = "30px";
    el.style.height = "9px";
    el.style.marginLeft = "-15px";
    el.style.marginTop = "-4.5px";
    const base = CHIP_COLORS[chip.denom] || CHIP_COLORS[1];
    el.style.setProperty("--cb", base);
    el.style.setProperty("--cs", lightenHex(base, 0.55));
    el.style.background = "";
  } else {
    el.className = "chip";
    el.style.width = s + "px";
    el.style.height = s + "px";
    el.style.marginLeft = el.style.marginTop = -s / 2 + "px";
    el.style.removeProperty("--cb");
    el.style.removeProperty("--cs");
    el.style.background = chipGradient(chip.denom, Math.random() * 360);
    if (chip.denom >= 5) {
      const v = document.createElement("span");
      v.className = "v";
      v.textContent = chip.denom;
      el.appendChild(v);
    }
  }
}

function placeChip(el, x, y) {
  el.style.left = x + "px";
  el.style.top = y + "px";
}

function newChip(denom, x, y, side = false) {
  const chip = { id: ++chipModel.seq, denom, el: makeChipEl(denom), x, y };
  convertChipView(chip, side);
  placeChip(chip.el, x, y);
  $("#chip-layer").appendChild(chip.el);
  return chip;
}

function removeChips(list) {
  for (const c of list) c.el.remove();
  list.length = 0;
}

/* 座位堆排布(侧视图): 大面额在底, 每摞 8 枚, 摞与摞、枚与枚轻微错开,
 * 像随手码放的自然钱堆; z 序与堆叠序一致 —— 上面的筹码盖住下面的 */
function layoutPile(pile) {
  pile.list.sort((a, b) => b.denom - a.denom || a.id - b.id);
  const seed = (pile.list[0] ? pile.list[0].id : pile.seat) * 17;
  pile.list.forEach((c, i) => {
    const col = Math.floor(i / 8);
    // 摞的基准位置: 向右 20px/摞, 各摞带 ±3px 水平、±2px 垂直的固定抖动
    const colX = ((col * 29 + seed) % 7 - 3) * 1.1;
    const colY = ((col * 13 + seed) % 5 - 2) * 0.9;
    // 摞内每枚: ±1.8px 水平错位, ±0.6px 垂直错位(基于筹码 id 稳定不跳)
    const jx = ((c.id * 37) % 5 - 2) * 0.9;
    const jy = ((c.id * 53) % 3 - 1) * 0.6;
    c.x = pile.ax + col * 20 + colX + jx;
    c.y = pile.ay + colY - (i % 8) * 4.5 + jy;
    placeChip(c.el, c.x, c.y);
    c.el.style.zIndex = String(i);          // 底部筹码在最下层
  });
}

/* ---------- 几何 ---------- */

function potZoneRect() {
  const layer = $("#chip-layer"), zone = $("#chip-zone");
  const lr = layer.getBoundingClientRect(), zr = zone.getBoundingClientRect();
  const s = state.tableScale || 1;
  const pad = 16;                     // 筹码半径 + 一点余量
  const radius = parseFloat(getComputedStyle(zone).borderTopLeftRadius) || 0;
  return {
    cx: ((zr.left + zr.width / 2) - lr.left) / s,
    cy: ((zr.top + zr.height / 2) - lr.top) / s,
    rx: Math.max(0, (zr.width / s) / 2 - pad),
    ry: Math.max(0, (zr.height / s) / 2 - pad),
    cr: Math.max(0, radius - pad),     // 内缩后的圆角半径
  };
}

/* 座位筹码堆锚点: 实测铭牌位置 —— 堆贴在铭牌右侧、底边与铭牌下缘对齐;
 * 座位本身靠右缘时(堆会伸出桌外)自动翻到铭牌左侧 */
function seatPileCenter(seat) {
  const el = seatEls[seat];
  if (!el || !el.plate) return TABLE_CENTER;
  const layer = $("#chip-layer");
  const pr = el.plate.getBoundingClientRect();
  const lr = layer.getBoundingClientRect();
  const s = state.tableScale || 1;
  const right = (pr.right - lr.left) / s;
  const bottom = (pr.bottom - lr.top) / s;
  const flip = right > lr.width / s - 70;     // 铭牌已贴近桌右缘
  return {
    x: flip ? (pr.left - lr.left) / s - 10 : right + 10,
    y: bottom - 10,
  };
}

function scatterPoint(center, jx, jy) {
  return {
    x: center.x + (Math.random() * 2 - 1) * jx,
    y: center.y + (Math.random() * 2 - 1) * jy,
  };
}

/* 筹码区落点: 圆角矩形内近似均匀撒点(角落用扇形裁剪) */
function potLandingPoint(zone) {
  const { rx, ry, cr } = zone;
  const qx = Math.max(0, rx - cr), qy = Math.max(0, ry - cr);
  for (let i = 0; i < 12; i++) {
    const x = (Math.random() * 2 - 1) * rx;
    const y = (Math.random() * 2 - 1) * ry;
    if (Math.abs(x) <= qx || Math.abs(y) <= qy) {
      return { x: zone.cx + x, y: zone.cy + y };
    }
    const dx = Math.abs(x) - qx, dy = Math.abs(y) - qy;
    if (dx * dx + dy * dy <= cr * cr) {
      return { x: zone.cx + x, y: zone.cy + y };
    }
  }
  // 极端情况下退回到圆角内的安全矩形
  return {
    x: zone.cx + (Math.random() * 2 - 1) * qx,
    y: zone.cy + (Math.random() * 2 - 1) * qy,
  };
}

/* ---------- 取筹码(带找零) ---------- */

function sumChips(list) { return list.reduce((s, c) => s + c.denom, 0); }

/* 从座位堆取 amount: 优先精确面额组合; 否则"桌面兑换"——
 * 拿出的超额筹码就地换成(下注额 + 找零)的精确面额, 飞入底池的永远恰好等于下注额 */
function takeChips(pile, amount) {
  const want = decompose(amount);
  const used = new Set();
  let exact = true;
  for (const [d, cnt] of Object.entries(want)) {
    for (let k = 0; k < cnt; k++) {
      const idx = pile.list.findIndex((c, i) => c.denom === Number(d) && !used.has(i));
      if (idx < 0) { exact = false; break; }
      used.add(idx);
    }
    if (!exact) break;
  }
  if (exact) {
    const taken = [...used].map((i) => pile.list[i]);
    pile.list = pile.list.filter((_, i) => !used.has(i));
    pile.sum -= amount;
    for (const c of taken) convertChipView(c, false);   // 押出去: 翻成正视图
    layoutPile(pile);
    return taken;
  }
  // 兑换: 小面额优先凑出 ≥ amount 的一组
  let sum = 0;
  const overshoot = [];
  for (const c of [...pile.list].sort((a, b) => a.denom - b.denom)) {
    if (sum >= amount) break;
    overshoot.push(c);
    sum += c.denom;
  }
  if (sum < amount) {                    // 堆不足(异常兜底): 全部押上
    for (const c of pile.list) if (!overshoot.includes(c)) overshoot.push(c);
    sum = pile.sum;
    pile.list.length = 0;
    pile.sum = 0;
    for (const c of overshoot) convertChipView(c, false);
    return overshoot;
  }
  for (const c of overshoot) {           // 超额筹码交出去(兑换掉)
    pile.list.splice(pile.list.indexOf(c), 1);
    c.el.remove();
  }
  pile.sum -= sum;
  const change = sum - amount;           // 找零放回座位(侧视图入摞)
  for (const [d, cnt] of Object.entries(decompose(change))) {
    for (let k = 0; k < cnt; k++) {
      const p = scatterPoint(seatPileCenter(pile.seat), 30, 12);
      pile.list.push(newChip(Number(d), p.x, p.y, true));
    }
  }
  pile.sum += change;
  layoutPile(pile);
  const flying = [];                     // 下注额的精确面额, 从堆里飞出
  for (const [d, cnt] of Object.entries(decompose(amount))) {
    for (let k = 0; k < cnt; k++) {
      const p = scatterPoint(seatPileCenter(pile.seat), 26, 10);
      flying.push(newChip(Number(d), p.x, p.y, false));
    }
  }
  return flying;
}

/* ---------- 座位堆 / 底池种子 ---------- */

function buildPile(seat, chips) {
  const old = chipModel.seats[seat];
  if (old) { removeChips(old.list); }
  const anchor = seatPileCenter(seat);
  const el = seatEls[seat];
  if (!el || el.left == null) { delete chipModel.seats[seat]; return; }
  const pile = chipModel.seats[seat] = { seat, list: [], sum: 0, ax: anchor.x, ay: anchor.y };
  for (const [d, cnt] of Object.entries(decompose(chips))) {
    for (let k = 0; k < cnt; k++) {
      pile.list.push(newChip(Number(d), anchor.x, anchor.y, true));
      pile.sum += Number(d);
    }
  }
  layoutPile(pile);
}

/* 从底池实体里取出面额尽量等于 amount 的一组(退款/回补用) */
function takeFromPot(amount) {
  const want = decompose(amount);
  const taken = [];
  for (const [d, cnt] of Object.entries(want)) {
    for (let k = 0; k < cnt; k++) {
      const idx = chipModel.pot.findIndex((c) => c.denom === Number(d));
      if (idx < 0) break;
      taken.push(chipModel.pot.splice(idx, 1)[0]);
    }
  }
  let sum = sumChips(taken);
  while (sum < amount && chipModel.pot.length) {
    const c = chipModel.pot.pop();
    taken.push(c);
    sum += c.denom;
  }
  return taken;
}

/* ---------- 飞行动画 ---------- */

function trackFlight(chip) {
  chipModel.flying.add(chip);
  chip.el.style.zIndex = "1000";          // 飞行筹码在最上层
  chipModel.pendingFlights++;
}

function flightDone(chip, dest) {
  chipModel.flying.delete(chip);
  chipModel.pendingFlights = Math.max(0, chipModel.pendingFlights - 1);
  chip.el.getAnimations().forEach((a) => a.cancel());   // 解除 fill 对 left/top 的锁定
  if (dest === "pot") {
    if (chip.handNo !== chipModel.handNo) {
      chip.el.remove();                                 // 跨手牌的迟到筹码
    } else {
      chip.el.style.zIndex = String(100 + chipModel.pot.length);  // 后落者盖上
      chipModel.pot.push(chip); placeChip(chip.el, chip.x, chip.y);
    }
  } else if (dest) {
    convertChipView(chip, true);                        // 落入座位堆: 翻回侧视图
    placeChip(chip.el, chip.x, chip.y);
    dest.list.push(chip);
    dest.sum += chip.denom;
    layoutPile(dest);
    chip.el.animate([{ transform: "scale(1.25)", opacity: .7 }, { transform: "scale(1)", opacity: 1 }],
      { duration: 160, easing: "ease-out" });
  } else {
    chip.el.remove();
  }
  // 最后一枚在飞筹码落定: 摊牌/退款曾因底池残缺被推迟, 此刻筹码已齐, 补跑
  if (chipModel.pendingFlights === 0 && chipModel.pendingShowdown) {
    const dw = chipModel.pendingShowdown;
    chipModel.pendingShowdown = null;
    if (dw.hand_no === chipModel.handNo) chipSync(dw);
  }
}

/* 直线 + 弧顶 + 逐枚错开; 到达后由 onArrive 决定去向 */
function animateFlight(chip, to, dur, delay, onArrive) {
  const from = { x: chip.x, y: chip.y };
  const mx = (from.x + to.x) / 2, my = (from.y + to.y) / 2;
  const dx = to.x - from.x, dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  const arc = Math.min(70, 22 + len * 0.12) * (Math.random() < 0.5 ? 1 : -1);
  const apex = { x: mx - dy / len * arc, y: my + dx / len * arc };
  chip.x = to.x; chip.y = to.y;           // 实体坐标更新为落点
  placeChip(chip.el, from.x, from.y);
  const anim = chip.el.animate([
    { left: `${from.x}px`, top: `${from.y}px`, transform: "scale(1)", offset: 0,
      easing: "cubic-bezier(.45,.05,.65,.35)" },
    { left: `${apex.x}px`, top: `${apex.y}px`, transform: "scale(1.08)", offset: 0.5,
      easing: "cubic-bezier(.35,.4,.55,1)" },
    { left: `${to.x}px`, top: `${to.y}px`, transform: "scale(1)", offset: 1 },
  ], { duration: dur, delay, fill: "both" });
  anim.onfinish = () => onArrive(chip);
}

/* 下注: 座位堆 → 筹码区 */
function flyBetToPot(p, delta) {
  const zone = potZoneRect();
  let pile = chipModel.seats[p.seat];
  if (!pile && seatEls[p.seat] && seatEls[p.seat].left != null) {
    buildPile(p.seat, p.chips + delta);       // 中途进房: 先补建"下注前"的堆
    pile = chipModel.seats[p.seat];
  }
  if (!pile || pile.sum <= 0) { chipModel.trackedBet[p.seat] = p.total_bet; return; }
  const chips = takeChips(pile, Math.min(delta, pile.sum));
  const n = chips.length;
  chips.forEach((c, i) => {
    c.handNo = chipModel.handNo;
    trackFlight(c);
    const land = potLandingPoint(zone);
    animateFlight(c, land, 560, i * Math.min(45, 400 / n), (chip) => flightDone(chip, "pot"));
  });
}

/* 退款(未被跟注的部分): 筹码区 → 座位堆 */
function flyPotToSeat(seat, amount) {
  const pile = chipModel.seats[seat];
  if (!pile) return;
  const chips = takeFromPot(amount);
  chips.forEach((c, i) => {
    trackFlight(c);
    const land = scatterPoint(seatPileCenter(seat), 30, 12);
    animateFlight(c, land, 560, i * 40, (chip) => flightDone(chip, pile));
  });
}

/* 结算: 底池所有筹码按 won 分配, 逐枚飞向各位赢家 */
function flyPotToWinners(winners, handNo) {
  chipModel.winFlying = true;
  const pot = chipModel.pot;
  // 贪心均分: 筹码按面额降序, 每枚分给"剩余需求"最大的赢家;
  // 单赢家=全拿, 面额恰好可拆时分毫不错, 否则偏差最小(对账兜底)
  const ordered = [...winners].sort((a, b) => b.won - a.won);
  const alloc = ordered.map((w) => ({ seat: w.seat, chips: [], need: w.won }));
  const sorted = [...pot].sort((a, b) => b.denom - a.denom);
  pot.length = 0;
  for (const c of sorted) {
    let best = alloc[0];
    for (const g of alloc) if (g.need > best.need) best = g;
    best.chips.push(c);
    best.need -= c.denom;
  }

  const groups = alloc.filter((g) => g.chips.length > 0);
  const n = groups.reduce((s, g) => s + g.chips.length, 0);
  const zone = potZoneRect();
  const totalMs = 1250;
  let gi = 0;
  for (const g of groups) {
    const pile = chipModel.seats[g.seat];
    const anchor = seatPileCenter(g.seat);
    const baseDelay = 900 + gi * Math.min(60, 1500 / Math.max(1, groups.length));
    g.chips.forEach((c, i) => {
      // 向日葵散开: 金角 137.508°, r 随序号外扩, y 轴压扁
      const th = (i * 137.508 + 30) * Math.PI / 180;
      const r = 34 + 13 * Math.sqrt(i + 1);
      const burst = {
        x: zone.cx + r * Math.cos(th),
        y: zone.cy + r * Math.sin(th) * 0.78,
      };
      const land = { x: anchor.x + (Math.random() * 2 - 1) * 26, y: anchor.y + (Math.random() * 2 - 1) * 11 };
      trackFlight(c);
      const delay = baseDelay + i * Math.min(18, 400 / Math.max(1, n));
      animateFlight(c, land, totalMs, delay, (chip) => {
        flightDone(chip, pile && chipModel.handNo === handNo ? pile : null);
        if (chipModel.pendingFlights === 0) chipModel.winFlying = false;
      });
    });
    gi++;
  }
}

/* ---------- 手牌重置与同步 ---------- */

function resetChipHand(handNo) {
  removeChips(chipModel.pot);
  for (const chip of chipModel.flying) chip.el.remove();
  chipModel.flying.clear();
  chipModel.pendingFlights = 0;
  chipModel.winFlying = false;
  chipModel.pendingShowdown = null;
  chipModel.handNo = handNo;
  chipModel.trackedBet = {};
  chipModel.seededHand = -1;
}   // 座位堆保留(玩家筹码跨手持续), 座位位移由对账逻辑重建

function chipSync(d) {
  if (!chipModel.initDone) {
    // 首次见到状态(进房/刷新): 不补动画, 直接对齐当前事实
    chipModel.initDone = true;
    chipModel.handNo = d.hand_no;
    for (const p of d.players) {
      if (p) chipModel.trackedBet[p.seat] = p.total_bet;
    }
  } else if (d.hand_no !== chipModel.handNo) {
    resetChipHand(d.hand_no);
    // 新手牌的盲注在状态里已生效: 以 0 为基准, 让它们从座位飞出去
    for (const p of d.players) {
      if (p) chipModel.trackedBet[p.seat] = 0;
    }
  }

  // 1) 座位集合对账: 消失的座位清堆
  for (const key of Object.keys(chipModel.seats)) {
    if (!d.players.some((p) => p && p.seat === Number(key))) {
      removeChips(chipModel.seats[key].list);
      delete chipModel.seats[key];
    }
  }
  for (const key of Object.keys(chipModel.trackedBet)) {
    if (!d.players.some((p) => p && p.seat === Number(key))) delete chipModel.trackedBet[key];
  }

  // 2) 筹码区在等待阶段不应有筹码(作废手牌等残留)
  if (d.phase === "waiting" && chipModel.pot.length && !chipModel.winFlying) {
    removeChips(chipModel.pot);
  }

  // 3) 下注/退款增量 → 飞行动画
  for (const p of d.players) {
    if (!p) continue;
    const prev = chipModel.trackedBet[p.seat];
    const delta = p.total_bet - prev;
    // 下注筹码还在空中时底池是残缺的: 退款推迟(从残缺底池取筹码会取错/超取)
    if (delta < 0 && !chipModel.winFlying && chipModel.pendingFlights > 0) {
      chipModel.pendingShowdown = d;     // trackedBet 保留旧值, 待落定后补跑
      continue;
    }
    if (delta > 0) {
      flyBetToPot(p, delta);
    } else if (delta < 0 && !chipModel.winFlying) {
      flyPotToSeat(p.seat, -delta);          // 未被跟注部分退回
    }
    chipModel.trackedBet[p.seat] = p.total_bet;
  }

  // 4) 进房/刷新时手牌已在进行中: 用一次性种子把当前底池实体化
  if (chipModel.seededHand !== d.hand_no && d.pot > 0 &&
      chipModel.pot.length === 0 && chipModel.flying.size === 0 &&
      ["preflop", "flop", "turn", "river"].includes(d.phase)) {
    chipModel.seededHand = d.hand_no;
    const zone = potZoneRect();
    for (const [dg, cnt] of Object.entries(decompose(d.pot))) {
      for (let k = 0; k < cnt; k++) {
        const p = potLandingPoint(zone);
        const chip = newChip(Number(dg), p.x, p.y);
        chip.el.style.zIndex = String(100 + chipModel.pot.length);
        chip.el.animate([{ transform: "scale(.3)", opacity: 0 }, { transform: "scale(1)", opacity: 1 }],
          { duration: 200, easing: "ease-out" });
        chipModel.pot.push(chip);
      }
    }
  }

  // 5) 结算: 底池实体逐枚飞向赢家(可多赢家)—— 必须先于座位堆对账,
  //    否则摊牌快照(筹码已含奖金)会先预建堆, 筹码飞入后重复计数。
  //    摊牌广播紧跟最后一记下注的广播(毫秒级), 筹码还在空中——此时按残缺
  //    底池分池, 迟到的筹码落定后会滞留筹码区。推迟: 存下状态, 由
  //    flightDone 在全部落定后补跑
  if (d.phase === "showdown" && !chipModel.winFlying) {
    if (chipModel.pendingFlights > 0) {
      chipModel.pendingShowdown = d;
    } else if (chipModel.pot.length > 0) {
      const winners = d.players.filter((p) => p && p.won > 0);
      if (winners.length > 0) flyPotToWinners(winners, d.hand_no);
    }
  }

  // 6) 座位堆对账(飞行全部落定后才重建; 进房首次也在此建堆)
  if (!chipModel.winFlying && chipModel.pendingFlights === 0) {
    for (const p of d.players) {
      if (!p) continue;
      if (!seatEls[p.seat] || seatEls[p.seat].left == null) continue;
      const pile = chipModel.seats[p.seat];
      const anchor = seatPileCenter(p.seat);
      const moved = pile && (Math.abs(pile.ax - anchor.x) > 2 || Math.abs(pile.ay - anchor.y) > 2);
      if (!pile || pile.sum !== p.chips || moved) buildPile(p.seat, p.chips);
    }
  }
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
    } else if (you && you.chips === 0 && !you.in_hand && d.phase !== "showdown") {
      status.textContent = "你已出局，摊牌阶段可补充筹码重新加入。";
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
    (wrap.clientWidth - 8) / 1200,
    (wrap.clientHeight - 8) / 680
  ));
  state.tableScale = scale;
  $("#table-scale").style.transform = `scale(${scale})`;
  $("#table-scale").style.height = `${680 * scale}px`;
  $("#table-scale").style.width = `${1200 * scale}px`;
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
