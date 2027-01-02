"""Reprise locale sans compte, sans modèle distant et sans journal personnel."""

import base64
import http.server
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import sqlite3
import subprocess
import tempfile
import threading

Fixture = runpy.run_path(
    str(
        Path(__file__).resolve().parents[1]
        / "090-codex-interactif/probe_shared_session.py"
    )
)["Fixture"]
IMAGE = (
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC"
    "AAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)
CONFIG = {"features": {"rollout_image_blobs": True}}


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def session(home, port, thread=None):
    cmd = [
        shutil.which("codex"),
        "-c",
        'model_provider="fixture"',
        "-c",
        'model="fixture"',
        "-c",
        'model_providers.fixture.name="fixture"',
        "-c",
        'model_providers.fixture.wire_api="responses"',
        "-c",
        f'model_providers.fixture.base_url="http://127.0.0.1:{port}/v1"',
        "-c",
        "model_providers.fixture.requires_openai_auth=false",
        "app-server",
    ]
    env = {"HOME": str(home), "CODEX_HOME": str(home), "PATH": os.environ["PATH"]}
    proc = subprocess.Popen(
        cmd, cwd=home, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE
    )

    def send(method, params, n=None):
        data = {"method": method, "params": params}
        if n is not None:
            data["id"] = n
        proc.stdin.write(json.dumps(data).encode() + b"\n")
        proc.stdin.flush()
        if n is not None:
            while True:
                result = json.loads(proc.stdout.readline())
                if result.get("id") == n:
                    check("result" in result, method + " refusée")
                    return result["result"]

    try:
        send(
            "initialize",
            {
                "clientInfo": {"name": "bridget", "version": "383"},
                "capabilities": {"experimentalApi": True},
            },
            1,
        )
        send("initialized", {})
        if thread is None:
            response = send(
                "thread/start",
                {
                    "historyMode": "paginated",
                    "config": CONFIG,
                    "cwd": str(home),
                    "sandbox": "read-only",
                    "approvalPolicy": "never",
                },
                2,
            )
            thread = response["thread"]["id"]
            send(
                "thread/name/set", {"threadId": thread, "name": "Bridget interactif"}, 3
            )
            send("thread/resume", {"threadId": thread, "excludeTurns": True}, 4)
            items = [{"type": "text", "text": "Test local"}] + [
                {"type": "image", "url": IMAGE}
            ] * 2
            send("turn/start", {"threadId": thread, "input": items}, 5)
            while True:
                event = json.loads(proc.stdout.readline())
                if event.get("method") == "turn/completed":
                    check(
                        event["params"]["turn"]["status"] == "completed",
                        "Tour incomplet",
                    )
                    break
        else:
            result = send(
                "thread/resume",
                {
                    "threadId": thread,
                    "config": CONFIG,
                    "excludeTurns": True,
                    "sandbox": "read-only",
                },
                6,
            )["thread"]
            check(result["id"] == thread and not result["turns"], "Identité ou reprise")
            turns = send("thread/turns/list", {"threadId": thread, "limit": 1}, 7)
            check(
                json.dumps(turns).count(IMAGE) == 2,
                "Les deux images doivent être identiques",
            )
        return thread
    finally:
        proc.stdin.close()
        proc.wait(timeout=8)
        proc.stdout.close()


def probe(linked, port):
    with tempfile.TemporaryDirectory() as root:
        home = Path(root) / "profil"
        home.mkdir(mode=0o700)
        if linked:
            external = Path(root) / "disque/sessions"
            external.mkdir(parents=True)
            (home / "sessions").symlink_to(external)
        thread = session(home, port)
        session(home, port, thread)
        path = home / "rollout-images/images_1.sqlite"
        (journal,) = (home / "sessions").rglob("rollout-*.jsonl")
        if linked:
            check(
                not path.exists() and IMAGE in journal.read_text(),
                "Original absent du journal",
            )
        else:
            check(IMAGE not in journal.read_text(), "Original encore intégré")
            with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as db:
                rows = db.execute("SELECT bytes FROM images").fetchall()
                check(
                    rows == [(base64.b64decode(IMAGE.split(",")[1]),)],
                    "Original ou doublon",
                )
        print("Dossier lié" if linked else "Dossier direct", "relecture exacte")


def raise_timeout(*_):
    raise TimeoutError("Échéance de la sonde")


if __name__ == "__main__":
    signal.signal(signal.SIGALRM, raise_timeout)
    signal.alarm(40)
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for linked in (False, True):
                probe(linked, server.server_port)
        finally:
            server.shutdown()
