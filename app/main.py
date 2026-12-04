"""FastAPI 入口: WebSocket 端点 + 静态页面。"""
import asyncio
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles

from .poker.engine import manager

app = FastAPI(title="德州扑克")


def validate_name(name) -> str:
    if not isinstance(name, str):
        raise ValueError("昵称格式错误")
    name = name.strip()
    if not 1 <= len(name) <= 12:
        raise ValueError("昵称需要 1-12 个字符")
    return name


def validate_room(code) -> str:
    if not isinstance(code, str):
        raise ValueError("房间口令格式错误")
    code = code.strip().casefold()
    if not 2 <= len(code) <= 16:
        raise ValueError("房间口令需要 2-16 个字符")
    return code


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    client = None
    room = None
    try:
        msg = await ws.receive_json()
        if msg.get("type") != "join":
            await ws.send_json({"type": "error", "message": "请先发送 join 消息"})
            return
        name = validate_name(msg.get("name"))
        code = validate_room(msg.get("room"))
        room = manager.get_or_create(code)
        client = room.connect(ws, name)
        client.sender_task = asyncio.create_task(client.run_sender())
        while True:
            msg = await ws.receive_json()
            room.handle_message(client, msg)
    except WebSocketDisconnect:
        pass
    except ValueError as e:
        try:
            await ws.send_json({"type": "error", "message": str(e)})
            await ws.close()
        except Exception:
            pass
        return
    finally:
        if room is not None and client is not None:
            room.disconnect(client)


app.mount("/", StaticFiles(directory="app/static", html=True), name="static")
