"""Build the demo mp4 from a tools/record_demo.mjs recording.

    python -I tools/compose_demo.py <recording dir> <lecture.mp3> <out.mp4>

Video: the recorded screencast frames (real time), cut where timeline.json says, with a caption strip.
Audio: the lecture recording placed exactly where the app played it, plus the slowed "hear it again" replay,
rebuilt from the playback log (headless Chromium has no sound card to record from). CPU only.
"""
import bisect
import json
import os
import subprocess
import sys
import glob
import wave
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

rec, lecture_mp3, out = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
T = json.loads((rec / "timeline.json").read_text("utf8"))
FFMPEG = os.environ.get("FFMPEG") or glob.glob(os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg_*\ffmpeg-*\bin\ffmpeg.exe"))[0]
W, H, APP_H, FPS, SR = 1920, 1080, 960, 30, 44100
BONE, INK, MUTED, LINE = (247, 246, 243), (17, 17, 17), (120, 119, 116), (234, 234, 234)
BLUE_BG, BLUE = (225, 243, 254), (31, 108, 159)
F = r"C:\Windows\Fonts"
sans = lambda s: ImageFont.truetype(f"{F}\\segoeui.ttf", s)
sans_b = lambda s: ImageFont.truetype(f"{F}\\segoeuisb.ttf" if os.path.exists(f"{F}\\segoeuisb.ttf") else f"{F}\\segoeuib.ttf", s)
serif = lambda s: ImageFont.truetype(f"{F}\\georgia.ttf", s)
mono = lambda s: ImageFont.truetype(f"{F}\\consola.ttf", s)

marks = T["marks"]
frames = T["frames"]
frame_walls = [f["wall"] for f in frames]


def m(name, i=0):
    return [x for x in marks if x["name"] == name][i]


# ---- segments of source wall time to keep ----
cut_from = [x for x in marks if x["name"] == "cut-from"]
cut_to = [x for x in marks if x["name"] == "cut-to"]
bounds = [m("intro")["wall"] - 0.4]
for a, b in zip(cut_from, cut_to):
    bounds += [a["wall"], b["wall"]]
bounds.append(m("end")["wall"])
segments = list(zip(bounds[0::2], bounds[1::2]))

TITLE, HOW, END, FADE = 7.0, 12.0, 7.0, 0.5
OUTRO = HOW + END
seg_len = [b - a for a, b in segments]
total = TITLE + sum(seg_len) + OUTRO
print(f"segments {[round(x, 1) for x in seg_len]} total {total:.1f} s")
# Ryze asks for a 2 to 3 minute video (participant guide); the rules allow up to 3 minutes.
assert 120 <= total <= 175, f"demo is {total:.1f} s, must be 2 to 3 minutes"


def src_wall(t):
    """Output time -> (segment index, source wall time) or None for cards."""
    t -= TITLE
    if t < 0:
        return None
    for i, (a, b) in enumerate(segments):
        if t < b - a:
            return i, a + t
        t -= b - a
    return None


# ---- captions keyed to source wall times ----
keys = [x for x in marks if x["name"] == "key"]
key_by = lambda k, i=0: [x for x in keys if x["key"] == k][i]["wall"]
CAPS = [
    (m("intro")["wall"] - 1, "Live lecture captions that run inside the browser. Audio never leaves the device."),
    (m("live")["wall"], "Input: Michael Faraday's 1848 candle lecture (public domain), transcribed by Whisper as it plays."),
    (key_by("Space") - 0.2, "Lost the thread? Space holds the sentence you most likely missed. Captions keep coming."),
    (key_by("R") - 0.2, "R plays that sentence again, a little slower. The recording pauses meanwhile."),
    (key_by("P") - 0.2, "P pins it as confusing. Esc goes back to the live captions."),
    (cut_to[0]["wall"], "Later on: P also pins the sentence being spoken, without stopping anything."),
    (m("review")["wall"] - 0.3, "After class, every pin is a review card with the sentence before and after."),
    (m("review")["wall"] + 3.0, "Add a question for the teacher, then download the cards as Markdown."),
    (m("settings")["wall"], "Reading settings: bigger text, line spacing, easy-read font, high contrast."),
]


def caption_at(w):
    cur = None
    for at, text in CAPS:
        if w >= at:
            cur = text
    return cur


strip_cache = {}


def strip(text, key, skipped):
    k = (text, key, skipped)
    if k in strip_cache:
        return strip_cache[k]
    im = Image.new("RGB", (W, H - APP_H), BONE)
    d = ImageDraw.Draw(im)
    d.line([(0, 0), (W, 0)], fill=LINE, width=2)
    if text:
        d.text((64, 60), text, font=sans(32), fill=INK, anchor="lm")
    if key:
        f = mono(32)
        tw = d.textlength(key, font=f)
        x1 = W - 64
        x0 = x1 - tw - 44
        d.rounded_rectangle([x0, 30, x1, 90], radius=10, fill=(255, 255, 255), outline=(200, 200, 198), width=2)
        d.text(((x0 + x1) / 2, 60), key, font=f, fill=INK, anchor="mm")
        d.text((x0 - 18, 60), "key", font=sans(24), fill=MUTED, anchor="rm")
    if skipped:
        f = mono(24)
        d.text((W - 64, 60), skipped, font=f, fill=MUTED, anchor="rm")
    strip_cache[k] = im
    if len(strip_cache) > 64:
        strip_cache.pop(next(iter(strip_cache)))
    return im


def card(lines, sub=None):
    im = Image.new("RGB", (W, H), BONE)
    d = ImageDraw.Draw(im)
    # wordmark
    d.polygon([(150, 120), (128, 138), (150, 156)], fill=INK)
    d.polygon([(176, 120), (154, 138), (176, 156)], fill=INK)
    d.text((192, 138), "Backtrack", font=serif(44), fill=INK, anchor="lm")
    y = 420
    for text, size, color in lines:
        d.text((128, y), text, font=serif(size), fill=color, anchor="ls")
        y += int(size * 1.25)
    if sub:
        y += 30
        for s in sub:
            d.text((128, y), s, font=sans(34), fill=MUTED, anchor="ls")
            y += 52
    return im


title = card(
    [("One missed sentence,", 92, INK), ("and the next ten minutes are lost.", 92, INK)],
    [
        "Listening in a second language, hard of hearing, or a few seconds of lost focus:",
        "asking the teacher to repeat is awkward, and live captions scroll away.",
        "Backtrack brings the missed sentence back with one key.   Ryze Hacks 2026 · Accessible Education",
    ],
)
MEASURED = json.loads((Path(__file__).parent.parent / "docs" / "measured.json").read_text("utf8"))
how = card(
    [("How it works", 84, INK)],
    [
        "1.  Microphone or recording, 16 kHz mono, cut into 4 to 10 s windows at the quietest moment.",
        "2.  Whisper tiny.en (8-bit) runs in a Web Worker: transformers.js on WebAssembly. No server.",
        "3.  Timed text becomes sentences. Space holds the one spoken 1.5 s before the key press.",
        "4.  Pins become review cards. Sessions stay in this browser (IndexedDB).",
        "",
        *MEASURED["video_lines"],
    ],
)
outro = card(
    [("Runs in your browser.", 84, INK), ("Audio never leaves the device.", 84, INK)],
    [
        "Try it: backtrack-lecture.vercel.app",
        "Code: github.com/lutimize/backtrack (MIT)",
        "Demo audio: The Chemical History of a Candle, Lecture I, Michael Faraday. LibriVox, read by Availle, public domain.",
    ],
)

key_presses = [(x["wall"], x["key"]) for x in keys]


def key_at(w):
    for at, k in reversed(key_presses):
        if at <= w < at + 1.4:
            return k
    return None


cut_labels = []
for a, b in zip(cut_from, cut_to):
    cut_labels.append((b["wall"], f"skipped ahead {int(a['now'] // 60)}:{int(a['now'] % 60):02d} to {int(b['now'] // 60)}:{int(b['now'] % 60):02d}"))


def skipped_at(w):
    for at, label in cut_labels:
        if at <= w < at + 2.2:
            return label
    return None


def app_frame(w):
    i = max(0, bisect.bisect_right(frame_walls, w) - 1)
    im = Image.open(rec / "frames" / frames[i]["file"]).convert("RGB")
    if im.size != (W, APP_H):
        im = im.resize((W, APP_H), Image.LANCZOS)
    return i, im


# ---- video ----
tmp_video = rec / "video.mp4"
proc = subprocess.Popen(
    [FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
     "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", str(tmp_video)],
    stdin=subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
)
n_frames = int(total * FPS)
last_key, last_img = None, None
black = Image.new("RGB", (W, H), BONE)
for fi in range(n_frames):
    t = fi / FPS
    sw = src_wall(t)
    if sw is None:
        if t < TITLE:
            base, edge = title, min(t, TITLE - t)
        elif t < total - END:
            base, edge = how, min(t - (total - OUTRO), (total - END) - t)
        else:
            base, edge = outro, min(t - (total - END), total - t)
        a = max(0.0, min(1.0, edge / FADE))
        img = Image.blend(black, base, a) if a < 1 else base
    else:
        seg, w = sw
        idx, app = app_frame(w)
        k = (idx, caption_at(w), key_at(w), skipped_at(w))
        if k != last_key:
            img = Image.new("RGB", (W, H), BONE)
            img.paste(app, (0, 0))
            img.paste(strip(caption_at(w), key_at(w), skipped_at(w)), (0, APP_H))
            last_key, last_img = k, img
        img = last_img
        # fade at the joins with the cards
        into = t - TITLE
        outof = (total - OUTRO) - t
        a = max(0.0, min(1.0, min(into, outof) / FADE))
        if a < 1:
            img = Image.blend(black, img, a)
    proc.stdin.write(img.tobytes())
proc.stdin.close()
proc.wait()

# ---- audio ----
raw = subprocess.run([FFMPEG, "-hide_banner", "-loglevel", "error", "-i", lecture_mp3, "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
                     capture_output=True, check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
L = np.frombuffer(raw, dtype=np.float32)

media = T["media"]
plays = []  # (wall0, wall1, ct0)
for i, e in enumerate(media):
    if e["kind"] == "lecture" and e["ev"] == "playing":
        nxt = next((x for x in media[i + 1:] if x["kind"] == "lecture" and x["ev"] in ("pause", "ended")), None)
        plays.append((e["wall"], nxt["wall"] if nxt else 1e18, e["ct"]))
replays = [e for e in media if e["kind"] == "replay" and e["ev"] == "start"]

audio = np.zeros(int(total * SR) + SR, dtype=np.float32)
for (a, b), off in zip(segments, np.cumsum([TITLE] + seg_len[:-1])):
    n = int((b - a) * SR)
    w = a + np.arange(n) / SR
    seg_audio = np.zeros(n, dtype=np.float32)
    for w0, w1, ct0 in plays:
        sel = (w >= w0) & (w < w1)
        idx = ((ct0 + (w[sel] - w0)) * SR).astype(np.int64)
        ok = idx < len(L)
        tmp = np.zeros(sel.sum(), dtype=np.float32)
        tmp[ok] = L[idx[ok]]
        seg_audio[sel] += tmp
    for r in replays:
        rate, dur = r["rate"], r["seconds"] / r["rate"]
        sel = (w >= r["wall"]) & (w < r["wall"] + dur)
        pos = (max(0.0, r["start"] - 0.2) + (w[sel] - r["wall"]) * rate) * SR
        idx = pos.astype(np.int64)
        ok = idx < len(L)
        tmp = np.zeros(sel.sum(), dtype=np.float32)
        tmp[ok] = L[idx[ok]]
        seg_audio[sel] += tmp
    # 20 ms fades at the cuts so the jumps do not click
    f = int(0.02 * SR)
    seg_audio[:f] *= np.linspace(0, 1, f)
    seg_audio[-f:] *= np.linspace(1, 0, f)
    o = int(off * SR)
    audio[o:o + n] += seg_audio
audio = np.clip(audio[: int(total * SR)], -1, 1)
wav_path = rec / "audio.wav"
with wave.open(str(wav_path), "wb") as wf:
    wf.setnchannels(1)
    wf.setsampwidth(2)
    wf.setframerate(SR)
    wf.writeframes((audio * 32767).astype("<i2").tobytes())

out.parent.mkdir(parents=True, exist_ok=True)
subprocess.run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-i", str(tmp_video), "-i", str(wav_path), "-c:v", "copy", "-c:a", "aac", "-b:a", "160k",
                "-movflags", "+faststart", "-shortest", str(out)], check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
print(f"wrote {out} ({total:.1f} s)")
