# SPDX-FileCopyrightText: © 2026 Echosky (readeck ra_full and readeck ra_lite)
#
# SPDX-License-Identifier: AGPL-3.0-only

"""A tiny OpenAI-compatible speech server for Piper (readeck ra_lite).

POST /v1/audio/speech {"input", "voice", "speed", "response_format"}
returns MP3 (or WAV) audio. Voices are Piper .onnx models in PIPER_VOICES.
"""

import io
import os
import threading
import wave

from flask import Flask, Response, jsonify, request
from piper import PiperVoice, SynthesisConfig
from waitress import serve

try:
    import lameenc
except ImportError:  # pragma: no cover
    lameenc = None

VOICES_DIR = os.environ.get("PIPER_VOICES", "/opt/piper/voices")
DEFAULT_VOICE = os.environ.get("PIPER_VOICE", "en_US-lessac-medium")
MAX_CHARS = 10000

app = Flask(__name__)
voices: dict = {}
load_lock = threading.Lock()
# One synthesis at a time keeps memory and CPU predictable on small boards.
synth_lock = threading.Lock()


def voice_names():
    return sorted(f[:-5] for f in os.listdir(VOICES_DIR) if f.endswith(".onnx"))


def get_voice(name):
    if not name or name not in voice_names():
        name = DEFAULT_VOICE
    with load_lock:
        voice = voices.get(name)
        if voice is None:
            voice = PiperVoice.load(os.path.join(VOICES_DIR, name + ".onnx"))
            voices[name] = voice
    return voice


def to_mp3(pcm: bytes, rate: int) -> bytes:
    enc = lameenc.Encoder()
    enc.set_bit_rate(48)
    enc.set_in_sample_rate(rate)
    enc.set_channels(1)
    enc.set_quality(5)
    return enc.encode(pcm) + enc.flush()


def to_wav(pcm: bytes, rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return buf.getvalue()


@app.post("/v1/audio/speech")
def speech():
    data = request.get_json(force=True, silent=True) or {}
    text = str(data.get("input") or "").strip()
    if not text:
        return jsonify(error="input is required"), 400
    if len(text) > MAX_CHARS:
        return jsonify(error="input is too long"), 413
    try:
        speed = min(4.0, max(0.25, float(data.get("speed") or 1)))
    except (TypeError, ValueError):
        speed = 1.0

    voice = get_voice(data.get("voice"))
    base = getattr(voice.config, "length_scale", None) or 1.0
    cfg = SynthesisConfig(length_scale=base / speed)

    # Readeck drops requests it no longer needs (after a skip); stop working
    # on them, so the engine moves on to the text the listener wants now.
    gone = request.environ.get("waitress.client_disconnected", lambda: False)
    pcm = bytearray()
    with synth_lock:
        if gone():
            return Response(status=499)
        for chunk in voice.synthesize(text, cfg):
            if gone():
                return Response(status=499)
            pcm += chunk.audio_int16_bytes
    rate = voice.config.sample_rate

    if data.get("response_format", "mp3") == "mp3" and lameenc is not None:
        return Response(to_mp3(bytes(pcm), rate), mimetype="audio/mpeg")
    return Response(to_wav(bytes(pcm), rate), mimetype="audio/wav")


@app.get("/v1/audio/voices")
def list_voices():
    return jsonify(voices=voice_names())


@app.get("/health")
def health():
    return jsonify(status="ok")


if __name__ == "__main__":
    get_voice(DEFAULT_VOICE)  # load the default voice up front
    serve(
        app,
        host=os.environ.get("PIPER_HOST", "127.0.0.1"),
        port=int(os.environ.get("PIPER_PORT", "5000")),
        threads=4,
        # Lets waitress notice when a client has gone away mid-request.
        channel_request_lookahead=1,
    )
