#!/usr/bin/env python3
"""Pair this Windows device with the swarm view using a short pairing code.

The code is created on an already paired device (or with swarm-view-auth.py).
The Worker returns a private device key once; this script stores it in the
key file and updates ~/.agents/swarm-view.json for the bridge.
"""
from __future__ import annotations

import argparse
import json
import os
import socket
import sys
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_URL = "https://swarm.tovie.it.com"
DEFAULT_CONFIG = Path.home() / ".agents" / "swarm-view.json"
DEFAULT_KEY = Path.home() / ".agents" / "swarm-view-key.txt"


def post_json(url: str, payload: dict, headers: dict | None = None, timeout: float = 15.0):
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "content-type": "application/json; charset=utf-8",
            "accept": "application/json",
            "user-agent": "swarm-view-pair/1.0",
            **(headers or {}),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            body = json.loads(error.read().decode("utf-8"))
        except Exception:
            body = {}
        return error.code, body
    except Exception as error:
        return 0, {"error": f"{type(error).__name__}: {error}"}


def main() -> int:
    parser = argparse.ArgumentParser(description="Koppel dit apparaat met een korte koppelcode aan de swarm view.")
    parser.add_argument("--url", default="", help="Worker-URL (standaard uit config of https://swarm.tovie.it.com).")
    parser.add_argument("--code", default=os.environ.get("SWARM_PAIR_CODE", ""), help="Koppelcode, bijvoorbeeld ABCD-EFGH.")
    parser.add_argument("--device", default="", help="Apparaat-id (standaard uit config of hostnaam).")
    parser.add_argument("--key-file", default="", help="Pad voor de apparaatsleutel.")
    parser.add_argument("--config", default=str(DEFAULT_CONFIG), help="Pad voor ~/.agents/swarm-view.json.")
    parser.add_argument("--no-config", action="store_true", help="Alleen de sleutel schrijven, geen config bijwerken.")
    args = parser.parse_args()

    config_path = Path(args.config).expanduser()
    config = {}
    if config_path.exists():
        try:
            loaded = json.loads(config_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                config = loaded
        except Exception:
            config = {}

    url = (args.url or config.get("url") or DEFAULT_URL).strip().rstrip("/")
    code = args.code.strip()
    if not code:
        print("Geef een koppelcode mee met --code of SWARM_PAIR_CODE.", file=sys.stderr)
        return 2

    status, data = post_json(
        f"{url}/api/auth/pair/redeem",
        {"code": code, "returnToken": True},
        {"x-swarm-client": "bridge"},
    )
    if status != 200 or not data.get("token"):
        message = data.get("error") or f"HTTP {status}"
        print(f"Koppelen mislukt: {message}", file=sys.stderr)
        return 1

    device = data.get("device") if isinstance(data.get("device"), dict) else {}
    device_id = str(device.get("id") or args.device or config.get("device") or socket.gethostname() or "device").strip()
    key_path = Path(args.key_file or config.get("keyFile") or DEFAULT_KEY).expanduser()
    key_path.parent.mkdir(parents=True, exist_ok=True)
    key_path.write_text(str(data["token"]).strip() + "\n", encoding="utf-8")

    if not args.no_config:
        config.update({
            "url": url,
            "keyFile": str(key_path).replace("\\", "/"),
            "device": device_id,
        })
        config_path.parent.mkdir(parents=True, exist_ok=True)
        config_path.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")

    print(f"Gekoppeld als {device.get('name') or device_id} ({device_id}).")
    print(f"Sleutel: {key_path}")
    if not args.no_config:
        print(f"Config: {config_path}")
    print("Start nu de brug opnieuw (of gebruik scripts/win/install.ps1).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
