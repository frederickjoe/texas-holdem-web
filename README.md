# 德州扑克（网页版 · 无限注）

一个基于 **Python FastAPI + WebSocket + 原生 JS** 的多人德州扑克游戏。

- 房间完全保存在服务端内存中，通过「房间口令」加入：口令相同即同一房间，输入新口令即创建新房间。
- 每桌 2–12 人，起始 1000 筹码，盲注 10/20，30 秒行动倒计时（超时自动过牌/弃牌）。
- 支持边池（多人全下时正确分池）、断线重连（同口令 + 同昵称自动回到原座位）、破产补充筹码。
- **托管模式**：点行动栏「托管」开关，服务端按蒙特卡洛胜率自动决策——强牌（胜率 ≥ 60% 且显著超过随机基线）下约 75% 底池的大注、近必胜（≥ 90%）全下；其余按底池赔率跟注或弃牌；免费时过牌。手动操作始终优先。
- **排行榜**：按净胜筹码（当前筹码 − 总买入）实时排序，重新买入计入买入额（净值可为负），离场/被踢玩家保留在榜上，每局结束刷新。
- 断线的玩家保留座位 8 秒（防刷新误踢），轮到时 4 秒内自动跳过，下一局开始时移出座位。

## 界面预览

<p align="center">
  <img src="docs/screenshots/login.jpg" width="360" alt="登录页">
</p>

<p align="center">
  <img src="docs/screenshots/table.jpg" width="860" alt="牌桌对局">
</p>

<p align="center">
  <img src="docs/screenshots/showdown.jpg" width="860" alt="摊牌结算">
</p>

## 运行

### 方式一：Docker（推荐）

```bash
docker compose up -d          # 构建并后台运行, 映射到宿主机 8642 端口
# 或手动:
# docker build -t texas-holdem:latest .
# docker run -d --name texas-holdem -p 8642:8000 -e POKER_MAX_PLAYERS=12 texas-holdem:latest
```

镜像基于 `python:3.12-slim`（约 248MB），以非 root 用户运行，自带健康检查。
房间在容器内存中：**容器重启会清空所有房间**。

### 方式二：直接运行

```bash
# 建议使用虚拟环境
python -m venv .venv
source .venv/bin/activate      # Windows: .venv\Scripts\activate

pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

可选环境变量（需在启动前设置）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `POKER_MAX_PLAYERS` | 9 | 每桌人数上限（2–12） |

> 房间与牌局全部保存在内存中：**重启服务会清空所有房间**，进行中的对局会丢失；
> 单个玩家断线/刷新不受影响（座位保留，30 秒超时自动行动，可随时重连）。
> 断线超过 8 秒的玩家会在**下一局开始时被移出座位**（8 秒宽限期防止页面刷新误踢）。

然后浏览器打开 <http://localhost:8000>。

- 开发模式可加 `--reload`。
- 同一局域网的伙伴访问 `http://<你的IP>:8000`。

## 玩法

1. 首页输入昵称和房间口令（点「随机」可生成口令），进入房间。
2. 把口令告诉朋友，他们在自己电脑上输入同一口令即可同桌对战。
3. 房间内凑满 2 人后自动发牌开始；顶栏可一键复制口令。
4. 轮到你时，在底部行动栏选择：弃牌 / 过牌 / 跟注 / 加注（滑杆 + ½池、满池、全下快捷键）。

## 项目结构

```
app/
├── main.py              # FastAPI 入口：/ws WebSocket 端点 + 静态页面
├── poker/
│   ├── cards.py         # 扑克牌、7 选 5 牌型评估（含 A-5 轮子顺）
│   └── engine.py        # 内存房间管理、手牌流程、下注轮、边池结算
└── static/
    ├── index.html       # 登录 + 牌桌页面
    ├── css/style.css    # 界面样式（牌桌、座位、扑克牌、行动栏）
    └── js/app.js        # WebSocket 通信与全部渲染逻辑
```

## WebSocket 协议

客户端 → 服务端：

| 消息 | 说明 |
| --- | --- |
| `{"type":"join","room":"口令","name":"昵称"}` | 连接后第一条消息 |
| `{"type":"action","action":"fold"}` | 弃牌 |
| `{"type":"action","action":"check"}` | 过牌 |
| `{"type":"action","action":"call"}` | 跟注（不足则全下） |
| `{"type":"action","action":"raise","amount":120}` | 加注到本 street 总额 120 |
| `{"type":"chat","text":"大家好"}` | 发送聊天消息（≤100 字，广播给全桌） |
| `{"type":"auto","on":true}` | 开/关托管（服务端按胜率自动跟注/弃牌） |
| `{"type":"rebuy"}` | 破产后补充筹码 |

服务端 → 客户端：

| 消息 | 说明 |
| --- | --- |
| `{"type":"state", ...}` | 全量个性化状态（只包含自己的底牌；摊牌时亮牌；含最近聊天记录） |
| `{"type":"chat","name":"...","text":"..."}` | 聊天消息广播 |
| `{"type":"error","message":"..."}` | 出错提示 |

`state` 中 `you` 字段包含当前可执行的动作与金额边界（`can_act / can_check / call_amount / can_raise / min_raise_to / max_raise_to`），前端据此渲染按钮。
