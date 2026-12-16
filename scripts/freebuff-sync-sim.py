#!/usr/bin/env python3
"""Simulated Freebuff Desktop session for testing the automatic swarm bridge.

Writes a real SQLite thread database and Chromium IndexedDB LevelDB log records
in a temporary fixture directory. The bridge reads the fixture through its
normal --projects-dir / --idb-dir options, so the whole extraction and publish
path is exercised without spending Freebuff quota.

Run:
  python freebuff-sync-sim.py --fixture-dir <dir> --interval 2
"""
from __future__ import annotations

import argparse
import os
import shutil
import sqlite3
import struct
import sys
import time
from pathlib import Path

THREAD_ID = "5e55a001-1111-4222-8333-944455556666"
RUN_ID = "a1b2c3d4-5555-4666-8777-88889999aaaa"
ACCOUNT = "sim00000-0000-4000-8000-000000000000"
RUN_KEY = f"{ACCOUNT}:runs:{THREAD_ID}"
RUN_RECORD_KEY = f"{ACCOUNT}:run:{RUN_ID}"

AGENT_IDS = {
    "Alpha": "sim-agent-alpha-0001",
    "Bravo": "sim-agent-bravo-0002",
    "Charlie": "sim-agent-charlie-0003",
    "Delta": "sim-agent-delta-0004",
    "Echo": "sim-agent-echo-0005",
}


def varint(value: int) -> bytes:
    out = bytearray()
    value = int(value)
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def v8_string(text: str) -> bytes:
    raw = str(text).encode("utf-8")
    return b"S" + varint(len(raw)) + raw


def v8_number(value) -> bytes:
    if isinstance(value, bool):
        return b"T" if value else b"F"
    if isinstance(value, int) and -2_000_000_000 <= value <= 2_000_000_000:
        zigzag = (value << 1) ^ (value >> 63)
        return b"I" + varint(zigzag)
    return b"N" + struct.pack("<d", float(value))


def v8_value(value) -> bytes:
    if value is None:
        return b"0"
    if isinstance(value, bool):
        return b"T" if value else b"F"
    if isinstance(value, (int, float)):
        return v8_number(value)
    if isinstance(value, str):
        return v8_string(value)
    if isinstance(value, list):
        out = bytearray(b"A" + varint(len(value)))
        for item in value:
            out += v8_value(item)
        out += b"$" + varint(0) + varint(len(value))
        return bytes(out)
    if isinstance(value, dict):
        out = bytearray(b"o")
        for key, item in value.items():
            out += v8_string(str(key)) + v8_value(item)
        out += b"{" + varint(len(value))
        return bytes(out)
    raise TypeError(f"Unsupported fixture type: {type(value)!r}")


def encode_idb_key(text: str) -> bytes:
    raw = text.encode("utf-16-be")
    # Prefix 0x00 -> db_id, store_id, index_id all 1 byte; zeros are fine here.
    return bytes([0x00, 0x01, 0x01, 0x01, 0x01]) + varint(len(raw) // 2) + raw


def encode_idb_value(obj) -> bytes:
    ssv = b"\xff\x15\xfe" + b"\x00" * 12 + b"\xff\x10" + v8_value(obj)
    return varint(1) + ssv


def write_log(path: Path, key: bytes, value: bytes, seq: int = 1000):
    """Write one LevelDB log record containing a single Put batch."""
    batch = struct.pack("<QI", seq, 1) + bytes([1]) + varint(len(key)) + key + varint(len(value)) + value
    block_size = 32768
    out = bytearray()
    offset = 0
    first = True
    while offset < len(batch):
        block_offset = len(out) % block_size
        room = block_size - block_offset
        if room < 7:
            out += b"\x00" * room
            room = block_size
        max_payload = min(room - 7, 32768 - 7)
        chunk = batch[offset:offset + max_payload]
        offset += len(chunk)
        last = offset >= len(batch)
        if first and last:
            record_type = 1  # FULL
        elif first:
            record_type = 2  # FIRST
        elif last:
            record_type = 4  # LAST
        else:
            record_type = 3  # MIDDLE
        out += struct.pack("<IHB", 0, len(chunk), record_type) + chunk
        first = False
    tmp = path.with_name(path.name + f".tmp-{os.getpid()}")
    tmp.write_bytes(bytes(out))
    os.replace(tmp, path)


def write_sqlite(path: Path, step: int, now_ms: int):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_db = path.with_name(path.name + f".tmp-{os.getpid()}")
    for suffix in ("", "-wal", "-shm"):
        extra = Path(str(tmp_db) + suffix)
        if extra.exists():
            extra.unlink()
    conn = sqlite3.connect(str(tmp_db))
    conn.executescript(
        """
        CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            title TEXT,
            turn_state TEXT,
            updated_at INTEGER,
            last_prompt_at INTEGER,
            last_turn_finished_at INTEGER,
            model TEXT,
            execution_target TEXT,
            harness_state TEXT
        );
        """
    )
    conn.execute(
        "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            THREAD_ID,
            "Simulatie: live swarm met subagents",
            "running" if step < 4 else "idle",
            now_ms,
            now_ms,
            None if step < 4 else now_ms,
            "deepseek/deepseek-v4-flash",
            "cloud",
            "{}",
        ),
    )
    conn.commit()
    conn.close()
    os.replace(tmp_db, path)


def agent_part(name: str, status: str, step: int, index: int):
    agent_id = AGENT_IDS[name]
    blocks = [
        {"kind": "reasoning", "id": f"ev-{name}-1", "text": f"{name} leest de opdracht en plant de aanpak."},
    ]
    finished_at = None
    if name == "Alpha":
        blocks.append({"kind": "tool", "id": f"ev-{name}-2", "toolName": "write_file",
                       "input": {"path": "src/alpha.ts", "content": "export const alpha = 1;\n"}})
        if step >= 1:
            blocks.append({"kind": "text", "text": "Alpha klaar: de eerste module staat en de check is groen."})
            status = "completed"
            finished_at = 4
    elif name == "Bravo":
        if step >= 1:
            blocks.append({"kind": "tool", "id": f"ev-{name}-2", "toolName": "run_terminal_command",
                           "input": {"command": "npm test"}})
        if step >= 2:
            blocks.append({"kind": "text", "text": "Bravo klaar: alle tests slagen, geen fouten."})
            status = "completed"
            finished_at = 6
    elif name == "Charlie":
        if step >= 2:
            blocks.append({"kind": "text", "text": "Charlie klaar: documentatie bijgewerkt."})
            status = "completed"
            finished_at = 5
    elif name == "Delta":
        blocks = [
            {"kind": "reasoning", "id": f"ev-{name}-1", "text": "Delta controleert de tweede golf."},
            {"kind": "tool", "id": f"ev-{name}-2", "toolName": "run_terminal_command",
             "input": {"command": "node scripts/check.mjs"}},
        ]
        if step >= 3:
            blocks.append({"kind": "text", "text": "Delta klaar: de tweede golf is gecontroleerd."})
            status = "completed"
            finished_at = 3
    elif name == "Echo":
        blocks = [
            {"kind": "reasoning", "id": f"ev-{name}-1", "text": "Echo schrijft het testverslag."},
        ]
        if step >= 3:
            blocks.append({"kind": "text", "text": "Echo klaar: het testverslag staat klaar."})
            status = "completed"
            finished_at = 3
    return {
        "kind": "agent",
        "id": agent_id,
        "agentType": "freebuff-projects-subagent",
        "displayName": "Buffy Subagent",
        "name": name,
        "prompt": f"Subagenttaak {name}: werk je eigen slice af voor de simulatie.",
        "status": status,
        "blocks": blocks,
        "statusDetail": None,
        "finishedAt": finished_at,
    }


def spawn_part(names, index):
    return {
        "kind": "tool",
        "id": f"spawn-{index}",
        "toolName": "spawn_agents",
        "input": {"agents": [{"name": name, "prompt": f"Werk slice {name} af."} for name in names]},
        "status": "success",
    }


def make_fixture(step: int, start_ms: int):
    now_ms = start_ms + step * 2000
    parts = [
        {"kind": "reasoning", "id": "ev-main-1", "text": "Ik verdeel het werk in golven van maximaal drie subagents."},
        spawn_part(["Alpha", "Bravo", "Charlie"], 1),
    ]
    if step >= 0:
        parts.append(agent_part("Alpha", "running", step, 0))
        parts.append(agent_part("Bravo", "running", step, 1))
        parts.append(agent_part("Charlie", "running", step, 2))
    if step >= 2:
        parts.append(spawn_part(["Delta", "Echo"], 2))
        parts.append(agent_part("Delta", "running", step, 3))
        parts.append(agent_part("Echo", "running", step, 4))
    completed = step >= 4
    if step >= 3:
        parts.append({"kind": "text", "text": "Tweede golf klaar. Ik controleer het eindresultaat en rond de sessie af."})
    if completed:
        parts.append({"kind": "text", "text": "Alles klaar: golf 1 en golf 2 zijn afgerond en gecontroleerd."})
    parts.append({"kind": "changes", "id": "ev-main-changes", "files": [
        {"path": "src/alpha.ts", "adds": 1, "dels": 0},
        {"path": "docs/verslag.md", "adds": 24, "dels": 2},
    ]})
    run_value = {
        "cursor": "sim",
        "lastEventId": str(1000 + step),
        "createdArtifacts": [],
        "editedArtifacts": [],
        "hasMore": False,
        "parts": parts,
        "streamed": True,
        "status": "completed" if completed else "running",
        "error": None,
        "preview": False,
        "previewOpenedAt": None,
        "terminalOpenedAt": None,
        "prompt": "Bouw de live swarm demo en test de subagents automatisch.",
        "attachments": [],
        "messages": [],
        "waitingForDeviceSince": None,
        "waitingForChat": None,
        "startedAt": float(start_ms),
        "finishedAt": float(start_ms + 8200) if completed else None,
        "streamedAgentIds": [],
        "previewRequest": None,
        "fileReveal": None,
        "artifactReveal": None,
        "artifactRender": None,
        "metrics": {"usage": {"inputTokens": 18000, "outputTokens": 1200, "totalTokens": 19200}},
    }
    run_record = {
        "key": RUN_RECORD_KEY,
        "savedAt": float(start_ms + 8200) if completed else float(now_ms),
        "value": run_value,
    }
    run_item = {
        "id": RUN_ID,
        "chatId": THREAD_ID,
        "status": "completed" if completed else "running",
        "buffyAd": None,
        "model": "deepseek/deepseek-v4-flash",
        "agent": None,
        "agentMode": "build",
        "effort": "low",
        "serviceTier": None,
        "promptPreview": "Bouw de live swarm demo en test de subagents automatisch.",
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(start_ms / 1000)) + "Z",
        "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime((start_ms + 8200) / 1000)) + "Z" if completed else None,
        "error": None,
        "waitingForDeviceSince": None,
        "waitingForChat": None,
        "backgroundWake": True,
    }
    runs_record = {
        "key": RUN_KEY,
        "savedAt": run_record["savedAt"],
        "value": {"items": [run_item], "nextCursor": None},
    }
    return run_record, runs_record, now_ms


def write_fixture(fixture_dir: Path, step: int, start_ms: int):
    projects_dir = fixture_dir / "projects" / "Simulatie-fixture"
    leveldb_dir = fixture_dir / "idb" / "https_freebuff.com_0.indexeddb.leveldb"
    projects_dir.mkdir(parents=True, exist_ok=True)
    leveldb_dir.mkdir(parents=True, exist_ok=True)
    run_record, runs_record, now_ms = make_fixture(step, start_ms)
    write_sqlite(projects_dir / "desktop-v2.db", step, now_ms)
    # One LevelDB log with the latest run and runs list. A fresh log number per
    # step mirrors real appends; old logs are removed so the fixture stays clean.
    for old in leveldb_dir.glob("*.log"):
        old.unlink()
    key_run = encode_idb_key(RUN_RECORD_KEY)
    key_runs = encode_idb_key(RUN_KEY)
    # Write runs list and run record in separate log files so both are read.
    write_log(leveldb_dir / "000001.log", key_runs, encode_idb_value(runs_record), seq=1000 + step * 10)
    write_log(leveldb_dir / "000002.log", key_run, encode_idb_value(run_record), seq=1001 + step * 10)
    return {"projects_dir": fixture_dir / "projects", "leveldb_dir": leveldb_dir, "step": step, "now_ms": now_ms}


def main():
    parser = argparse.ArgumentParser(description="Simuleer een actieve Freebuff-sessie met subagents.")
    parser.add_argument("--fixture-dir", required=True)
    parser.add_argument("--interval", type=float, default=2.0)
    parser.add_argument("--steps", type=int, default=5)
    parser.add_argument("--step", type=int, default=None, help="Schrijf één stap en stop.")
    parser.add_argument("--start-ms", type=int, default=None)
    parser.add_argument("--reset", action="store_true")
    args = parser.parse_args()
    fixture_dir = Path(args.fixture_dir)
    if args.reset and fixture_dir.exists():
        shutil.rmtree(fixture_dir)
    start_ms = args.start_ms or int(time.time() * 1000)
    if args.step is not None:
        info = write_fixture(fixture_dir, args.step, start_ms)
        print(f"Stap {info['step']} geschreven naar {fixture_dir}", flush=True)
        return 0
    for step in range(args.steps):
        start_ms = int(time.time() * 1000) - step * int(args.interval * 1000)
        info = write_fixture(fixture_dir, step, start_ms)
        print(f"[sim {time.strftime('%H:%M:%S')}] stap {step} geschreven ({info['projects_dir']})", flush=True)
        if step < args.steps - 1:
            time.sleep(args.interval)
    # Keep the final state alive so the bridge can publish it as done.
    time.sleep(max(args.interval * 4, 10))
    print("[sim] klaar", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
