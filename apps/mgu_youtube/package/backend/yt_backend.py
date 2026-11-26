#!/usr/bin/env python3
"""
yt_backend.py — YouTube search, persistent TV OAuth2 account, and video/audio playback
backend for mgu_youtube. Runs under mgu-python (Python 3.12) on BMW iDrive 7 (MGU).
Outputs raw I420 frames into /dev/shm/mgu-video-yt (MGVF v1 format) for mgu-render.
"""
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

SHM_PATH = "/dev/shm/mgu-video-yt"
MGVF_MAGIC = 0x4656474D  # "MGVF"
NSLOT = 3
YTDLP_CACHE = "/tmp/mgu_yt_dlp"
YT_SCOPE = "http://gdata.youtube.com https://www.googleapis.com/auth/youtube"
UA_TV = "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version"
UA_WEB = "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36"

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(BASE_DIR, "data")
AUTH_FILE = os.path.join(DATA_DIR, "yt_auth.json")

state_lock = threading.Lock()
play_proc_v = None
play_proc_a = None
play_proc_p = None
play_thread = None
stop_flag = threading.Event()
auth_cancel_flag = threading.Event()
paused = False
current_video = None
current_pos = 0.0
current_dur = 0.0
current_height = 480
auth_data = None


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def load_auth():
    global auth_data
    for path in (AUTH_FILE, os.path.expanduser("~/.mgu_youtube_auth.json")):
        if os.path.isfile(path):
            try:
                with open(path, "r", encoding="utf-8") as f:
                    auth_data = json.load(f)
                return auth_data
            except Exception:
                pass
    auth_data = None
    return None


def save_auth(data):
    global auth_data
    auth_data = data
    for path in (AUTH_FILE, os.path.expanduser("~/.mgu_youtube_auth.json")):
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
            os.chmod(path, 0o600)
            return True
        except Exception:
            continue
    return False


def clear_auth():
    global auth_data
    auth_data = None
    for path in (AUTH_FILE, os.path.expanduser("~/.mgu_youtube_auth.json")):
        try:
            if os.path.isfile(path):
                os.remove(path)
        except Exception:
            pass
    emit({"ev": "auth_state", "signedIn": False})


def form_post(url, params, headers=None):
    body = urllib.parse.urlencode(params).encode("utf-8")
    hdrs = {"Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA_TV}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, data=body, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            return json.loads(raw)
        except Exception:
            raise RuntimeError(f"HTTP {e.code}: {raw[:120]}")


def get_tv_oauth_client():
    if auth_data and auth_data.get("client_id") and auth_data.get("client_secret"):
        return auth_data["client_id"], auth_data["client_secret"]
    req = urllib.request.Request("https://www.youtube.com/tv", headers={"User-Agent": UA_TV})
    with urllib.request.urlopen(req, timeout=15) as resp:
        html = resp.read().decode("utf-8", errors="replace")
    m = re.search(r'src="([^"]*tv-player[^"]*\.js)"', html) or re.search(r'src="([^"]*base\.js)"', html)
    if not m:
        raise RuntimeError("Could not locate YouTube TV script")
    js_url = urllib.parse.urljoin("https://www.youtube.com", m.group(1))
    req2 = urllib.request.Request(js_url, headers={"User-Agent": UA_TV})
    with urllib.request.urlopen(req2, timeout=20) as resp2:
        js = resp2.read().decode("utf-8", errors="replace")
    cid = re.search(r'clientId\s*:\s*"([^"]+)"', js) or re.search(r'([0-9]+-[a-zA-Z0-9_]+\.apps\.googleusercontent\.com)', js)
    csec = re.search(r'clientSecret\s*:\s*"([^"]+)"', js)
    if not cid or not csec:
        raise RuntimeError("Could not extract TV OAuth client credentials")
    return cid.group(1), csec.group(1)


def get_valid_access_token():
    global auth_data
    if not auth_data or not auth_data.get("refresh_token"):
        return None
    now = time.time()
    if auth_data.get("access_token") and now < float(auth_data.get("expires_at", 0)) - 60:
        return auth_data["access_token"]
    try:
        res = form_post("https://www.youtube.com/o/oauth2/token", {
            "client_id": auth_data["client_id"],
            "client_secret": auth_data["client_secret"],
            "refresh_token": auth_data["refresh_token"],
            "grant_type": "refresh_token",
        })
        if "access_token" in res:
            auth_data["access_token"] = res["access_token"]
            auth_data["expires_at"] = now + float(res.get("expires_in", 3600))
            save_auth(auth_data)
            return auth_data["access_token"]
    except Exception:
        pass
    return auth_data.get("access_token")


def auth_flow():
    auth_cancel_flag.clear()
    try:
        emit({"ev": "status", "text": "Requesting YouTube login code..."})
        client_id, client_secret = get_tv_oauth_client()
        dev = form_post("https://www.youtube.com/o/oauth2/device/code", {
            "client_id": client_id,
            "scope": YT_SCOPE,
        })
        if "device_code" not in dev:
            emit({"ev": "auth_error", "text": dev.get("error_description") or dev.get("error") or "Device code failed"})
            return

        device_code = dev["device_code"]
        user_code = dev["user_code"]
        ver_url = dev.get("verification_url", "https://www.youtube.com/activate")
        interval = max(3, int(dev.get("interval", 5)))
        expires = time.time() + int(dev.get("expires_in", 600))

        emit({"ev": "auth_code", "url": ver_url, "code": user_code})

        while not auth_cancel_flag.is_set() and time.time() < expires:
            time.sleep(interval)
            if auth_cancel_flag.is_set():
                return
            tok = form_post("https://www.youtube.com/o/oauth2/token", {
                "client_id": client_id,
                "client_secret": client_secret,
                "code": device_code,
                "grant_type": "http://oauth.net/grant_type/device/1.0",
            })
            err = tok.get("error")
            if err == "authorization_pending":
                continue
            if err == "slow_down":
                interval += 2
                continue
            if err:
                emit({"ev": "auth_error", "text": tok.get("error_description") or err})
                return
            if "access_token" in tok and "refresh_token" in tok:
                saved = {
                    "client_id": client_id,
                    "client_secret": client_secret,
                    "access_token": tok["access_token"],
                    "refresh_token": tok["refresh_token"],
                    "expires_at": time.time() + float(tok.get("expires_in", 3600)),
                }
                save_auth(saved)
                emit({"ev": "auth_state", "signedIn": True})
                return
        if not auth_cancel_flag.is_set():
            emit({"ev": "auth_error", "text": "Login code expired"})
    except Exception as e:
        emit({"ev": "auth_error", "text": str(e)})


def find_ytdlp():
    for p in ("yt-dlp", "/usr/local/bin/yt-dlp", "/usr/bin/yt-dlp", YTDLP_CACHE):
        found = shutil.which(p) if "/" not in p else (p if os.path.isfile(p) else None)
        if found:
            return found
    return None


def ensure_ytdlp():
    p = find_ytdlp()
    if p:
        return p
    emit({"ev": "status", "text": "Downloading yt-dlp..."})
    url = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "mgu-youtube/0.2"})
        with urllib.request.urlopen(req, timeout=30) as resp, open(YTDLP_CACHE, "wb") as f:
            shutil.copyfileobj(resp, f)
        os.chmod(YTDLP_CACHE, 0o755)
        return YTDLP_CACHE
    except Exception as e:
        emit({"ev": "error", "text": f"yt-dlp download failed: {e}"})
        return None


def innertube_post(endpoint, payload, use_auth=False):
    url = f"https://www.youtube.com/youtubei/v1/{endpoint}?prettyPrint=false"
    body = json.dumps({
        "context": {
            "client": {
                "clientName": "TVHTML5" if use_auth else "WEB",
                "clientVersion": "7.20241126.10.00" if use_auth else "2.20241126.01.00",
                "hl": "en",
                "gl": "US",
            }
        },
        **payload,
    }).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "User-Agent": UA_TV if use_auth else UA_WEB,
    }
    if use_auth:
        tok = get_valid_access_token()
        if tok:
            headers["Authorization"] = f"Bearer {tok}"
    req = urllib.request.Request(url, data=body, headers=headers)
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def walk_video_renderers(node, out):
    if isinstance(node, dict):
        for key in ("videoRenderer", "gridVideoRenderer", "compactVideoRenderer"):
            if key in node:
                vr = node[key]
                vid = vr.get("videoId")
                if vid:
                    title = vr.get("title", {}).get("simpleText") or "".join(
                        r.get("text", "") for r in vr.get("title", {}).get("runs", [])
                    ) or "Untitled"
                    chan_runs = (
                        vr.get("ownerText", {}).get("runs")
                        or vr.get("shortBylineText", {}).get("runs")
                        or vr.get("longBylineText", {}).get("runs")
                        or []
                    )
                    channel = "".join(r.get("text", "") for r in chan_runs) or ""
                    dur = vr.get("lengthText", {}).get("simpleText", "")
                    views = vr.get("shortViewCountText", {}).get("simpleText", "")
                    out.append({
                        "id": vid,
                        "title": title,
                        "channel": channel,
                        "duration": dur,
                        "views": views,
                    })
                return
        for v in node.values():
            walk_video_renderers(v, out)
    elif isinstance(node, list):
        for item in node:
            walk_video_renderers(item, out)


def extract_unique(data, limit=25):
    items = []
    walk_video_renderers(data, items)
    seen = set()
    unique = []
    for it in items:
        if it["id"] not in seen:
            seen.add(it["id"])
            unique.append(it)
        if len(unique) >= limit:
            break
    return unique


def do_search(query):
    try:
        data = innertube_post("search", {"query": query}, use_auth=bool(auth_data))
        emit({"ev": "results", "query": query, "items": extract_unique(data)})
    except Exception as e:
        emit({"ev": "error", "text": f"Search failed: {e}"})


def do_trending():
    try:
        data = innertube_post("browse", {"browseId": "FEtrending"})
        unique = extract_unique(data)
        if not unique:
            do_search("4k driving music mix")
            return
        emit({"ev": "results", "query": "Trending", "items": unique})
    except Exception:
        do_search("top music videos")


def do_subscriptions():
    if not auth_data:
        emit({"ev": "error", "text": "Sign in to view Subscriptions"})
        return
    try:
        data = innertube_post("browse", {"browseId": "FEsubscriptions"}, use_auth=True)
        unique = extract_unique(data, limit=30)
        emit({"ev": "results", "query": "Subscriptions", "items": unique})
    except Exception as e:
        emit({"ev": "error", "text": f"Subscriptions failed: {e}"})


def kill_procs():
    global play_proc_v, play_proc_a, play_proc_p
    for p in (play_proc_v, play_proc_a, play_proc_p):
        if p is not None:
            try:
                p.kill()
            except Exception:
                pass
            try:
                p.wait(timeout=1)
            except Exception:
                pass
    play_proc_v = None
    play_proc_a = None
    play_proc_p = None


def stop_playback():
    global play_thread, paused
    stop_flag.set()
    kill_procs()
    if play_thread and play_thread.is_alive():
        play_thread.join(timeout=2)
    play_thread = None
    paused = False


def resolve_stream(video_id, max_height):
    ytdlp = ensure_ytdlp()
    if not ytdlp:
        return None
    url = f"https://www.youtube.com/watch?v={video_id}"
    fmt = (
        f"bestvideo[height<={max_height}][vcodec^=avc1]+bestaudio[ext=m4a]/"
        f"bestvideo[height<={max_height}]+bestaudio/"
        f"best[height<={max_height}]/best"
    )
    cmd = [ytdlp, "--no-playlist", "-f", fmt, "-j", url]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip().splitlines()[-1] if res.stderr else "yt-dlp failed")
    info = json.loads(res.stdout.splitlines()[0])
    dur = float(info.get("duration") or 0.0)
    req_fmts = info.get("requested_formats")
    if req_fmts and len(req_fmts) >= 2:
        v_url = req_fmts[0]["url"]
        a_url = req_fmts[1]["url"]
        vw = int(req_fmts[0].get("width") or 854)
        vh = int(req_fmts[0].get("height") or 480)
    else:
        v_url = info.get("url")
        a_url = v_url
        vw = int(info.get("width") or 854)
        vh = int(info.get("height") or 480)
    return v_url, a_url, vw, vh, dur


def write_mgvf_header(f, w, h, seq, slot):
    hdr = struct.pack(
        "<16I",
        MGVF_MAGIC, 1, w, h, seq, slot, NSLOT,
        1, 0, 0, 0, 0, 0, 0, 0, 0
    )
    f.seek(0)
    f.write(hdr)


def pump_video(video_id, max_height, start_sec=0.0):
    global play_proc_v, play_proc_a, play_proc_p, current_pos, current_dur, paused
    try:
        emit({"ev": "status", "text": "Loading stream..."})
        v_url, a_url, src_w, src_h, dur = resolve_stream(video_id, max_height)
        current_dur = dur
        current_pos = start_sec

        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            emit({"ev": "error", "text": "ffmpeg not found on head unit"})
            return

        target_h = min(max_height, src_h if src_h > 0 else max_height)
        target_w = int(round(target_h * (src_w / max(src_h, 1)))) if src_w > 0 and src_h > 0 else int(round(target_h * 16 / 9))
        target_w = max(16, min(1280, target_w & ~1))
        target_h = max(16, min(720, target_h & ~1))
        frame_bytes = (target_w * target_h * 3) // 2

        with open(SHM_PATH, "wb") as f:
            f.truncate(64 + NSLOT * frame_bytes)
            write_mgvf_header(f, target_w, target_h, 0, 0)

        ss_args = ["-ss", f"{start_sec:.2f}"] if start_sec > 0.5 else []

        audio_player = shutil.which("paplay") or shutil.which("aplay")
        if audio_player:
            a_cmd = [
                ffmpeg, "-loglevel", "error", "-reconnect", "1",
                "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
                *ss_args, "-i", a_url, "-vn", "-ac", "2", "-ar", "48000",
                "-f", "s16le", "pipe:1"
            ]
            play_proc_a = subprocess.Popen(a_cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            if audio_player.endswith("paplay"):
                p_cmd = [audio_player, "--raw", "--format=s16le", "--rate=48000", "--channels=2"]
            else:
                p_cmd = [audio_player, "-f", "S16_LE", "-r", "48000", "-c", "2", "-q"]
            play_proc_p = subprocess.Popen(p_cmd, stdin=play_proc_a.stdout, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            play_proc_a.stdout.close()

        v_cmd = [
            ffmpeg, "-loglevel", "error", "-reconnect", "1",
            "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
            *ss_args, "-i", v_url, "-an",
            "-vf", f"scale={target_w}:{target_h},fps=30",
            "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"
        ]
        play_proc_v = subprocess.Popen(v_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

        emit({"ev": "playing", "id": video_id, "w": target_w, "h": target_h, "duration": dur, "pos": start_sec})

        seq = 0
        slot = 0
        frame_interval = 1.0 / 30.0
        next_t = time.monotonic()

        with open(SHM_PATH, "r+b") as shm:
            while not stop_flag.is_set():
                if paused:
                    time.sleep(0.05)
                    next_t = time.monotonic()
                    continue

                buf = play_proc_v.stdout.read(frame_bytes)
                if not buf or len(buf) < frame_bytes:
                    break

                slot = (slot + 1) % NSLOT
                shm.seek(64 + slot * frame_bytes)
                shm.write(buf)
                seq += 1
                write_mgvf_header(shm, target_w, target_h, seq, slot)
                shm.flush()

                current_pos += frame_interval
                if seq % 15 == 0:
                    emit({"ev": "progress", "pos": current_pos, "duration": current_dur})

                next_t += frame_interval
                sleep_s = next_t - time.monotonic()
                if sleep_s > 0:
                    time.sleep(sleep_s)
                elif sleep_s < -0.25:
                    next_t = time.monotonic()

        if not stop_flag.is_set():
            emit({"ev": "ended", "id": video_id})
    except Exception as e:
        if not stop_flag.is_set():
            emit({"ev": "error", "text": str(e)})


def start_playback(video_id, max_height, start_sec=0.0):
    global play_thread, current_video, current_height
    stop_playback()
    stop_flag.clear()
    current_video = video_id
    current_height = max_height
    play_thread = threading.Thread(target=pump_video, args=(video_id, max_height, start_sec), daemon=True)
    play_thread.start()


def set_paused(flag):
    global paused
    paused = flag
    sig = signal.SIGSTOP if flag else signal.SIGCONT
    for p in (play_proc_v, play_proc_a, play_proc_p):
        if p is not None:
            try:
                os.kill(p.pid, sig)
            except Exception:
                pass
    emit({"ev": "paused", "paused": paused})


def main():
    load_auth()
    emit({"ev": "ready", "signedIn": bool(auth_data)})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        cmd = msg.get("cmd")
        if cmd == "search":
            threading.Thread(target=do_search, args=(msg.get("query", ""),), daemon=True).start()
        elif cmd == "trending":
            threading.Thread(target=do_trending, daemon=True).start()
        elif cmd == "subscriptions":
            threading.Thread(target=do_subscriptions, daemon=True).start()
        elif cmd == "auth_start":
            threading.Thread(target=auth_flow, daemon=True).start()
        elif cmd == "auth_cancel":
            auth_cancel_flag.set()
        elif cmd == "auth_logout":
            auth_cancel_flag.set()
            clear_auth()
        elif cmd == "play":
            start_playback(msg["id"], int(msg.get("height", 480)), float(msg.get("pos", 0.0)))
        elif cmd == "pause":
            set_paused(True)
        elif cmd == "resume":
            set_paused(False)
        elif cmd == "seek":
            if current_video:
                target = max(0.0, current_pos + float(msg.get("delta", 0.0)))
                start_playback(current_video, current_height, target)
        elif cmd == "stop":
            stop_playback()
        elif cmd == "quit":
            auth_cancel_flag.set()
            stop_playback()
            break


if __name__ == "__main__":
    main()
