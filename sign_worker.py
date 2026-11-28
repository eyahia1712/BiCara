"""BiCara sign recogniser (headless).

Reads live frames from the ESP-Mosaico camera (through the BiCara server),
tracks hands with MediaPipe, and recognises a built-in everyday sign set from
hand geometry, so no training is needed. Recognised signs are posted to the
server, which shows them on the Mosaico screen and has the Agora agent speak
the sentence through the Mosaico speaker.

Run:  .venv/bin/python sign_worker.py   (server must be running on :3000)
"""
from __future__ import annotations

import math
import os
import threading
import time

import cv2
import mediapipe as mp
import numpy as np
import requests

SERVER = os.environ.get("BICARA_URL", "http://localhost:3000")
ROTATE = int(os.environ.get("BICARA_ROTATE", "270"))  # degrees clockwise to make the frame upright
MODEL = os.path.join(os.path.dirname(__file__), "models", "hand_landmarker.task")
STABLE_FRAMES = int(os.environ.get("BICARA_STABLE", "5"))
PAUSE_TO_SPEAK = float(os.environ.get("BICARA_PAUSE", "1.0"))
COOLDOWN = float(os.environ.get("BICARA_COOLDOWN", "0.9"))
MAX_SIGNS = int(os.environ.get("BICARA_MAX", "4"))

# ---------------------------------------------------------------- everyday sign set
# Each entry: word -> (description shown to users). ASL-inspired handshapes; some
# signs that normally move are recognised by their key handshape.
EVERYDAY = {
    "HELLO": "Open hand, all five fingers up",
    "THANK-YOU": "Flat hand, fingers together pointing up (thumb in)",
    "PLEASE": "Flat hand, fingers together pointing sideways",
    "YES": "Thumbs up",
    "NO": "Thumbs down",
    "OK": "Thumb and index make a circle, other fingers up",
    "I-LOVE-YOU": "Thumb, index and pinky up",
    "WAIT": "Index finger up (one moment)",
    "YOU": "Index finger pointing forward / sideways",
    "ME": "Pinky only up",
    "SEE": "Index and middle up (V)",
    "WATER": "Index, middle and ring up (W)",
    "CALL": "Thumb and pinky out (phone)",
    "LATER": "Thumb and index out (L)",
    "SORRY": "Closed fist",
    "EAT": "All fingertips pinched together",
    "SLOW": "Open hand pointing down",
    "DOCTOR": "Thumb, index and middle up (3)",
    "HELP": "One fist on top of an open hand (two hands)",
    "WHAT": "Two open hands",
    "PAIN": "Two index fingers pointing at each other",
    "STOP": "Two fists",
    "FRIEND": "Two hands, index + middle up (V V)",
    "FOUR": "Four fingers up, thumb in, pointing down",
}


def _d(a, b):
    return math.hypot(a.x - b.x, a.y - b.y)


def finger_states(lm):
    """Return (thumb, index, middle, ring, pinky) extended flags and helper values."""
    wrist = lm[0]
    palm = max(_d(wrist, lm[9]), 1e-6)
    ext = []
    for tip, pip in ((8, 6), (12, 10), (16, 14), (20, 18)):
        ext.append(_d(lm[tip], wrist) > _d(lm[pip], wrist) * 1.12)
    # Thumb: tip far from the index knuckle and from the palm centre.
    thumb = _d(lm[4], lm[5]) > 0.55 * palm and _d(lm[4], lm[17]) > 0.9 * palm
    return [thumb, *ext], palm


def direction(lm):
    """Main pointing direction of the hand: up / down / side."""
    dx = lm[9].x - lm[0].x
    dy = lm[9].y - lm[0].y
    if abs(dy) >= abs(dx):
        return "up" if dy < 0 else "down"
    return "side"


def one_hand(lm):
    f, palm = finger_states(lm)
    t, i, m, r, p = f
    dirn = direction(lm)
    pinch = max(_d(lm[k], lm[4]) for k in (8, 12, 16, 20)) < 0.45 * palm
    ok_circle = _d(lm[4], lm[8]) < 0.28 * palm and m and r and p
    if ok_circle:
        return "OK"
    if pinch and not (i or m or r or p):
        return "EAT"
    if t and not (i or m or r or p):
        # thumbs up / down by thumb tip relative to wrist
        return "YES" if lm[4].y < lm[2].y else "NO"
    if t and i and m and r and p:
        return "HELLO" if dirn == "up" else ("SLOW" if dirn == "down" else "HELLO")
    if not t and i and m and r and p:
        return {"up": "THANK-YOU", "side": "PLEASE", "down": "FOUR"}[dirn]
    if t and i and p and not m and not r:
        return "I-LOVE-YOU"
    if t and p and not (i or m or r):
        return "CALL"
    if t and i and not (m or r or p):
        return "LATER"
    if t and i and m and not (r or p):
        return "DOCTOR"
    if i and m and r and not p:
        return "WATER"
    if i and m and not (r or p):
        return "SEE"
    if i and not (m or r or p):
        return "WAIT" if dirn == "up" else "YOU"
    if p and not (i or m or r):
        return "ME"
    if not (t or i or m or r or p):
        return "SORRY"
    return None


def two_hands(a, b):
    fa, _ = finger_states(a)
    fb, _ = finger_states(b)
    na, nb = sum(fa[1:]), sum(fb[1:])
    if na == 0 and nb == 0:
        return "STOP"
    if (na == 0 and nb >= 4) or (nb == 0 and na >= 4):
        return "HELP"
    if na >= 4 and nb >= 4:
        return "WHAT"
    only_index = lambda f: f[1] and not (f[2] or f[3] or f[4])
    if only_index(fa) and only_index(fb):
        return "PAIN"
    v = lambda f: f[1] and f[2] and not (f[3] or f[4])
    if v(fa) and v(fb):
        return "FRIEND"
    return None


def classify(result):
    hands = result.hand_landmarks or []
    if not hands:
        return None
    if len(hands) >= 2:
        two = two_hands(hands[0], hands[1])
        if two:
            return two
    # Use the larger (closer) hand.
    main = max(hands, key=lambda lm: _d(lm[0], lm[9]))
    return one_hand(main)


# ---------------------------------------------------------------- main loop
def post(path, body):
    # Fire-and-forget so the camera loop never waits on the network.
    threading.Thread(target=_post, args=(path, body), daemon=True).start()


def _post(path, body):
    try:
        requests.post(SERVER + path, json=body, timeout=3)
    except requests.RequestException as exc:
        print("post failed", path, exc)


def main():
    opts = mp.tasks.vision.HandLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(model_asset_path=MODEL),
        running_mode=mp.tasks.vision.RunningMode.VIDEO,
        num_hands=2,
        min_hand_detection_confidence=0.5,
        min_tracking_confidence=0.5,
    )
    landmarker = mp.tasks.vision.HandLandmarker.create_from_options(opts)
    rot = {90: cv2.ROTATE_90_CLOCKWISE, 180: cv2.ROTATE_180, 270: cv2.ROTATE_90_COUNTERCLOCKWISE}.get(ROTATE)
    post("/api/signs/vocab", {"signs": EVERYDAY})
    print(f"BiCara worker: {len(EVERYDAY)} everyday signs, reading {SERVER}")

    session = requests.Session()
    webcam = None            # fallback when the Mosaico camera sends no frames
    device_fail = 0
    last_label, streak, committed = None, 0, None
    tokens: list[str] = []
    last_token_t = 0.0
    last_hand_t = 0.0
    t0 = time.monotonic()
    last_rot_check = 0.0
    instant = True
    while True:
        if time.monotonic() - last_rot_check > 2:
            last_rot_check = time.monotonic()
            try:
                deg = int(session.get(SERVER + "/api/rotation", timeout=1).json().get("rotation", ROTATE))
                instant = session.get(SERVER + "/api/settings", timeout=1).json().get("mode") == "instant"
                rot = {90: cv2.ROTATE_90_CLOCKWISE, 180: cv2.ROTATE_180, 270: cv2.ROTATE_90_COUNTERCLOCKWISE}.get(deg)
            except Exception:
                pass
        img = None
        if webcam is None:
            try:
                r = session.get(SERVER + "/api/device/frame.jpg?demand=1", timeout=3)
                if r.status_code == 200:
                    img = cv2.imdecode(np.frombuffer(r.content, np.uint8), cv2.IMREAD_COLOR)
                    device_fail = 0
            except requests.RequestException:
                pass
            if img is None:
                device_fail += 1
                if device_fail >= 4 and os.environ.get("BICARA_FALLBACK", "off") == "webcam":
                    webcam = cv2.VideoCapture(0)
                    print("Mosaico camera has no frames: using laptop webcam as fallback")
                    post("/api/camera/source", {"source": "webcam"})
                else:
                    time.sleep(0.3)
                continue
            if rot is not None and r.headers.get("X-Source", "mosaico") == "mosaico":
                img = cv2.rotate(img, rot)
        else:
            ok, img = webcam.read()
            if not ok:
                time.sleep(0.1)
                continue
            img = cv2.flip(img, 1)
            ok, jpg = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 70])
            if ok and int(time.monotonic() * 10) % 2 == 0:
                try:
                    session.post(SERVER + "/api/camera/frame", data=jpg.tobytes(),
                                 headers={"Content-Type": "image/jpeg"}, timeout=1)
                except requests.RequestException:
                    pass
        h, w = img.shape[:2]
        if max(h, w) > 640:
            s = 640 / max(h, w)
            img = cv2.resize(img, (int(w * s), int(h * s)))
        rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        ts = int((time.monotonic() - t0) * 1000)
        result = landmarker.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), ts)
        label = classify(result)
        now = time.monotonic()

        if result.hand_landmarks:
            last_hand_t = now
        if label and label == last_label:
            streak += 1
        else:
            last_label, streak = label, 1
        # Accept a sign only when it is held steadily, then wait a moment before the next one.
        if label and streak >= STABLE_FRAMES and label != committed and now - last_token_t > COOLDOWN:
            committed = label
            if not tokens or tokens[-1] != label:
                tokens.append(label)
                last_token_t = now
                print("sign:", label, "| sentence:", " ".join(tokens))
                post("/api/signs/token", {"sign": label, "tokens": tokens})
                if instant:                       # speak this sign right away
                    post("/api/signs/speak", {"tokens": [label]})
                    tokens = []
        if not result.hand_landmarks:
            committed = None
        # Speak shortly after the last new sign (or when the sentence is full).
        if tokens and (now - last_token_t > PAUSE_TO_SPEAK or len(tokens) >= MAX_SIGNS):
            print("speak:", " ".join(tokens))
            post("/api/signs/speak", {"tokens": tokens})
            tokens = []


if __name__ == "__main__":
    main()
