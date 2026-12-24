#!/usr/bin/env python3
"""Service local de synthese vocale Kyutai Pocket TTS pour Bridget Desktop.

Ecoute uniquement sur 127.0.0.1 (port 9472 par defaut).
Precharge le modele francais et la voix Estelle pour repondre en moins d'une seconde.
Prend en charge les voix integrees (FR/EN) et les voix personnelles (.wav)
des que l'acces au clonage Kyutai est active sur Hugging Face.
"""
from __future__ import annotations

import io
import json
import os
import signal
import sys
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np

HOST = os.environ.get("BRIDGET_TTS_HOST", "127.0.0.1")
PORT = int(os.environ.get("BRIDGET_TTS_PORT", "9472"))
DEFAULT_VOICES_DIR = Path.home() / "Library/Application Support/Bridget Desktop/voices"
VOICES_DIR = Path(os.environ.get("BRIDGET_TTS_VOICES_DIR", str(DEFAULT_VOICES_DIR)))
MAX_BODY = 64 * 1024
MAX_TEXT = 1800

BUILTIN_VOICES = [
    {"id": "kyutai:estelle", "key": "estelle", "label": "Estelle (Kyutai, FR)", "lang": "fr", "kind": "builtin"},
    {"id": "kyutai:cosette", "key": "cosette", "label": "Cosette (Kyutai, FR)", "lang": "fr", "kind": "builtin"},
    {"id": "kyutai:fantine", "key": "fantine", "label": "Fantine (Kyutai, FR)", "lang": "fr", "kind": "builtin"},
    {"id": "kyutai:eponine", "key": "eponine", "label": "Éponine (Kyutai, FR)", "lang": "fr", "kind": "builtin"},
    {"id": "kyutai:marius", "key": "marius", "label": "Marius (Kyutai, FR)", "lang": "fr", "kind": "builtin"},
    {"id": "kyutai:jean", "key": "jean", "label": "Jean (Kyutai, FR)", "lang": "fr", "kind": "builtin"},
    {"id": "kyutai:charles", "key": "charles", "label": "Charles (Kyutai, FR)", "lang": "fr", "kind": "builtin"},
    {"id": "kyutai:paul", "key": "paul", "label": "Paul (Kyutai, FR)", "lang": "fr", "kind": "builtin"},
    {"id": "kyutai:alba", "key": "alba", "label": "Alba (Kyutai, EN)", "lang": "en", "kind": "builtin"},
    {"id": "kyutai:george", "key": "george", "label": "George (Kyutai, EN)", "lang": "en", "kind": "builtin"},
    {"id": "kyutai:jane", "key": "jane", "label": "Jane (Kyutai, EN)", "lang": "en", "kind": "builtin"},
    {"id": "kyutai:michael", "key": "michael", "label": "Michael (Kyutai, EN)", "lang": "en", "kind": "builtin"},
]
BUILTIN_BY_ID = {v["id"]: v for v in BUILTIN_VOICES}
BUILTIN_BY_KEY = {v["key"]: v for v in BUILTIN_VOICES}


def lang_name(code: str) -> str:
    return "english" if str(code).lower().startswith("en") else "french"


class PocketService:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._models: dict[str, object] = {}
        self._states: dict[tuple[str, str], object] = {}
        self._cloning_ok: bool | None = None
        self._cloning_checked_at = 0.0
        self._cloning_probe_error = ""

    def _has_cloning_weights(self, model) -> bool:
        return bool(getattr(model, "has_voice_cloning", False))

    def _probe_cloning_access(self, force: bool = False) -> bool:
        now = time.monotonic()
        if not force and self._cloning_ok is not None and (self._cloning_ok or now - self._cloning_checked_at < 30.0):
            return self._cloning_ok
        self._cloning_checked_at = now
        try:
            import urllib.request
            from huggingface_hub import hf_hub_url
            from huggingface_hub.utils import build_hf_headers

            url = hf_hub_url("kyutai/pocket-tts", "tts_b6369a24.safetensors")
            req = urllib.request.Request(url, method="HEAD", headers=build_hf_headers())
            with urllib.request.urlopen(req, timeout=3):
                self._cloning_ok = True
                self._cloning_probe_error = ""
                return True
        except Exception as exc:
            self._cloning_ok = False
            self._cloning_probe_error = type(exc).__name__
            return False

    def _get_model(self, lang: str, need_cloning: bool = False):
        key = lang_name(lang)
        model = self._models.get(key)
        if model is not None and need_cloning and not self._has_cloning_weights(model):
            if self._probe_cloning_access(force=True):
                # L'acces au clonage vient d'etre accorde : recharger avec les poids complets.
                self._models.pop(key, None)
                self._states = {k: v for k, v in self._states.items() if k[0] != key}
                model = None
        if model is None:
            from pocket_tts import TTSModel

            t0 = time.perf_counter()
            model = TTSModel.load_model(key)
            self._models[key] = model
            if self._has_cloning_weights(model):
                self._cloning_ok = True
            print(
                f"[bridget-tts] modele {key} charge en {time.perf_counter() - t0:.2f}s "
                f"(clonage={'oui' if self._has_cloning_weights(model) else 'non'})",
                file=sys.stderr,
                flush=True,
            )
        return model

    def warmup(self) -> None:
        with self._lock:
            model = self._get_model("fr")
            state = model.get_state_for_audio_prompt("estelle")
            self._states[("french", "kyutai:estelle")] = state
            # Premier appel court pour chauffer le cache interne
            for _ in model.generate_audio_stream(state, "Prêt."):
                pass
            print("[bridget-tts] estelle prete", file=sys.stderr, flush=True)

    def list_custom_files(self) -> list[tuple[str, str, Path]]:
        if not VOICES_DIR.is_dir():
            return []
        rows = []
        for path in sorted(VOICES_DIR.glob("*.wav")):
            if not path.is_file() or path.name.startswith("."):
                continue
            stem = path.stem.strip().lower()
            if not stem or not all(c.isalnum() or c in "-_" for c in stem):
                continue
            display = stem.replace("-", " ").replace("_", " ").title()
            rows.append((f"kyutai:custom:{stem}", display, path))
        return rows

    def voices_payload(self) -> dict:
        custom_files = self.list_custom_files()
        cloning = any(self._has_cloning_weights(m) for m in self._models.values())
        if not cloning and custom_files:
            cloning = self._probe_cloning_access()
        voices = []
        for cid, display, _path in custom_files:
            if cloning:
                voices.append({
                    "id": cid,
                    "label": f"{display} (Ma voix, Kyutai)",
                    "lang": "fr",
                    "kind": "custom",
                    "available": True,
                })
        for v in BUILTIN_VOICES:
            voices.append({
                "id": v["id"],
                "label": v["label"],
                "lang": v["lang"],
                "kind": "builtin",
                "available": True,
            })
        return {
            "ok": True,
            "engine": "kyutai-pocket-tts",
            "defaultVoice": "kyutai:estelle",
            "cloning": cloning,
            "pendingCustomVoices": [display for _, display, _ in custom_files] if not cloning else [],
            "voices": voices,
        }

    def _resolve_voice(self, requested: str | None, requested_lang: str | None) -> tuple[str, str, str | Path]:
        raw = (requested or "kyutai:estelle").strip()
        if raw.startswith("kyutai:custom:"):
            stem = raw[len("kyutai:custom:"):]
            for cid, _display, path in self.list_custom_files():
                if cid == raw:
                    return cid, lang_name(requested_lang or "fr"), path
            raise ValueError(f"Voix personnelle introuvable : {stem}")
        info = BUILTIN_BY_ID.get(raw) or BUILTIN_BY_KEY.get(raw.lower())
        if info:
            lang = lang_name(requested_lang or info["lang"])
            return info["id"], lang, info["key"]
        return "kyutai:estelle", lang_name(requested_lang or "fr"), "estelle"

    def synthesize(self, text: str, voice: str | None = None, lang: str | None = None) -> tuple[bytes, str, int, int]:
        clean = " ".join(str(text or "").split()).strip()
        if not clean:
            raise ValueError("Texte vide.")
        if len(clean) > MAX_TEXT:
            raise ValueError("Segment trop long pour la synthese vocale.")
        voice_id, model_lang, prompt = self._resolve_voice(voice, lang)
        need_cloning = isinstance(prompt, Path)
        with self._lock:
            model = self._get_model(model_lang, need_cloning=need_cloning)
            if need_cloning and not self._has_cloning_weights(model):
                raise PermissionError(
                    "L'acces au clonage vocal Kyutai n'est pas encore active sur Hugging Face. "
                    "Ouvrez huggingface.co/kyutai/pocket-tts puis acceptez les conditions."
                )
            cache_key = (model_lang, voice_id)
            state = self._states.get(cache_key)
            if state is None:
                state = model.get_state_for_audio_prompt(str(prompt))
                self._states[cache_key] = state
            t0 = time.perf_counter()
            chunks = []
            for chunk in model.generate_audio_stream(state, clean):
                arr = chunk.detach().cpu().numpy() if hasattr(chunk, "detach") else np.asarray(chunk)
                chunks.append(arr.flatten())
            gen_ms = int((time.perf_counter() - t0) * 1000)
            sr = int(getattr(model, "sample_rate", 24000))
            audio = np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)
            dur_ms = int(len(audio) / sr * 1000)
            pcm = (np.clip(audio, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
            buf = io.BytesIO()
            with wave.open(buf, "wb") as wav:
                wav.setparams((1, 2, sr, 0, "NONE", "not compressed"))
                wav.writeframes(pcm)
            return buf.getvalue(), voice_id, dur_ms, gen_ms


SERVICE = PocketService()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:
        return

    def _send_json(self, status: int, body: dict) -> None:
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        if self.path == "/health":
            payload = SERVICE.voices_payload()
            self._send_json(200, {
                "ok": True,
                "engine": payload["engine"],
                "defaultVoice": payload["defaultVoice"],
                "loaded": sorted(SERVICE._models.keys()),
                "cloning": payload["cloning"],
                "pendingCustomVoices": payload["pendingCustomVoices"],
            })
            return
        if self.path == "/voices":
            self._send_json(200, SERVICE.voices_payload())
            return
        self._send_json(404, {"ok": False, "error": "Route inconnue."})

    def do_POST(self) -> None:
        if self.path != "/synthesize":
            self._send_json(404, {"ok": False, "error": "Route inconnue."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_BODY:
                self._send_json(400, {"ok": False, "error": "Requete invalide ou trop volumineuse."})
                return
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            wav_bytes, voice_id, dur_ms, gen_ms = SERVICE.synthesize(
                data.get("text", ""),
                data.get("voice"),
                data.get("lang"),
            )
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(wav_bytes)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-TTS-Voice", voice_id)
            self.send_header("X-TTS-Duration-Ms", str(dur_ms))
            self.send_header("X-TTS-Gen-Ms", str(gen_ms))
            self.end_headers()
            self.wfile.write(wav_bytes)
        except PermissionError as exc:
            self._send_json(403, {"ok": False, "error": str(exc)})
        except ValueError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
        except BrokenPipeError:
            return
        except Exception as exc:
            print(f"[bridget-tts] erreur synthese: {exc}", file=sys.stderr, flush=True)
            self._send_json(500, {"ok": False, "error": "Erreur interne de synthese vocale."})


def main() -> None:
    if HOST != "127.0.0.1":
        raise SystemExit("Le service vocal ecoute uniquement sur 127.0.0.1.")
    SERVICE.warmup()
    server = ThreadingHTTPServer((HOST, PORT), Handler)

    def shutdown(_sig, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    print(f"[bridget-tts] actif sur http://{HOST}:{PORT}", file=sys.stderr, flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
