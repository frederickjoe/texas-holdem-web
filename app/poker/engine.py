"""德州扑克房间与游戏引擎（全部保存在内存中）。

结构:
- Player: 座位上的玩家状态
- Client: 一条 WebSocket 连接（绑定到某个 Player，支持断线重连）
- Room:   一张牌桌，内含异步任务 run() 驱动手牌流程
"""
import asyncio
import json
import os
import random
import time
import traceback

from .cards import best_of_seven, describe, make_deck
START_CHIPS = 1000
SMALL_BLIND = 10
BIG_BLIND = 20
TURN_SECONDS = 30
OFFLINE_ACT_SECONDS = 4   # 离线玩家行动宽限: 从断线时刻起这么多秒内自动过牌/弃牌
SHOWDOWN_SECONDS = 7
SHOWDOWN_SETTLE_DELAY = 2.0   # 摊牌亮牌后, 等待片刻再结算分池
AUTO_DELAY = 0.8          # 托管决策前的停顿(秒), 让界面有反应时间
AUTO_SIMS = 200           # 托管胜率估算的蒙特卡洛模拟次数
MAX_PLAYERS = max(2, min(12, int(os.environ.get("POKER_MAX_PLAYERS", "12"))))
LOG_LIMIT = 120
STREET_DELAY = 0.9
KICK_SECONDS = 8   # 断线宽限期，超过后下一局开始时移出座位


def estimate_equity(hole, community, opponents, sims=AUTO_SIMS):
    """蒙特卡洛估算胜率: 随机补全公共牌与对手手牌，平局按半胜计。返回 [0,1]。"""
    known = set(hole) | set(community)
    deck = [c for c in make_deck() if c not in known]
    need = 5 - len(community)
    if len(deck) < need + 2 * opponents:
        opponents = max(1, (len(deck) - need) // 2)
    wins = ties = 0
    for _ in range(sims):
        random.shuffle(deck)
        idx = 0
        full = community + deck[idx:idx + need]
        idx += need
        hero = best_of_seven(hole + full)[0]
        lose = tie = False
        for _o in range(opponents):
            oc = deck[idx:idx + 2]
            idx += 2
            score = best_of_seven(oc + full)[0]
            if score > hero:
                lose = True
                break
            if score == hero:
                tie = True
        if not lose:
            if tie:
                ties += 1
            else:
                wins += 1
    return (wins + 0.5 * ties) / sims


class Player:
    def __init__(self, seat: int, name: str):
        self.seat = seat
        self.name = name
        self.chips = START_CHIPS
        self.hole = []
        self.bet_street = 0      # 当前下注轮已投入
        self.bet_total = 0       # 本手牌累计投入
        self.folded = False
        self.all_in = False
        self.acted = False       # 本轮是否已行动
        self.in_hand = False     # 是否参与了当前手牌
        self.connected = False
        self.disconnected_at = None  # 断线时刻（超过 KICK_SECONDS 后下一局开始时移出）
        self.auto = False        # 托管: 由服务端按胜率自动跟注/弃牌
        self.hand_desc = None    # 摊牌时的牌型描述
        self.won = 0             # 本手牌赢取的筹码

    def reset_for_hand(self):
        self.hole = []
        self.bet_street = 0
        self.bet_total = 0
        self.folded = False
        self.all_in = False
        self.acted = False
        self.in_hand = True
        self.hand_desc = None
        self.won = 0

    def reset_street(self):
        self.bet_street = 0
        self.acted = False

    @property
    def playing(self) -> bool:
        return self.in_hand and not self.folded


class Client:
    """一条 WebSocket 连接，带独立发送队列，避免并发写入。"""

    def __init__(self, ws):
        self.ws = ws
        self.queue = asyncio.Queue()
        self.player = None
        self.sender_task = None

    def push(self, message: dict):
        self.queue.put_nowait(message)

    async def run_sender(self):
        try:
            while True:
                msg = await self.queue.get()
                await self.ws.send_text(json.dumps(msg, ensure_ascii=False))
        except asyncio.CancelledError:
            pass
        except Exception:
            pass  # 发送失败时由接收循环感知断开


class Room:
    def __init__(self, code: str):
        self.code = code
        self.seats = [None] * MAX_PLAYERS
        self.clients = []            # 所有在线连接
        self.hand_players = []       # 参与当前手牌的玩家
        self.phase = "waiting"       # waiting/preflop/flop/turn/river/showdown
        self.community = []
        self.deck = []
        self.dealer_seat = -1
        self.current_bet = 0
        self.min_raise = BIG_BLIND
        self.turn_seat = None
        self.turn_deadline = 0.0
        self.hand_no = 0
        self.logs = []
        self.chat = []               # [(昵称, 内容)] 最近 50 条
        self.stats = {}              # 排行榜: name -> {"bought","hands","last_chips"}
        self.action_future = None
        self.wake = asyncio.Event()
        self.last_activity = time.time()
        self.revealed = False     # 是否真正摊牌(弃牌获胜不亮牌)
        self.task = asyncio.create_task(self.run())

    def touch(self):
        """更新房间活跃时间(用于闲置回收)。"""
        self.last_activity = time.time()

    # ---------- 基础工具 ----------

    def occupied(self):
        return [p for p in self.seats if p is not None]

    def ready_players(self):
        return [p for p in self.seats if p is not None and p.chips > 0]

    def alive_count(self) -> int:
        return sum(1 for p in self.hand_players if p.playing)

    def log(self, text: str):
        self.logs.append(text)
        if len(self.logs) > LOG_LIMIT:
            self.logs = self.logs[-LOG_LIMIT:]

    def next_seat(self, seat: int, predicate=None) -> int:
        """从 seat 之后顺时针找第一个满足条件的座位，找不到返回 -1。"""
        for i in range(1, MAX_PLAYERS + 1):
            s = (seat + i) % MAX_PLAYERS
            p = self.seats[s]
            if p is not None and (predicate is None or predicate(p)):
                return s
        return -1

    # ---------- 连接管理 ----------

    def connect(self, ws, name: str) -> Client:
        name = name.strip()
        target = None
        reattach = False
        for p in self.occupied():
            if p.name == name:
                if p.connected:
                    # 抢占旧连接（例如页面刷新后立刻重连）
                    for c in list(self.clients):
                        if c.player is p:
                            c.player = None
                            self.clients.remove(c)
                    reattach = True
                target = p
                break
        if target is None:
            if len(self.occupied()) >= MAX_PLAYERS:
                raise ValueError(f"房间已满（最多 {MAX_PLAYERS} 人）")
            seat = next(i for i, s in enumerate(self.seats) if s is None)
            target = Player(seat, name)
            self.seats[seat] = target
            # 新座位 = 新买入, 计入排行榜
            entry = self.stats.setdefault(name, {"bought": 0, "hands": 0, "bank": 0})
            entry["bought"] += START_CHIPS
            entry["last_chips"] = START_CHIPS
        target.connected = True
        target.disconnected_at = None
        self.touch()
        client = Client(ws)
        client.player = target
        self.clients.append(client)
        self.log(f"「{name}」重新连接" if reattach else f"「{name}」加入了房间")
        if len(self.ready_players()) >= 2:
            self.wake.set()
        self.broadcast()
        return client

    def disconnect(self, client: Client):
        if client in self.clients:
            self.clients.remove(client)
        p = client.player
        if p is None:
            return
        client.player = None
        p.connected = False
        p.disconnected_at = time.time()
        self.log(f"「{p.name}」离开了房间")
        self.broadcast()

    def kick_offline_players(self) -> int:
        """移除断线超过宽限期的玩家（只在两局之间调用）。"""
        now = time.time()
        removed = 0
        for p in self.occupied():
            if p.connected or p.disconnected_at is None:
                continue
            if now - p.disconnected_at < KICK_SECONDS:
                continue
            # 手牌进行中的玩家不中途移除，等下一局
            if p.in_hand and self.phase in ("preflop", "flop", "turn", "river"):
                continue
            self.seats[p.seat] = None
            removed += 1
            entry = self.stats.setdefault(p.name, {"bought": 0, "hands": 0, "bank": 0})
            entry["bank"] += p.chips   # 离场带走桌上筹码(现金 out)
            self.log(f"「{p.name}」离线超时，已移出座位")
        return removed

    # ---------- 客户端消息 ----------

    def handle_message(self, client: Client, msg: dict):
        self.touch()
        p = client.player
        if p is None:
            client.push({"type": "error", "message": "连接已失效，请刷新页面重新加入"})
            return
        t = msg.get("type")
        if t == "action":
            self.submit_action(p, msg)
        elif t == "auto":
            p.auto = bool(msg.get("on"))
            self.log(f"「{p.name}」{'开启' if p.auto else '关闭'}托管")
            self.broadcast()
            # 若当前正轮到此玩家，立即触发托管决策
            if p.auto and self.turn_seat == p.seat and self.action_future \
                    and not self.action_future.done():
                asyncio.create_task(self._auto_act_later(p, self.action_future))
        elif t == "chat":
            text = str(msg.get("text", "")).strip()
            if text:
                self.push_chat(p.name, text[:100])
        elif t == "rebuy":
            if p.chips == 0 and self.phase in ("waiting", "showdown"):
                p.chips = START_CHIPS
                self.stats.setdefault(p.name, {"bought": 0, "hands": 0, "bank": 0})
                self.stats[p.name]["bought"] += START_CHIPS
                self.stats[p.name]["last_chips"] = p.chips
                self.log(f"「{p.name}」补充了 {START_CHIPS} 筹码")
                if len(self.ready_players()) >= 2:
                    self.wake.set()
                self.broadcast()
            else:
                client.push({"type": "error", "message": "当前不能补充筹码"})
        else:
            client.push({"type": "error", "message": f"未知消息类型: {t}"})

    def submit_action(self, p: Player, msg: dict):
        fut = self.action_future
        client = self._client_of(p)
        if fut is None or fut.done() or self.turn_seat != p.seat:
            if client:
                client.push({"type": "error", "message": "现在不是你的行动回合"})
            return

        def reject(message):
            if client:
                client.push({"type": "error", "message": message})

        act = msg.get("action")
        call_amount = self.current_bet - p.bet_street
        value = None
        if act == "fold":
            value = ("fold", 0)
        elif act == "check":
            if call_amount > 0:
                fut.set_result(("call", 0))  # 宽容处理: 过牌当成跟注
                return
            value = ("check", 0)
        elif act == "call":
            value = ("call", 0)
        elif act == "raise":
            try:
                target = int(msg.get("amount"))
            except (TypeError, ValueError):
                reject("加注金额格式错误")
                return
            max_to = p.bet_street + p.chips
            if target > max_to:
                target = max_to
            is_all_in = target >= max_to
            if target <= self.current_bet:
                reject("加注必须大于当前下注额")
                return
            if not is_all_in and target < self.current_bet + self.min_raise:
                reject(f"加注至少到 {self.current_bet + self.min_raise}（或全下 {max_to}）")
                return
            value = ("raise", target)
        else:
            reject(f"未知动作: {act}")
            return
        if value is not None:
            fut.set_result(value)

    def push_chat(self, name: str, text: str):
        self.chat.append((name, text))
        if len(self.chat) > 50:
            self.chat = self.chat[-50:]
        msg = {"type": "chat", "name": name, "text": text}
        for c in list(self.clients):
            c.push(msg)

    # ---------- 托管 ----------

    async def _auto_act_later(self, p: Player, fut):
        """托管: 停顿片刻后按胜率决策，手动操作优先。"""
        try:
            await asyncio.sleep(AUTO_DELAY)
            if fut.done():
                return
            action, amount = await self._auto_decide(p)
            if not fut.done():
                self.log(f"「{p.name}」托管代打")
                fut.set_result((action, amount))
        except asyncio.CancelledError:
            pass

    async def _auto_decide(self, p: Player):
        """托管策略: 强牌下大注/全下；其余按底池赔率跟注或弃牌；免费则过牌。"""
        opp = max(1, sum(1 for q in self.hand_players if q.playing and q is not p))
        equity = await asyncio.to_thread(
            estimate_equity, p.hole, self.community, opp, AUTO_SIMS)
        call = self.current_bet - p.bet_street
        max_to = p.bet_street + p.chips
        pot = sum(q.bet_total for q in self.hand_players)

        # 强牌: 胜率绝对值高 且 显著超过随机对手基线(1/(opp+1))
        if equity >= 0.60 and equity * (opp + 1) >= 1.55 and max_to > self.current_bet:
            if equity >= 0.90:
                return ("raise", max_to)          # 近乎必胜: 全下
            raw = self.current_bet + max(self.min_raise, round(pot * 0.75))
            target = (raw // 5) * 5               # 取整到 5, 筹码可精确拆分
            if target < self.current_bet + self.min_raise:
                target = raw
            target = min(target, max_to)          # 不足则全下(短加注)
            return ("raise", target)

        if call <= 0:
            return ("check", 0)
        pot_odds = call / (pot + call) if pot + call > 0 else 1.0
        needed = pot_odds + 0.02          # 安全余量
        if call <= BIG_BLIND:
            needed = min(needed, 0.34)    # 便宜的跟注放宽门槛
        if equity >= needed or equity >= 0.68:
            return ("call", 0)
        return ("fold", 0)

    def _client_of(self, p: Player):
        for c in self.clients:
            if c.player is p:
                return c
        return None

    # ---------- 主循环 ----------

    async def run(self):
        # 房间主循环; 被取消(闲置回收/停服)时直接退出
        while True:
            if self.kick_offline_players() > 0:
                self.broadcast()
            while len(self.ready_players()) < 2:
                self.wake.clear()
                if len(self.ready_players()) >= 2:
                    break
                await self.wake.wait()
            await asyncio.sleep(1.5)
            if len(self.ready_players()) < 2:
                continue
            try:
                await self.play_hand()
            except Exception:
                traceback.print_exc()
                self.log("系统错误，本手牌作废")
                self.phase = "waiting"
                self.broadcast()
            await asyncio.sleep(SHOWDOWN_SECONDS if self.phase == "showdown" else 2.0)

    # ---------- 一手牌 ----------

    def move_button(self):
        if self.dealer_seat < 0:
            self.dealer_seat = self.ready_players()[0].seat
        else:
            s = self.next_seat(self.dealer_seat, lambda p: p.chips > 0)
            if s >= 0:
                self.dealer_seat = s

    def pay(self, p: Player, amount: int) -> int:
        amount = min(amount, p.chips)
        p.chips -= amount
        p.bet_street += amount
        p.bet_total += amount
        if p.chips == 0:
            p.all_in = True
        return amount

    async def play_hand(self):
        elig = self.ready_players()
        self.hand_no += 1
        self.log(f"—— 第 {self.hand_no} 手开始 ——")
        self.move_button()
        self.community = []
        self.current_bet = 0
        self.min_raise = BIG_BLIND
        self.turn_seat = None
        self.action_future = None
        self.revealed = False
        self.hand_players = elig
        for p in elig:
            p.reset_for_hand()
            self.stats.setdefault(p.name, {"bought": 0, "hands": 0, "bank": 0})
            self.stats[p.name]["hands"] += 1

        # 未参战的座位(输光出局等): 清掉上一手残留——否则旧底牌/牌型一直挂着,
        # 摊牌 reveal 时还会把旧牌亮给全场
        for p in self.seats:
            if p is not None and p not in elig:
                p.reset_for_hand()
                p.in_hand = False

        # 盲注（单挑时按钮位是小盲）
        if len(elig) == 2:
            sb_p = self.seats[self.dealer_seat]
            bb_p = self.seats[self.next_seat(self.dealer_seat, lambda q: q.chips > 0)]
        else:
            sb_p = self.seats[self.next_seat(self.dealer_seat, lambda q: q.chips > 0)]
            bb_p = self.seats[self.next_seat(sb_p.seat, lambda q: q.chips > 0)]
        sb_paid = self.pay(sb_p, SMALL_BLIND)
        self.log(f"「{sb_p.name}」下小盲注 {sb_paid}")
        bb_paid = self.pay(bb_p, BIG_BLIND)
        self.log(f"「{bb_p.name}」下大盲注 {bb_paid}")
        self.current_bet = max(p.bet_street for p in elig)
        self.min_raise = BIG_BLIND

        # 发底牌
        self.deck = make_deck()
        random.shuffle(self.deck)
        order = []
        s = self.next_seat(self.dealer_seat, lambda q: q.chips > 0)
        while s not in [p.seat for p in order] and len(order) < len(elig):
            order.append(self.seats[s])
            s = self.next_seat(s, lambda q: q.chips > 0)
        for p in order:
            p.hole = [self.deck.pop(), self.deck.pop()]
        self.phase = "preflop"
        self.broadcast()

        first_preflop = self.next_seat(bb_p.seat, lambda q: q.in_hand)
        streets = [("preflop", 0), ("flop", 3), ("turn", 1), ("river", 1)]
        for street, ndeal in streets:
            if self.alive_count() <= 1:
                break
            if street != "preflop":
                for p in self.hand_players:
                    p.reset_street()
                self.current_bet = 0
                self.min_raise = BIG_BLIND
                self.turn_seat = None
                for _ in range(ndeal):
                    self.community.append(self.deck.pop())
                self.phase = street
                self.broadcast()
                await asyncio.sleep(STREET_DELAY)
                if not self.can_bet_more():
                    continue  # 全下，直接发完剩余牌
                first = self.next_seat(self.dealer_seat, lambda q: q.in_hand)
                await self.betting_round(first)
            else:
                await self.betting_round(first_preflop)

        if self.alive_count() == 1:
            self.finish_uncontested()
        else:
            await self.showdown()
        self.touch()

    def can_bet_more(self) -> bool:
        able = [p for p in self.hand_players if p.playing and not p.all_in and p.chips > 0]
        if not able:
            return False
        if len(able) == 1:
            lone = able[0]
            if lone.bet_street >= self.current_bet and (lone.acted or self.phase != "preflop"):
                return False
        return True

    # ---------- 下注轮 ----------

    def next_actor(self, first_seat: int):
        best, best_d = None, None
        for p in self.hand_players:
            if not p.playing or p.all_in:
                continue
            if p.acted and p.bet_street >= self.current_bet:
                continue
            d = (p.seat - first_seat) % MAX_PLAYERS
            if best is None or d < best_d:
                best, best_d = p, d
        return best

    async def betting_round(self, first_seat: int):
        while True:
            actor = self.next_actor(first_seat)
            if actor is None:
                break
            await self.prompt_action(actor)
            if self.alive_count() <= 1:
                break

    async def prompt_action(self, p: Player):
        self.turn_seat = p.seat
        self.turn_deadline = time.time() + TURN_SECONDS
        fut = asyncio.get_running_loop().create_future()
        self.action_future = fut
        self.broadcast()
        auto_task = asyncio.create_task(self._auto_act_later(p, fut)) if p.auto else None
        waiter = asyncio.ensure_future(fut)
        action, amount, timed_out = None, 0, False
        while True:
            # 离线玩家: 从断线时刻起 OFFLINE_ACT_SECONDS 内自动行动；在线则等满回合
            effective = self.turn_deadline
            if not p.connected and p.disconnected_at:
                offline_deadline = p.disconnected_at + OFFLINE_ACT_SECONDS
                if offline_deadline < effective:
                    effective = offline_deadline
                    self.turn_deadline = effective
            remaining = effective - time.time()
            if remaining <= 0:
                timed_out = True
                break
            # 分小片等待: 断线/重连后最多 250ms 内重新评估截止时间
            try:
                action, amount = await asyncio.wait_for(
                    asyncio.shield(waiter), timeout=min(remaining, 0.25))
                break
            except asyncio.TimeoutError:
                continue  # 截止时间被缩短，重新计算
        if not waiter.done():
            waiter.cancel()
        if auto_task and not auto_task.done():
            auto_task.cancel()
        if timed_out:
            call_amount = self.current_bet - p.bet_street
            action, amount = ("check", 0) if call_amount <= 0 else ("fold", 0)
            reason = "离线" if not p.connected else "超时"
            self.log(f"「{p.name}」{reason}，自动{'过牌' if action == 'check' else '弃牌'}")
        self.turn_seat = None
        self.action_future = None
        self.apply_action(p, action, amount)
        self.broadcast()

    def apply_action(self, p: Player, action: str, amount: int):
        if action == "fold":
            p.folded = True
            self.log(f"「{p.name}」弃牌")
        elif action == "check":
            p.acted = True
            self.log(f"「{p.name}」过牌")
        elif action == "call":
            need = self.current_bet - p.bet_street
            paid = self.pay(p, need)
            p.acted = True
            self.log(f"「{p.name}」{'全下跟注' if p.all_in else '跟注'} {paid}")
        elif action == "raise":
            paid = self.pay(p, amount - p.bet_street)
            old_bet = self.current_bet
            self.current_bet = amount
            p.acted = True
            is_all_in = p.all_in
            full_raise = amount >= old_bet + self.min_raise
            if full_raise:
                self.min_raise = max(self.min_raise, amount - old_bet)
                for q in self.hand_players:
                    if q is not p and q.playing and not q.all_in:
                        q.acted = False
            if old_bet == 0:
                self.log(f"「{p.name}」{'全下' if is_all_in else '下注'} {amount}")
            else:
                self.log(f"「{p.name}」{'全下加注到' if is_all_in else '加注到'} {amount}")

    # ---------- 结算 ----------

    def refund_uncalled(self):
        totals = sorted((p.bet_total for p in self.hand_players), reverse=True)
        if not totals or totals[0] == 0:
            return
        if len(totals) > 1 and totals[0] == totals[1]:
            return
        top = max(self.hand_players, key=lambda q: q.bet_total)
        refund = totals[0] - (totals[1] if len(totals) > 1 else 0)
        if refund > 0:
            top.bet_total -= refund
            top.chips += refund

    def finish_uncontested(self):
        self.refund_uncalled()
        winner = next(p for p in self.hand_players if p.playing)
        pot = sum(p.bet_total for p in self.hand_players)
        winner.chips += pot
        winner.won = pot
        self.phase = "showdown"
        self.revealed = False   # 弃牌获胜不亮牌
        self.log(f"其余玩家都弃牌，「{winner.name}」赢得 {pot}")
        for p in self.hand_players:
            p.bet_street = 0
        self.broadcast()

    def build_pots(self):
        """根据每人投入构建边池。返回 [(金额, [有资格的玩家])]。"""
        contribs = [(p, p.bet_total) for p in self.hand_players if p.bet_total > 0]
        pots = []
        prev = 0
        while True:
            levels = [c for _, c in contribs if c > prev]
            if not levels:
                break
            lvl = min(levels)
            amount = sum(max(0, min(c, lvl) - prev) for _, c in contribs)
            eligible = [p for p, c in contribs if c >= lvl and not p.folded]
            pots.append((amount, eligible))
            prev = lvl
        return pots

    async def showdown(self):
        self.refund_uncalled()
        self.phase = "showdown"
        self.revealed = True
        contenders = [p for p in self.hand_players if p.playing]
        scores = {}
        for p in contenders:
            score, _ = best_of_seven(p.hole + self.community)
            scores[p.seat] = score
            p.hand_desc = describe(score)

        # 先广播亮牌(尚未结算), 留出看牌时间; 随后 award 赢家并再次广播
        self.broadcast()
        await asyncio.sleep(SHOWDOWN_SETTLE_DELAY)

        # 结算: 奇数筹码给距离按钮最近的赢家
        for amount, eligible in self.build_pots():
            if not eligible or amount == 0:
                continue
            best_score = max(scores[p.seat] for p in eligible)
            winners = [p for p in eligible if scores[p.seat] == best_score]
            winners.sort(key=lambda q: (q.seat - self.dealer_seat) % MAX_PLAYERS)
            base = amount // len(winners)
            rem = amount % len(winners)
            desc = describe(best_score)
            if len(winners) == 1:
                w = winners[0]
                w.chips += amount
                w.won += amount
                self.log(f"「{w.name}」以 {desc} 赢得 {amount}")
            else:
                for i, w in enumerate(winners):
                    share = base + (1 if i < rem else 0)
                    w.chips += share
                    w.won += share
                self.log(f"「{'」「'.join(w.name for w in winners)}」以 {desc} 平分 {amount}")
        for p in self.hand_players:
            p.bet_street = 0
        self.broadcast()

    def leaderboard(self):
        """按净胜筹码(持有 - 总买入)排序, 离场玩家带走筹码计入 bank。"""
        present = {p.name: p for p in self.occupied()}
        rows = []
        for name, e in self.stats.items():
            holding = (present[name].chips if name in present else 0) + e["bank"]
            rows.append({
                "name": name,
                "net": holding - e["bought"],
                "chips": holding,
                "hands": e["hands"],
                "online": name in present,
            })
        rows.sort(key=lambda r: -r["net"])
        return rows

    # ---------- 状态快照 ----------

    def snapshot_for(self, client: Client) -> dict:
        me = client.player
        reveal = self.phase == "showdown" and self.revealed
        players = []
        for p in self.seats:
            if p is None:
                players.append(None)
                continue
            info = {
                "seat": p.seat,
                "name": p.name,
                "chips": p.chips,
                "bet": p.bet_street,
                "total_bet": p.bet_total,
                "folded": p.folded,
                "all_in": p.all_in,
                "in_hand": p.in_hand,
                "connected": p.connected,
                "is_dealer": p.seat == self.dealer_seat and self.phase != "waiting",
                "is_turn": p.seat == self.turn_seat,
                "cards": None,
                "hand_desc": p.hand_desc,
                "won": p.won,
            }
            if p.hole and p.in_hand and (p is me or (reveal and not p.folded)):
                info["cards"] = p.hole
            players.append(info)

        you = None
        if me is not None:
            call_amount = max(0, self.current_bet - me.bet_street)
            can_act = self.turn_seat == me.seat and self.action_future is not None
            min_to = self.current_bet + self.min_raise
            max_to = me.bet_street + me.chips
            can_raise = can_act and max_to > self.current_bet
            if can_raise and min_to > max_to:
                min_to = max_to  # 只够全下
            you = {
                "seat": me.seat,
                "name": me.name,
                "chips": me.chips,
                "cards": me.hole,
                "can_act": can_act,
                "can_check": can_act and call_amount == 0,
                "call_amount": call_amount if can_act else 0,
                "can_raise": can_raise,
                "min_raise_to": min_to if can_raise else 0,
                "max_raise_to": max_to if can_raise else 0,
                "can_rebuy": me.chips == 0 and self.phase in ("waiting", "showdown"),
                "auto": me.auto,
            }

        pot = sum(p.bet_total for p in self.hand_players)
        turn_total = TURN_SECONDS
        if self.turn_seat is not None:
            tp = self.seats[self.turn_seat]
            if tp is not None and not tp.connected and tp.disconnected_at:
                turn_total = max(1, min(
                    TURN_SECONDS, tp.disconnected_at + OFFLINE_ACT_SECONDS - time.time()))
        return {
            "type": "state",
            "room": self.code,
            "phase": self.phase,
            "hand_no": self.hand_no,
            "players": players,
            "community": self.community,
            "pot": pot,
            "current_bet": self.current_bet,
            "turn_seat": self.turn_seat,
            "turn_deadline": self.turn_deadline if self.turn_seat is not None else 0,
            "turn_total": turn_total,
            "sb": SMALL_BLIND,
            "bb": BIG_BLIND,
            "you": you,
            "logs": self.logs[-60:],
            "chat": [{"name": n, "text": t} for n, t in self.chat[-40:]],
            "leaderboard": self.leaderboard(),
        }

    def broadcast(self):
        for c in list(self.clients):
            c.push(self.snapshot_for(c))


class RoomManager:
    IDLE_ROOM_TTL = 30 * 60   # 无人房间保留 30 分钟后回收

    def __init__(self):
        self.rooms = {}

    def normalize(self, code: str) -> str:
        return code.strip().casefold()

    def prune(self):
        """回收闲置房间: 无座位占用、无连接、超过 TTL。"""
        now = time.time()
        for code in list(self.rooms):
            room = self.rooms[code]
            if room.occupied() or room.clients:
                continue
            if now - room.last_activity > self.IDLE_ROOM_TTL:
                room.task.cancel()
                del self.rooms[code]

    def get_or_create(self, code: str) -> Room:
        code = self.normalize(code)
        self.prune()
        room = self.rooms.get(code)
        if room is None:
            if len(self.rooms) >= 200:
                raise ValueError("房间数量已达上限")
            room = Room(code)
            self.rooms[code] = room
        return room


manager = RoomManager()
