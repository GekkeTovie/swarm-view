#!/usr/bin/env python3
"""Admin and recovery helper for swarm view devices.

Uses the Worker admin secret (SWARM_KEY) to list devices, create or rotate
device keys, create pairing codes, and revoke a device. Keep the admin key
outside the repository, for example in ~/.agents/swarm-view-admin-key.txt.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_URL = "https://swarm.tovie.it.com"
DEFAULT_ADMIN_KEY = Path.home() / ".agents" / "swarm-view-admin-key.txt"


def load_admin_key(args) -> str:
    if args.admin_key:
        return args.admin_key.strip()
    env = os.environ.get("SWARM_ADMIN_KEY", "").strip()
    if env:
        return env
    path = Path(args.admin_key_file).expanduser()
    if path.exists():
        value = path.read_text(encoding="utf-8").strip()
        if value:
            return value
    raise SystemExit(f"Geen admin-sleutel gevonden. Zet hem in {path}, gebruik --admin-key of SWARM_ADMIN_KEY.")


def call(method: str, url: str, admin_key: str, payload: dict | None = None):
    headers = {
        "x-swarm-key": admin_key,
        "accept": "application/json",
        "user-agent": "swarm-view-auth/1.0",
    }
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["content-type"] = "application/json; charset=utf-8"
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            body = json.loads(error.read().decode("utf-8"))
        except Exception:
            body = {}
        return error.code, body
    except Exception as error:
        return 0, {"error": f"{type(error).__name__}: {error}"}


def print_devices(devices):
    if not devices:
        print("Geen apparaten gekoppeld.")
        return
    for device in devices:
        print(
            f"{device.get('id', ''):<22} {device.get('kind', ''):<8} "
            f"{device.get('name', ''):<22} laatst gezien: {device.get('lastSeenAt') or '-'}"
        )


def main() -> int:
    parser = argparse.ArgumentParser(description="Beheer apparaten en koppelcodes voor de swarm view.")
    parser.add_argument("--url", default=DEFAULT_URL, help="Worker-URL.")
    parser.add_argument("--admin-key", default="", help="Admin-sleutel (SWARM_KEY).")
    parser.add_argument("--admin-key-file", default=str(DEFAULT_ADMIN_KEY), help="Bestand met de admin-sleutel.")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("list", help="Toon gekoppelde apparaten.")

    create = sub.add_parser("create", help="Maak een apparaat met een eigen sleutel.")
    create.add_argument("--device", required=True)
    create.add_argument("--name", default="")
    create.add_argument("--kind", default="device")
    create.add_argument("--rotate", action="store_true")
    create.add_argument("--write-key", default="", help="Schrijf de nieuwe sleutel naar dit bestand.")

    reset = sub.add_parser("reset", help="Vernieuw de sleutel van een bestaand apparaat.")
    reset.add_argument("--device", required=True)
    reset.add_argument("--name", default="")
    reset.add_argument("--kind", default="device")
    reset.add_argument("--write-key", default="", help="Schrijf de nieuwe sleutel naar dit bestand.")

    pair = sub.add_parser("pair", help="Maak een korte koppelcode voor een apparaat.")
    pair.add_argument("--device", required=True)
    pair.add_argument("--name", default="")
    pair.add_argument("--kind", default="device")

    revoke = sub.add_parser("revoke", help="Trek een apparaat in.")
    revoke.add_argument("--device", required=True)

    args = parser.parse_args()
    admin_key = load_admin_key(args)
    base = args.url.rstrip("/")

    if args.command == "list":
        status, data = call("GET", f"{base}/api/auth/admin/devices", admin_key)
        if status != 200:
            print(f"Ophalen mislukt: {data.get('error') or status}", file=sys.stderr)
            return 1
        print_devices(data.get("devices") or [])
        return 0

    if args.command in ("create", "reset"):
        payload = {
            "id": args.device,
            "name": args.name or args.device,
            "kind": args.kind,
            "rotate": args.command == "reset" or args.rotate,
        }
        status, data = call("POST", f"{base}/api/auth/admin/devices", admin_key, payload)
        if status != 200:
            print(f"Mislukt: {data.get('error') or status}", file=sys.stderr)
            return 1
        token = data.get("token") or ""
        device = data.get("device") or {}
        print(f"Apparaat: {device.get('id')} ({device.get('name')}, {device.get('kind')})")
        if args.write_key:
            path = Path(args.write_key).expanduser()
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(token + "\n", encoding="utf-8")
            print(f"Sleutel geschreven naar: {path}")
        else:
            print(f"Sleutel: {token}")
        return 0

    if args.command == "pair":
        payload = {"deviceId": args.device, "deviceName": args.name or args.device, "kind": args.kind}
        status, data = call("POST", f"{base}/api/auth/admin/pair", admin_key, payload)
        if status != 200:
            print(f"Mislukt: {data.get('error') or status}", file=sys.stderr)
            return 1
        print(f"Koppelcode: {data.get('code')}")
        print(f"Verloopt:   {data.get('expiresAt')}")
        print(f"Link:       {data.get('pairUrl')}")
        return 0

    if args.command == "revoke":
        status, data = call("POST", f"{base}/api/auth/admin/revoke", admin_key, {"id": args.device})
        if status != 200:
            print(f"Mislukt: {data.get('error') or status}", file=sys.stderr)
            return 1
        print(f"Ingetrokken: {data.get('revoked')}")
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
