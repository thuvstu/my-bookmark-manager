"""Bookmark Suite — llama.cpp 埋め込みサーバー起動用 Native Messaging ホスト

拡張機能から chrome.runtime.sendNativeMessage('com.bookmarksuite.llama', {...}) で呼ばれる。
1 メッセージごとに起動→応答→終了する（llama-server 自体は切り離して常駐させる）。

受け付けるアクション:
  {"action": "status"}  → 稼働状況
  {"action": "start"}   → llama-server --embedding を起動（既に動いていれば何もしない）
  {"action": "stop"}    → このホストが起動した llama-server を停止
  {"action": "config"}  → 現在の設定（exe / model / port）

安全のため、起動できるのは llama_host.config.json に書かれた exe だけ。
拡張側から渡せるのは「.gguf の既存ファイル」と「ポート番号」に限る。
"""

import json
import os
import struct
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "llama_host.config.json")
STATE_DIR = os.path.join(os.environ.get("LOCALAPPDATA") or HERE, "BookmarkSuite")
PID_PATH = os.path.join(STATE_DIR, "llama-server.pid")
LOG_PATH = os.path.join(STATE_DIR, "llama-server.log")

DEFAULT_CONFIG = {
    "serverExe": r"C:\Users\gogok\source\llama.cpp\build\bin\Release\llama-server.exe",
    "model": r"C:\Users\gogok\models\embedgemma2.gguf",
    "host": "127.0.0.1",
    "port": 8080,
    "extraArgs": [],
    # 判定・回答用の LLM（action に target: "chat" を付けた時）
    "chatModel": r"C:\Users\gogok\models\Qwen3.8-27B-GSQ-RCO-IQ3_S-mtp.gguf",
    "chatPort": 8081,
    "chatArgs": [],
}
CHAT_DEFAULT_ARGS = (
    (("-c", "--ctx-size"), "4096"), (("-np", "--parallel"), "1"), (("-t", "--threads"), "8"),
    (("-fa", "--flash-attn"), "on"), (("-ctk", "--cache-type-k"), "q8_0"), (("-ctv", "--cache-type-v"), "q8_0"),
)
EMBED_DEFAULT_ARGS = (
    # 既定の ubatch(512) は日本語1000字程度で超えるため広げる
    (("-c", "--ctx-size"), "8192"), (("-b", "--batch-size"), "8192"), (("-ub", "--ubatch-size"), "8192"), (("-np", "--parallel"), "1"),
)


# ── Native Messaging プロトコル（4バイト長 + UTF-8 JSON） ──────────────

def read_message():
    raw_len = sys.stdin.buffer.read(4)
    if len(raw_len) < 4:
        return None
    (length,) = struct.unpack("<I", raw_len)
    return json.loads(sys.stdin.buffer.read(length).decode("utf-8"))


def send_message(obj):
    data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


# ── 設定・状態 ────────────────────────────────────────────────────────

def load_config():
    cfg = dict(DEFAULT_CONFIG)
    try:
        with open(CONFIG_PATH, encoding="utf-8-sig") as f:
            cfg.update(json.load(f))
    except FileNotFoundError:
        pass
    return cfg


def select_target(cfg, target):
    """chat 用はモデル・ポート・PID・ログを差し替える"""
    global PID_PATH, LOG_PATH
    if target != "chat":
        return {**cfg, "target": "embed"}
    PID_PATH = os.path.join(STATE_DIR, "llama-chat.pid")
    LOG_PATH = os.path.join(STATE_DIR, "llama-chat.log")
    return {**cfg, "target": "chat", "model": cfg["chatModel"], "port": cfg["chatPort"], "extraArgs": cfg["chatArgs"]}


def endpoint(cfg):
    return f"http://{cfg['host']}:{int(cfg['port'])}"


def health(cfg, timeout=1.5):
    try:
        with urllib.request.urlopen(endpoint(cfg) + "/health", timeout=timeout) as r:
            body = json.loads(r.read().decode("utf-8") or "{}")
            return body.get("status") == "ok"
    except Exception:
        return False


def read_pid():
    try:
        with open(PID_PATH, encoding="utf-8") as f:
            return int(f.read().strip())
    except (FileNotFoundError, ValueError):
        return None


def pid_alive(pid):
    if not pid:
        return False
    out = subprocess.run(
        ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
        capture_output=True, text=True, creationflags=subprocess.CREATE_NO_WINDOW,
    ).stdout
    return "llama-server" in out.lower()


def tail_log(lines=12):
    try:
        with open(LOG_PATH, encoding="utf-8", errors="replace") as f:
            return "".join(f.readlines()[-lines:])
    except FileNotFoundError:
        return ""


def status(cfg):
    pid = read_pid()
    alive = pid_alive(pid)
    return {
        "ok": True,
        "running": alive,
        "ready": health(cfg),
        "pid": pid if alive else None,
        "endpoint": endpoint(cfg),
        "model": cfg["model"],
    }


# ── 操作 ──────────────────────────────────────────────────────────────

def start(cfg, msg):
    model = msg.get("model") or cfg["model"]
    if not (isinstance(model, str) and model.lower().endswith(".gguf") and os.path.isfile(model)):
        return {"ok": False, "error": f"モデルファイルが見つかりません: {model}"}
    port = int(msg.get("port") or cfg["port"])
    if not 1024 <= port <= 65535:
        return {"ok": False, "error": f"不正なポート: {port}"}
    cfg = {**cfg, "model": model, "port": port}

    if health(cfg):
        return {**status(cfg), "already": True}
    if pid_alive(read_pid()):
        return {**status(cfg), "starting": True}

    exe = cfg["serverExe"]
    if not os.path.isfile(exe):
        return {"ok": False, "error": f"llama-server.exe が見つかりません: {exe}"}

    os.makedirs(STATE_DIR, exist_ok=True)
    args = [exe, "-m", model, "--host", cfg["host"], "--port", str(port)]
    args.append("--jinja" if cfg["target"] == "chat" else "--embedding")
    extra = [str(a) for a in cfg.get("extraArgs") or []]
    for flags, value in CHAT_DEFAULT_ARGS if cfg["target"] == "chat" else EMBED_DEFAULT_ARGS:
        # extraArgs / chatArgs で指定があればそちらを優先
        if not any(f in extra for f in flags):
            args += [flags[0], value]
    args += extra
    log = open(LOG_PATH, "w", encoding="utf-8")
    base_flags = subprocess.CREATE_NO_WINDOW | subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    popen = lambda flags: subprocess.Popen(
        args, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, cwd=os.path.dirname(exe),
        creationflags=flags, close_fds=True,
    )
    try:
        # ホスト終了時に巻き添えで落ちないよう、可能ならジョブから切り離す
        proc = popen(base_flags | subprocess.CREATE_BREAKAWAY_FROM_JOB)
    except PermissionError:
        # 親ジョブが切り離しを許可していない環境
        proc = popen(base_flags)
    with open(PID_PATH, "w", encoding="utf-8") as f:
        f.write(str(proc.pid))

    # モデル読み込み完了（/health = ok）まで最大 60 秒待つ
    deadline = time.time() + 60
    while time.time() < deadline:
        if proc.poll() is not None:
            return {"ok": False, "error": "llama-server が起動直後に終了しました", "log": tail_log()}
        if health(cfg, timeout=1):
            return status(cfg)
        time.sleep(0.5)
    return {**status(cfg), "starting": True}


def stop(cfg):
    pid = read_pid()
    if pid and pid_alive(pid):
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True,
                       creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        os.remove(PID_PATH)
    except FileNotFoundError:
        pass
    if health(cfg):
        return {**status(cfg), "error": "このホストが起動していない llama-server が同じポートで動いています（手動で停止してください）"}
    return status(cfg)


def handle(msg):
    cfg = select_target(load_config(), (msg or {}).get("target"))
    action = (msg or {}).get("action")
    if action == "status":
        return status(cfg)
    if action == "start":
        return start(cfg, msg)
    if action == "stop":
        return stop(cfg)
    if action == "config":
        return {"ok": True, "config": cfg, "configPath": CONFIG_PATH, "logPath": LOG_PATH}
    return {"ok": False, "error": f"不明なアクション: {action}"}


def main():
    try:
        msg = read_message()
        send_message(handle(msg))
    except Exception as e:  # 拡張側にエラーを返して終了
        send_message({"ok": False, "error": f"{type(e).__name__}: {e}"})


if __name__ == "__main__":
    main()
