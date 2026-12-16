#!/usr/bin/env python3
"""Automatic live bridge from Freebuff Desktop sessions to the swarm view.

Reads the local Freebuff Desktop data (SQLite thread metadata + the Electron
IndexedDB chat cache) and publishes the active chat sessions, their subagents,
tasks, decisions and messages to the swarm view Worker API without any helper
calls from the session itself.

Usage:
  python freebuff-sync.py [--interval 2] [--once] [--dry-run] [--print]
  python freebuff-sync.py --projects-dir <dir> --idb-dir <leveldb dir> --blob-dir <blob dir>
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "vendor"))

from chromium_reader.leveldb import KeyState, RawLevelDb  # noqa: E402
from chromium_reader._blink_deserializer import deserialize as blink_deserialize  # noqa: E402
from chromium_reader._snappy import decompress as snappy_decompress  # noqa: E402

ACCOUNT_KINDS = ("runs", "run")
SYSTEM_PROMPTS = {"reminder", "app update"}
DEFAULT_PROJECTS_DIR = Path.home() / ".config" / "freebuff-desktop" / "projects"
DEFAULT_STATE_FILE = Path.home() / ".agents" / "swarm-view-live.json"
DEFAULT_CONFIG_FILE = Path.home() / ".agents" / "swarm-view.json"
DEFAULT_LOCK_FILE = Path.home() / ".agents" / "swarm-view-live.lock"
DEFAULT_STOP_FILE = Path.home() / ".agents" / "swarm-view-bridge.stop"

MEMBER_MAX_MESSAGES = 10
MEMBER_MAX_FILES = 30
TEXT_LIMIT = 520
PUBLISH_LIMIT = 460000


def log(message: str) -> None:
    print(f"[freebuff-sync {datetime.now().strftime('%H:%M:%S')}] {message}", flush=True)


def short(text, limit=120) -> str:
    value = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(value) <= limit:
        return value
    return value[: max(0, limit - 1)].rstrip() + "…"


def slug(text, limit=26) -> str:
    value = re.sub(r"[^a-z0-9]+", "-", str(text or "").lower()).strip("-")
    return value[:limit].strip("-") or "agent"


def iso_ms(ms) -> str:
    try:
        value = float(ms)
    except (TypeError, ValueError):
        value = time.time() * 1000
    if value > 1e14:  # nanoseconds, defensive
        value /= 1e6
    return datetime.fromtimestamp(value / 1000, tz=timezone.utc).astimezone().isoformat(timespec="seconds")


def as_ms(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0
    if number <= 0:
        return 0
    if number > 1e14:
        number /= 1e6
    return int(number)


def parse_iso_ms(value) -> int:
    if not value:
        return 0
    text = str(value)
    try:
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        return int(datetime.fromisoformat(text).timestamp() * 1000)
    except Exception:
        return 0


# ---------------------------------------------------------------------------
# IndexedDB reader (Chromium LevelDB + Blink/V8 values)
# ---------------------------------------------------------------------------

def read_varint(buf: bytes, off: int = 0):
    result = 0
    shift = 0
    i = off
    while True:
        byte = buf[i]
        i += 1
        result |= (byte & 0x7F) << shift
        if not (byte & 0x80):
            break
        shift += 7
    return result, i


def parse_prefix(key: bytes):
    """Return (db_id, store_id, index_id, remaining key bytes)."""
    first = key[0]
    db_size = ((first >> 5) & 7) + 1
    store_size = ((first >> 2) & 3) + 1
    index_size = (first & 3) + 1
    off = 1
    db_id = int.from_bytes(key[off:off + db_size], "little")
    off += db_size
    store_id = int.from_bytes(key[off:off + store_size], "little")
    off += store_size
    index_id = int.from_bytes(key[off:off + index_size], "little")
    off += index_size
    return db_id, store_id, index_id, key[off:]


def key_string(rest: bytes):
    if not rest or rest[0] != 1:
        return None
    try:
        length, off = read_varint(rest, 1)
        return rest[off:off + length * 2].decode("utf-16-be")
    except Exception:
        return None


def decode_blob_info(value: bytes):
    """Decode the per-record blob table (index_id == 3)."""
    items = []
    off = 0
    while off < len(value):
        kind = value[off]
        off += 1
        if kind in (0, 1):
            number, off = read_varint(value, off)
            mime_len, off = read_varint(value, off)
            mime = value[off:off + mime_len * 2].decode("utf-16-be", errors="replace")
            off += mime_len * 2
            size, off = read_varint(value, off)
            item = {"type": kind, "blob_number": number, "mime": mime, "size": size}
            if kind == 1:
                name_len, off = read_varint(value, off)
                off += name_len * 2
                _modified, off = read_varint(value, off)
            items.append(item)
        elif kind == 2:
            token_len, off = read_varint(value, off)
            off += token_len
            items.append({"type": kind})
        else:
            break
    return items


class IndexedDbCache:
    """Small snapshot reader for the Freebuff hosted chat cache."""

    def __init__(self, leveldb_dir: Path, blob_dir: Path | None):
        self.leveldb_dir = Path(leveldb_dir)
        self.blob_dir = Path(blob_dir) if blob_dir else None
        self._records = None
        self._blob_info = None

    def _load(self):
        if self._records is not None:
            return
        records = []
        db = RawLevelDb(str(self.leveldb_dir))
        try:
            for record in db.iterate_records_raw():
                if record.state != KeyState.LIVE:
                    continue
                key = record.user_key
                if not key or len(key) < 2:
                    continue
                try:
                    db_id, store_id, index_id, rest = parse_prefix(key)
                except Exception:
                    continue
                records.append((record.seq, db_id, store_id, index_id, rest, record.value))
        finally:
            db.close()
        self._records = records
        blob_info = {}
        for _seq, db_id, _store_id, index_id, rest, value in records:
            if index_id != 3:
                continue
            try:
                for index, item in enumerate(decode_blob_info(value)):
                    blob_info[(rest, index)] = item
            except Exception:
                continue
        self._blob_info = blob_info

    def blob_bytes(self, db_id: int, rest: bytes, file_index: int):
        info = self._blob_info.get((rest, file_index))
        if not info or self.blob_dir is None:
            return None
        number = info.get("blob_number")
        if number is None:
            return None
        for db_part in (f"{db_id:x}", f"{db_id:d}"):
            path = self.blob_dir / db_part / f"{number >> 8:02x}" / f"{number:x}"
            if path.exists():
                try:
                    return path.read_bytes()
                except OSError:
                    return None
        return None

    def decode_ssv(self, buf: bytes, db_id: int, rest: bytes, depth: int = 0):
        if depth > 6 or not buf:
            return None
        if buf[0] != 0xFF:
            return None
        try:
            blink_version, off = read_varint(buf, 1)
        except Exception:
            return None
        if blink_version == 0x11:
            tag = buf[off]
            if tag == 1:  # kReplaceWithBlob
                try:
                    _size, off2 = read_varint(buf, off + 1)
                    index, _off3 = read_varint(buf, off2)
                    blob = self.blob_bytes(db_id, rest, index)
                    if blob is None:
                        return None
                    return self.decode_ssv(blob, db_id, rest, depth + 1)
                except Exception:
                    return None
            if tag == 2:  # kCompressedWithSnappy
                try:
                    raw = snappy_decompress(buf[off + 1:])
                    return self.decode_ssv(raw, db_id, rest, depth + 1)
                except Exception:
                    return None
            return None
        try:
            value, _envelope = blink_deserialize(buf)
            return value
        except Exception:
            return None

    @staticmethod
    def decode_record(value: bytes, db_id: int, rest: bytes, cache: "IndexedDbCache"):
        try:
            _version, off = read_varint(value, 0)
        except Exception:
            return None
        return cache.decode_ssv(value[off:], db_id, rest)

    def read_chat_cache(self, thread_filter=None, candidate_window_ms=21_600_000, now_ms=None,
                        active_stale_ms=1_200_000, done_hold_ms=90_000):
        """Return (runs_lists, run_records) decoded from the local cache.

        Only run records of recently active (or pinned) chats are decoded, so a
        poll over a large cache stays fast. runs_lists maps thread_id ->
        {savedAt, items}; run_records maps run_id -> {savedAt, value}.
        """
        self._load()
        latest = {}
        for seq, db_id, _store_id, index_id, rest, value in self._records:
            if index_id != 1:
                continue
            key_text = key_string(rest)
            if not key_text:
                continue
            parts = key_text.split(":", 2)
            if len(parts) < 3 or parts[1] not in ACCOUNT_KINDS:
                continue
            kind, ident = parts[1], parts[2]
            previous = latest.get((kind, ident))
            if previous is None or seq > previous[0]:
                latest[(kind, ident)] = (seq, db_id, rest, value)

        runs_lists = {}
        for (kind, ident), (_seq, db_id, rest, value) in latest.items():
            if kind != "runs":
                continue
            decoded = self.decode_record(value, db_id, rest, self)
            if not isinstance(decoded, dict):
                continue
            inner = decoded.get("value")
            if not isinstance(inner, dict):
                continue
            runs_lists[ident] = {
                "savedAt": as_ms(decoded.get("savedAt")),
                "items": inner.get("items") if isinstance(inner.get("items"), list) else [],
            }

        run_raw = {}
        for (kind, ident), (_seq, db_id, rest, value) in latest.items():
            if kind == "run":
                run_raw[ident] = (db_id, rest, value)

        now = now_ms or int(time.time() * 1000)
        run_records = {}
        for thread_id, runs_list in runs_lists.items():
            if thread_filter and thread_id != thread_filter:
                continue
            items = [item for item in runs_list.get("items", []) if isinstance(item, dict)]
            items.sort(key=run_sort_time, reverse=True)
            real_items = [item for item in items if not is_system_prompt(item.get("promptPreview"))]
            if not real_items:
                continue
            newest_ms = runs_list.get("savedAt") or max((run_sort_time(item) for item in real_items), default=0)
            if not thread_filter and (now - newest_ms) > candidate_window_ms:
                continue
            decoded_count = 0
            for item in real_items:
                run_id = item.get("id")
                if not run_id or run_id not in run_raw or run_id in run_records:
                    continue
                if not thread_filter:
                    item_status = str(item.get("status") or "").lower()
                    item_time = max(newest_ms, run_sort_time(item))
                    if item_status in ("running", "queued", "in_progress", "streaming", "working", "active"):
                        if (now - item_time) > active_stale_ms:
                            continue
                    elif (now - item_time) > done_hold_ms:
                        continue
                db_id, rest, value = run_raw[run_id]
                decoded = self.decode_record(value, db_id, rest, self)
                if not isinstance(decoded, dict):
                    continue
                inner = decoded.get("value")
                if not isinstance(inner, dict):
                    continue
                run_records[run_id] = {"savedAt": as_ms(decoded.get("savedAt")), "value": inner}
                decoded_count += 1
                if decoded_count >= 2:
                    break
        return runs_lists, run_records


def discover_idb():
    """Find the newest hosted-freebuff IndexedDB LevelDB directory."""
    candidates = []
    appdata = os.environ.get("APPDATA")
    roots = []
    if appdata:
        roots.append(Path(appdata) / "Freebuff" / "Partitions")
    roots.append(Path.home() / ".config" / "Freebuff" / "Partitions")
    for root in roots:
        if not root.is_dir():
            continue
        for child in root.iterdir():
            idx = child / "IndexedDB"
            if not idx.is_dir():
                continue
            for ldb in idx.glob("*.indexeddb.leveldb"):
                if "freebuff" not in ldb.name.lower() and "freebuff" not in child.name.lower():
                    continue
                blob = idx / ldb.name.replace(".leveldb", ".blob")
                latest = 0
                try:
                    for entry in ldb.iterdir():
                        if entry.is_file():
                            latest = max(latest, entry.stat().st_mtime)
                except OSError:
                    pass
                candidates.append((latest, ldb, blob if blob.exists() else None))
    if not candidates:
        return None, None
    candidates.sort(key=lambda item: item[0], reverse=True)
    _mtime, ldb, blob = candidates[0]
    return ldb, blob


# ---------------------------------------------------------------------------
# SQLite thread metadata
# ---------------------------------------------------------------------------

def read_threads(projects_dir: Path):
    threads = {}
    if not projects_dir.is_dir():
        return threads
    with tempfile.TemporaryDirectory(prefix="fb-sync-") as tmp:
        tmp_path = Path(tmp)
        for index, db_path in enumerate(projects_dir.glob("*/desktop-v2.db")):
            copy_base = tmp_path / f"threads-{index}.db"
            try:
                shutil.copyfile(db_path, copy_base)
                for suffix in ("-wal", "-shm"):
                    source = Path(str(db_path) + suffix)
                    if source.exists():
                        shutil.copyfile(source, Path(str(copy_base) + suffix))
                conn = sqlite3.connect(str(copy_base))
                conn.row_factory = sqlite3.Row
                try:
                    columns = {row[1] for row in conn.execute("PRAGMA table_info(threads)")}
                    wanted = ["id", "title", "turn_state", "updated_at", "last_prompt_at",
                              "last_turn_finished_at", "model", "execution_target", "harness_state"]
                    select = ", ".join(column for column in wanted if column in columns)
                    if "id" not in columns:
                        continue
                    for row in conn.execute(f"SELECT {select} FROM threads"):
                        item = dict(row)
                        if item.get("id"):
                            threads[item["id"]] = item
                finally:
                    conn.close()
            except Exception:
                continue
    return threads


# ---------------------------------------------------------------------------
# Swarm state builder
# ---------------------------------------------------------------------------

def is_system_prompt(prompt) -> bool:
    text = str(prompt or "").strip()
    if not text:
        return False
    lowered = text.lower()
    if lowered in SYSTEM_PROMPTS:
        return True
    return lowered.startswith("reminder\n") or lowered.startswith("app update\n")


def run_sort_time(item) -> int:
    return parse_iso_ms(item.get("createdAt")) or parse_iso_ms(item.get("finishedAt"))


def map_task_status(status) -> str:
    value = str(status or "").lower()
    if value in ("running", "in_progress", "in-progress", "streaming", "working", "active"):
        return "running"
    if value in ("completed", "complete", "success", "done", "finished"):
        return "done"
    if value in ("failed", "error", "cancelled", "canceled", "blocked"):
        return "blocked"
    return "open"


def map_member_status(status, live: bool) -> str:
    value = str(status or "").lower()
    if value in ("completed", "complete", "done", "success", "finished"):
        return "done"
    if value in ("failed", "error", "cancelled", "canceled", "blocked"):
        return "done"
    if value in ("queued", "pending", "waiting", "idle"):
        return "idle"
    if value in ("running", "in_progress", "in-progress", "streaming", "working", "active"):
        return "working"
    return "working" if live else "done"


def extract_mentions(text: str):
    seen = []
    for match in re.finditer(r"@([A-Za-z0-9_-]+)", text or ""):
        handle = "@" + match.group(1)
        if handle not in seen:
            seen.append(handle)
    return seen


def collect_files_from_parts(parts, prefix_tools=True):
    """Aggregate changed files from changes parts and edit tool calls."""
    files = {}
    for part in parts or []:
        if not isinstance(part, dict):
            continue
        if part.get("kind") == "changes":
            for change in part.get("files") or []:
                if not isinstance(change, dict):
                    continue
                path = str(change.get("path") or "").replace("\\", "/").strip()
                if not path:
                    continue
                files[path] = {
                    "path": path,
                    "added": max(0, int(change.get("adds") or 0)),
                    "removed": max(0, int(change.get("dels") or 0)),
                }
        elif prefix_tools and part.get("kind") == "tool":
            tool = part.get("toolName")
            tool_input = part.get("input") if isinstance(part.get("input"), dict) else {}
            if tool in ("write_file", "str_replace", "edit_file"):
                path = str(tool_input.get("path") or "").replace("\\", "/").strip()
                if not path:
                    continue
                added = 0
                removed = 0
                if tool == "write_file":
                    content = tool_input.get("content")
                    if isinstance(content, str):
                        added = content.count("\n") + (1 if content and not content.endswith("\n") else 0)
                elif tool == "str_replace":
                    replacements = tool_input.get("replacements")
                    if isinstance(replacements, list):
                        for replacement in replacements:
                            if not isinstance(replacement, dict):
                                continue
                            old_text = replacement.get("old") or replacement.get("oldString") or ""
                            new_text = replacement.get("new") or replacement.get("newString") or ""
                            added += str(new_text).count("\n") + (1 if new_text else 0)
                            removed += str(old_text).count("\n") + (1 if old_text else 0)
                existing = files.get(path)
                if existing is None:
                    files[path] = {"path": path, "added": added, "removed": removed}
                elif added or removed:
                    existing["added"] = added
                    existing["removed"] = removed
    return list(files.values())[:MEMBER_MAX_FILES]


def last_block_text(blocks):
    for block in reversed(blocks or []):
        if not isinstance(block, dict):
            continue
        if block.get("kind") == "text" and block.get("text"):
            return str(block["text"])
    return ""


def agent_doing(part, live: bool):
    status = map_member_status(part.get("status"), live)
    detail = part.get("statusDetail")
    if detail:
        return short(detail, 130)
    blocks = part.get("blocks") if isinstance(part.get("blocks"), list) else []
    if status == "working":
        for block in reversed(blocks):
            if not isinstance(block, dict):
                continue
            if block.get("kind") == "tool":
                return short(f"Bezig met {block.get('toolName') or 'tool'}.", 130)
            if block.get("kind") == "reasoning" and block.get("text"):
                return short(block["text"], 130)
            if block.get("kind") == "text" and block.get("text"):
                return short(block["text"], 130)
        return "Bezig."
    final_text = last_block_text(blocks)
    if final_text:
        return short(final_text, 130)
    return "Klaar." if status == "done" else "Wacht."


def part_timestamp(run_start: int, run_end: int, index: int, total: int) -> str:
    if run_end and run_end > run_start and total > 0:
        ts = run_start + int((run_end - run_start) * index / max(1, total))
    elif run_start:
        ts = run_start + index * 1000
    else:
        ts = int(time.time() * 1000)
    return iso_ms(ts)


def build_session_state(session, all_threads, used_ids, used_handles, now_ms, seen):
    """Map one active run to swarm threads/members/tasks/decisions."""
    thread_id = session["threadId"]
    thread_short = thread_id[:8]
    run_id = session["runId"]
    item = session["item"]
    run = session["run"]
    meta = all_threads.get(thread_id, {})
    prompt = str(run.get("prompt") or item.get("promptPreview") or "")
    title_source = str(meta.get("title") or "").strip()
    if not title_source or title_source.lower() in ("hey", "new chat", "nieuwe chat"):
        title_source = short(prompt, 64) or "Freebuff-sessie"
    title = short(title_source, 80)
    run_status = str(run.get("status") or item.get("status") or "running").lower()
    live = run_status in ("running", "queued", "in_progress", "streaming", "working", "active")
    run_terminal_done = run_status in ("completed", "complete", "success", "done", "finished")
    run_terminal_failed = run_status in ("failed", "error", "cancelled", "canceled", "blocked")
    if run_terminal_failed:
        live = False
    run_start = as_ms(run.get("startedAt")) or parse_iso_ms(item.get("createdAt")) or now_ms
    run_end = as_ms(run.get("finishedAt")) or (0 if live else parse_iso_ms(item.get("finishedAt")))
    if live and run_end and run_end > now_ms + 60000:
        run_end = 0
    parts = run.get("parts") if isinstance(run.get("parts"), list) else []
    total_parts = max(1, len(parts))
    model = str(item.get("model") or meta.get("model") or "")

    # --- orchestrator member -------------------------------------------------
    orch_id = "orchestrator"
    if orch_id in used_ids:
        suffix = 2
        while f"orchestrator-{suffix}" in used_ids:
            suffix += 1
        orch_id = f"orchestrator-{suffix}"
    used_ids.add(orch_id)
    orch_handle = "@buffy"
    if orch_handle in used_handles:
        suffix = 2
        while f"@buffy-{suffix}" in used_handles:
            suffix += 1
        orch_handle = f"@buffy-{suffix}"
    used_handles.add(orch_handle)

    agents = [p for p in parts if isinstance(p, dict) and p.get("kind") == "agent"]
    active_agents = [a for a in agents if map_member_status(a.get("status"), live) in ("working", "idle")]
    done_agents = [a for a in agents if map_member_status(a.get("status"), live) == "done"]

    # --- waves (one workstream per spawn_agents call) -----------------------
    waves = []
    current = None
    for index, part in enumerate(parts):
        if not isinstance(part, dict):
            continue
        if part.get("kind") == "tool" and part.get("toolName") == "spawn_agents":
            tool_input = part.get("input") if isinstance(part.get("input"), dict) else {}
            names = []
            for entry in tool_input.get("agents") or []:
                if isinstance(entry, dict) and entry.get("name"):
                    names.append(str(entry["name"]))
            current = {"number": len(waves) + 1, "names": names, "agents": [], "partIndex": index}
            waves.append(current)
        elif part.get("kind") == "agent":
            if current is None:
                current = {"number": len(waves) + 1, "names": [], "agents": [], "partIndex": index}
                waves.append(current)
            current["agents"].append((index, part))
            if part.get("name") and str(part["name"]) not in current["names"]:
                current["names"].append(str(part["name"]))
    if not waves:
        waves = [{"number": 1, "names": [], "agents": [], "partIndex": 0}]

    session_title_short = short(title, 34)
    threads = []
    tasks = []
    members = []
    decisions = []

    # --- orchestrator status/doing/messages ---------------------------------
    last_part = None
    for part in reversed(parts):
        if isinstance(part, dict) and part.get("kind") in ("tool", "reasoning", "text", "agent", "changes"):
            last_part = part
            break
    if live:
        if active_agents:
            orch_status = "working"
            orch_doing = f"Wacht op {len(active_agents)} subagent{'s' if len(active_agents) != 1 else ''} ({len(done_agents)} klaar)."
        elif last_part and last_part.get("kind") == "tool":
            orch_status = "working"
            orch_doing = short(f"Bezig met {last_part.get('toolName') or 'tool'}.", 130)
        elif last_part and last_part.get("text"):
            orch_status, orch_doing = "working", short(last_part.get("text"), 130)
        elif last_part and last_part.get("kind") == "reasoning" and last_part.get("text"):
            orch_status, orch_doing = "working", short(last_part.get("text"), 130)
        else:
            orch_status, orch_doing = "working", "Bezig met de sessie."
    else:
        orch_status = "done"
        if run_status in ("completed", "complete", "success", "done", "finished"):
            orch_doing = short(last_block_text(parts) or "Sessie afgerond.", 130)
        elif run_status in ("failed", "error"):
            orch_doing = short(f"Sessie mislukt: {run.get('error') or 'fout'}", 130)
        else:
            orch_doing = short(f"Sessie {run_status}.", 130)

    orch_messages = []
    text_parts = [(i, p) for i, p in enumerate(parts) if isinstance(p, dict) and p.get("kind") == "text" and p.get("text")]
    for order, (part_index, part) in enumerate(text_parts[-MEMBER_MAX_MESSAGES:]):
        text = str(part.get("text") or "").strip()
        if not text:
            continue
        text = short(text, TEXT_LIMIT)
        orch_messages.append({
            "at": part_timestamp(run_start, run_end, part_index, total_parts),
            "text": text,
            "mentions": extract_mentions(text),
        })
    orch_files = collect_files_from_parts(parts)

    orch_worked = 0
    if run_start:
        end_for_work = run_end if run_end else (int(now_ms // 5000) * 5000 if live else 0)
        if end_for_work and end_for_work > run_start:
            orch_worked = max(0, end_for_work - run_start)

    orch_member = {
        "id": orch_id,
        "name": "Buffy" if orch_id == "orchestrator" else f"Buffy · {short(title, 22)}",
        "handle": orch_handle,
        "role": "Orchestrator",
        "status": orch_status,
        "doing": orch_doing,
        "messages": orch_messages,
        "files": orch_files,
        "workedMs": orch_worked,
    }
    if model:
        orch_member["model"] = model
    members.append(orch_member)

    # --- threads, subagent members and tasks --------------------------------
    member_by_agent_id = {}
    primary_thread_id = f"sess-{thread_short}"
    main_status = map_task_status(run_status)
    session_thread_status = main_status if main_status in ("running", "done", "blocked") else "open"
    threads.append({
        "id": primary_thread_id,
        "name": short(session_title_short, 30) or "Sessie",
        "summary": short(f"Hoofdtaak: {prompt or title}", 130),
        "status": session_thread_status,
        "agents": [],
    })
    for wave in waves:
        number = wave["number"]
        wave_agents = wave["agents"]
        wave_names = wave["names"]
        if len(waves) == 1 and not wave_agents and not wave_names:
            continue
        thread_id_out = f"w-{thread_short}-{number}"
        wave_name = f"Golf {number}"
        if len(session["sessions"]) > 1:
            wave_name = f"{short(session_title_short, 18)} · Golf {number}"
        wave_member_ids = []
        wave_handles = []
        wave["handles"] = wave_handles
        wave_tasks = []
        wave_live = live

        for agent_index, part in wave_agents:
            agent_id = str(part.get("id") or f"{run_id}-{agent_index}")
            agent_name = str(part.get("name") or part.get("displayName") or "Subagent").strip()
            base = slug(agent_name)
            suffix = re.sub(r"[^a-z0-9]", "", agent_id.lower())[-4:] or hashlib.sha1(agent_id.encode()).hexdigest()[:4]
            member_id = f"sa-{base}-{suffix}"
            if member_id in used_ids:
                counter = 2
                while f"{member_id}-{counter}" in used_ids:
                    counter += 1
                member_id = f"{member_id}-{counter}"
            used_ids.add(member_id)
            handle_base = f"@{base}"
            handle = handle_base
            if handle in used_handles:
                suffix_n = 2
                while f"{handle_base}-{suffix_n}" in used_handles:
                    suffix_n += 1
                handle = f"{handle_base}-{suffix_n}"
            used_handles.add(handle)
            member_by_agent_id[agent_id] = member_id
            wave_member_ids.append(member_id)
            wave_handles.append(handle)

            agent_status_raw = part.get("status")
            member_status = map_member_status(agent_status_raw, live)
            doing = agent_doing(part, live)
            blocks = part.get("blocks") if isinstance(part.get("blocks"), list) else []
            agent_messages = []
            block_texts = [(i, b) for i, b in enumerate(blocks)
                           if isinstance(b, dict) and b.get("kind") == "text" and b.get("text")]
            for order, (block_index, block) in enumerate(block_texts[-MEMBER_MAX_MESSAGES:]):
                text = short(str(block.get("text") or "").strip(), TEXT_LIMIT)
                if not text:
                    continue
                agent_messages.append({
                    "at": part_timestamp(run_start, run_end or (now_ms if live else run_start),
                                         block_index, max(1, len(blocks))),
                    "text": text,
                    "mentions": extract_mentions(text),
                })
            agent_files = collect_files_from_parts(blocks)
            agent_worked = 0
            finished_value = part.get("finishedAt")
            try:
                finished_number = float(finished_value) if finished_value is not None else None
            except (TypeError, ValueError):
                finished_number = None
            if finished_number is not None and finished_number > 0:
                if finished_number > 1e12:
                    agent_worked = max(0, int(finished_number) - run_start)
                else:
                    # Freebuff stores subagent duration in minutes.
                    agent_worked = int(finished_number * 60_000)
            elif live:
                first_seen = seen.get(agent_id)
                if first_seen is None:
                    first_seen = run_start or int(now_ms)
                    seen[agent_id] = first_seen
                agent_worked = max(0, int(now_ms // 5000) * 5000 - first_seen)

            agent_member = {
                "id": member_id,
                "name": agent_name,
                "handle": handle,
                "role": f"Subagent, {wave_name}",
                "status": member_status,
                "doing": doing,
                "messages": agent_messages,
                "files": agent_files,
                "workedMs": agent_worked,
            }
            if model:
                agent_member["model"] = model
            members.append(agent_member)

            task_status = map_task_status(agent_status_raw)
            agent_completed = str(agent_status_raw or "").lower() in ("completed", "complete", "success", "done", "finished")
            if run_terminal_done:
                # A finished run can leave a subagent part at "running"; it has stopped.
                if task_status != "done":
                    task_status = "done"
                    member_status = "done"
            elif run_terminal_failed and not agent_completed:
                task_status = "blocked"
                member_status = "done"
            if task_status == "open" and member_status == "working":
                task_status = "running"
            agent_member["status"] = member_status
            clean_prompt = str(part.get("prompt") or "").strip()
            clean_prompt = re.sub(r"^(subagenttaak\s+)?[/@]?" + re.escape(agent_name) + r"[\s:,-]*", "", clean_prompt, flags=re.IGNORECASE)
            task_title = f"{agent_name}: {short(clean_prompt or 'subagenttaak', 60)}"
            task_note = ""
            if agent_messages:
                task_note = short(agent_messages[-1]["text"], 160)
            if not task_note and part.get("statusDetail"):
                task_note = short(part.get("statusDetail"), 160)
            if not task_note:
                task_note = short(doing, 160)
            task = {
                "id": f"task-{run_id[:8]}-{hashlib.sha1(agent_id.encode()).hexdigest()[:6]}",
                "title": task_title,
                "thread": thread_id_out,
                "status": task_status,
                "owner": member_id,
                "note": task_note,
            }
            wave_tasks.append(task)
            tasks.append(task)

        if wave_agents:
            agent_statuses = [task["status"] for task in wave_tasks]
            if any(status == "running" for status in agent_statuses):
                wave_status = "running"
            elif any(status == "blocked" for status in agent_statuses):
                wave_status = "blocked"
            elif agent_statuses and all(status == "done" for status in agent_statuses):
                wave_status = "done"
            else:
                wave_status = "open"
        else:
            wave_status = "running" if live else "done"

        summary = ", ".join(wave["names"]) if wave["names"] else short(prompt, 110)
        threads.append({
            "id": thread_id_out,
            "name": wave_name,
            "summary": short(summary, 130),
            "status": wave_status,
            "agents": wave_member_ids,
        })

    # Wave-start messages on the orchestrator, so the message log is live too.
    for wave in waves:
        if not wave.get("names"):
            continue
        wave_index = wave.get("partIndex", 0)
        text = f"Golf {wave['number']} gestart: {len(wave['names'])} subagent{'s' if len(wave['names']) != 1 else ''} — {', '.join(wave['names'][:6])}" + ("…" if len(wave["names"]) > 6 else "")
        orch_member["messages"].append({
            "at": part_timestamp(run_start, run_end, wave_index, total_parts),
            "text": text,
            "mentions": wave.get("handles", []),
        })
    orch_member["messages"].sort(key=lambda entry: entry.get("at") or "")
    if len(orch_member["messages"]) > MEMBER_MAX_MESSAGES:
        orch_member["messages"] = orch_member["messages"][-MEMBER_MAX_MESSAGES:]

    # Main task owned by the orchestrator.
    main_task = {
        "id": f"run-{run_id[:8]}",
        "title": f"Hoofdtaak: {short(prompt or title, 70)}",
        "thread": primary_thread_id,
        "status": main_status,
        "owner": orch_id,
        "note": short(orchestrator_note(run_status, run.get("error"), active_agents, done_agents, agents), 160),
    }
    tasks.insert(0, main_task)

    # --- decisions -----------------------------------------------------------
    decisions.append({
        "at": iso_ms(run_start),
        "by": "auto-sync",
        "text": f"Sessie gestart: {short(title, 70)} — {short(prompt or title, 120)}",
    })
    for wave in waves:
        if not wave["names"]:
            continue
        wave_index = wave.get("partIndex", 0)
        decisions.append({
            "at": part_timestamp(run_start, run_end, wave_index, total_parts),
            "by": "auto-sync",
            "text": f"Golf {wave['number']} gestart: {len(wave['names'])} subagent{'s' if len(wave['names']) != 1 else ''} — {', '.join(wave['names'][:6])}" + ("…" if len(wave["names"]) > 6 else ""),
        })
    if run_status in ("completed", "complete", "success", "done", "finished", "failed", "error", "cancelled", "canceled"):
        if run_status.startswith("fail") or run_status in ("error", "cancelled", "canceled"):
            closing = f"Sessie {run_status}: {short(run.get('error') or title, 100)}"
        else:
            closing = f"Sessie afgerond: {short(title, 70)} ({len(done_agents)}/{len(agents)} subagents klaar)" if agents else f"Sessie afgerond: {short(title, 70)}"
        decisions.append({
            "at": iso_ms(run_end or int(now_ms)),
            "by": "auto-sync",
            "text": closing,
        })

    return {
        "threadId": thread_id,
        "title": title,
        "prompt": prompt,
        "live": live,
        "runId": run_id,
        "startedAt": run_start,
        "finishedAt": run_end,
        "savedAt": session["savedAt"],
        "runStatus": run_status,
        "threads": threads,
        "tasks": tasks,
        "members": members,
        "decisions": decisions,
        "hasAgents": bool(agents),
        "agentCount": len(agents),
    }


def orchestrator_note(run_status, error, active_agents, done_agents, agents):
    if error:
        return f"Fout: {error}"
    if active_agents:
        return f"{len(active_agents)} subagent(s) bezig, {len(done_agents)} klaar."
    if agents:
        return f"{len(done_agents)}/{len(agents)} subagent(s) klaar."
    status = str(run_status or "").lower()
    if status in ("running", "queued", "in_progress", "streaming"):
        return "Sessie is bezig."
    if status in ("completed", "complete", "done", "finished", "success"):
        return "Sessie is afgerond."
    return f"Sessie: {run_status}"


def collect_sessions(runs_lists, run_records, threads, now_ms, active_stale_ms, done_hold_ms, thread_filter=None):
    sessions = []
    for thread_id, runs_list in runs_lists.items():
        if thread_filter and thread_id != thread_filter:
            continue
        items = [item for item in runs_list.get("items", []) if isinstance(item, dict)]
        if not items:
            continue
        # Ignore background Reminder / App update runs.
        candidates = []
        for item in sorted(items, key=run_sort_time, reverse=True):
            preview = item.get("promptPreview")
            if is_system_prompt(preview):
                continue
            candidates.append(item)
        if not candidates:
            continue
        # Prefer a live run with a cached record, else the newest real run.
        selected = next((item for item in candidates
                         if str(item.get("status") or "").lower() in ("running", "queued", "in_progress", "streaming", "working")
                         and item.get("id") in run_records), None)
        if selected is None:
            selected = next((item for item in candidates if item.get("id") in run_records), None)
        if selected is None:
            continue
        run_id = selected.get("id")
        record = run_records[run_id]
        run = record["value"]
        if is_system_prompt(run.get("prompt")):
            continue
        status_value = str(run.get("status") or selected.get("status") or "").lower()
        if status_value in ("failed", "error", "cancelled", "canceled") and not (run.get("parts") or []):
            # A failed/empty run is shown briefly only while very fresh.
            pass
        saved_at = max(record["savedAt"], parse_iso_ms(selected.get("createdAt")))
        finished_ms = as_ms(run.get("finishedAt")) or parse_iso_ms(selected.get("finishedAt"))
        meta = threads.get(thread_id, {})
        turn_running = str(meta.get("turn_state") or "").lower() == "running"
        updated_ms = as_ms(meta.get("updated_at"))
        fresh_turn = turn_running and (now_ms - updated_ms) <= 30 * 60 * 1000

        is_live = status_value in ("running", "queued", "in_progress", "streaming", "working", "active")
        age_ms = now_ms - max(saved_at or 0, finished_ms or 0)
        if is_live:
            active = age_ms <= active_stale_ms or fresh_turn
        else:
            active = age_ms <= done_hold_ms
        if not active:
            continue
        sessions.append({
            "threadId": thread_id,
            "runId": run_id,
            "item": selected,
            "run": run,
            "savedAt": record["savedAt"],
            "finishedAt": finished_ms,
            "live": is_live,
            "meta": meta,
        })
    sessions.sort(key=lambda s: max(s["savedAt"], s["finishedAt"], as_ms(s["run"].get("startedAt"))), reverse=True)
    return sessions


def build_state(sessions, threads, now_ms, seen):
    if not sessions:
        return None
    for session in sessions:
        session["sessions"] = sessions
    used_ids = set()
    used_handles = set()
    built_sessions = [
        build_session_state(session, threads, used_ids, used_handles, now_ms, seen)
        for session in sessions
    ]
    live_any = any(item["live"] for item in built_sessions)
    if len(built_sessions) == 1:
        only = built_sessions[0]
        title = only["title"]
        goal = short(only["prompt"] or only["title"], 420)
    else:
        live_count = sum(1 for item in built_sessions if item["live"])
        title = f"Freebuff live: {len(built_sessions)} sessie{'s' if len(built_sessions) != 1 else ''}" if live_any else f"Freebuff: {len(built_sessions)} sessie{'s' if len(built_sessions) != 1 else ''}"
        goal = " · ".join(f"{short(item['title'], 48)} ({'bezig' if item['live'] else 'klaar'})" for item in built_sessions)
        if live_count and live_count != len(built_sessions):
            goal = f"{live_count} van {len(built_sessions)} sessies bezig. " + goal
    threads_out = []
    tasks_out = []
    members_out = []
    decisions_out = []
    for item in built_sessions:
        threads_out.extend(item["threads"])
        tasks_out.extend(item["tasks"])
        members_out.extend(item["members"])
        decisions_out.extend(item["decisions"])
    decisions_out.sort(key=lambda entry: entry.get("at") or "")
    if len(decisions_out) > 40:
        decisions_out = decisions_out[-40:]
    started_ms = min((item["startedAt"] for item in built_sessions if item["startedAt"]), default=now_ms)
    state = {
        "schema": 1,
        "title": title,
        "goal": goal,
        "status": "live" if live_any else "done",
        "startedAt": iso_ms(started_ms),
        "updatedAt": iso_ms(now_ms),
        "threads": threads_out,
        "tasks": tasks_out,
        "members": members_out,
        "decisions": decisions_out,
    }
    return state


def shrink_state(state):
    """Keep the published JSON under the Worker limit."""
    def size_of(obj):
        return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    if size_of(state) <= PUBLISH_LIMIT:
        return state
    for member in state.get("members", []):
        for message in member.get("messages", []):
            message["text"] = short(message.get("text"), 240)
        member["files"] = member.get("files", [])[:12]
    if size_of(state) <= PUBLISH_LIMIT:
        return state
    for member in state.get("members", []):
        member["messages"] = member.get("messages", [])[-4:]
        member["files"] = member.get("files", [])[:6]
    while size_of(state) > PUBLISH_LIMIT and state.get("decisions"):
        state["decisions"] = state["decisions"][1:]
    while size_of(state) > PUBLISH_LIMIT and len(state.get("members", [])) > 1:
        state["members"].pop()
    return state


# ---------------------------------------------------------------------------
# Publish
# ---------------------------------------------------------------------------

def clean_device_id(value) -> str:
    text = re.sub(r"[^A-Za-z0-9._-]+", "-", str(value or "").strip()).strip("-._")
    return text[:64] or "device"


def load_view_config():
    cfg = {}
    if DEFAULT_CONFIG_FILE.exists():
        try:
            loaded = json.loads(DEFAULT_CONFIG_FILE.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                cfg.update(loaded)
        except Exception:
            pass
    url = os.environ.get("SWARM_VIEW_URL") or cfg.get("url")
    key = os.environ.get("SWARM_VIEW_KEY") or cfg.get("key")
    key_file = cfg.get("keyFile")
    if not key and key_file and Path(key_file).exists():
        try:
            key = Path(key_file).read_text(encoding="utf-8").strip()
        except Exception:
            key = ""
    if not url or not key:
        return None
    device = os.environ.get("SWARM_VIEW_DEVICE") or cfg.get("device") or socket.gethostname() or "device"
    return {"url": str(url).rstrip("/"), "key": str(key).strip(), "device": clean_device_id(device)}


def publish_state(state, device=None):
    cfg = load_view_config()
    if not cfg:
        return False, "geen publicatieconfig"
    url, key = cfg["url"], cfg["key"]
    device_id = clean_device_id(device or cfg["device"])
    body = json.dumps(state, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    last_error = None
    for attempt in range(1, 3):
        try:
            request = urllib.request.Request(
                f"{url}/api/state",
                data=body,
                method="POST",
                headers={
                    "content-type": "application/json; charset=utf-8",
                    "x-swarm-key": key,
                    "x-swarm-device": device_id,
                    "user-agent": "swarm-view-sync/1.1",
                },
            )
            with urllib.request.urlopen(request, timeout=8) as response:
                if 200 <= response.status < 300:
                    return True, f"{url} ({device_id})"
                last_error = f"HTTP {response.status}"
                if 400 <= response.status < 500:
                    break
        except urllib.error.HTTPError as error:
            last_error = f"HTTP {error.code}"
            if 400 <= error.code < 500:
                break
        except Exception as error:
            last_error = str(error)
        if attempt < 2:
            time.sleep(0.4)
    return False, last_error or "onbekende fout"


def write_local_state(path: Path, state):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp-{os.getpid()}")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def state_fingerprint(state) -> str:
    copy = dict(state)
    copy.pop("updatedAt", None)
    return hashlib.sha1(json.dumps(copy, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------

def acquire_single_instance_lock(lock_path: Path):
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    handle = open(lock_path, "a+")
    try:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        handle.seek(0)
        handle.truncate()
        handle.write(str(os.getpid()))
        handle.flush()
        return handle
    except Exception:
        handle.close()
        return None


def run_watchdog(args, stop_path: Path) -> int:
    """Keep one bridge child alive; restart after exit or crash."""
    lock_path = Path(args.lock_file)
    watchdog_lock = acquire_single_instance_lock(
        lock_path.with_name(lock_path.stem + "-watchdog.lock")
    )
    if watchdog_lock is None:
        log("Er draait al een freebuff-sync-watchdog; deze start stopt.")
        return 0
    stop_path.parent.mkdir(parents=True, exist_ok=True)
    script = str(Path(__file__).resolve())
    base_delay = max(1.0, float(args.restart_delay))
    max_delay = max(base_delay, float(args.max_restart_delay))
    delay = base_delay
    child_args = [
        sys.executable, script, "--watchdog-child",
        "--interval", str(args.interval),
        "--state", str(args.state),
        "--projects-dir", str(args.projects_dir),
        "--active-stale", str(args.active_stale),
        "--done-hold", str(args.done_hold),
        "--lock-file", str(args.lock_file),
    ]
    if args.idb_dir:
        child_args += ["--idb-dir", str(args.idb_dir)]
    if args.blob_dir:
        child_args += ["--blob-dir", str(args.blob_dir)]
    if args.thread:
        child_args += ["--thread", str(args.thread)]
    if args.device:
        child_args += ["--device", str(args.device)]
    log(f"Watchdog gestart. Herstart bij stoppen of crash (basisvertraging {base_delay:g}s).")
    try:
        while not stop_path.exists():
            started = time.time()
            child = None
            try:
                child = subprocess.Popen(child_args, cwd=str(HERE.parent))
            except Exception as error:
                log(f"Watchdog kon brug niet starten: {type(error).__name__}: {error}")
            if child is not None:
                try:
                    code = child.wait()
                except KeyboardInterrupt:
                    try:
                        child.terminate()
                    except Exception:
                        pass
                    raise
                if code == 75:
                    log("Er draait al een andere freebuff-sync; watchdog stopt.")
                    break
                if stop_path.exists():
                    log("Stop gevraagd; watchdog stopt.")
                    break
                runtime = time.time() - started
                wait_for = delay
                if runtime < 5:
                    delay = min(max_delay, delay * 2)
                else:
                    delay = base_delay
                log(f"Brug gestopt (code {code}) na {runtime:.0f}s; herstart over {wait_for:g}s.")
            else:
                wait_for = delay
                delay = min(max_delay, delay * 2)
            waited = 0.0
            while waited < wait_for and not stop_path.exists():
                step = min(0.5, wait_for - waited)
                time.sleep(step)
                waited += step
    except KeyboardInterrupt:
        log("Watchdog gestopt.")
    finally:
        try:
            if os.name == "nt":
                import msvcrt
                watchdog_lock.seek(0)
                msvcrt.locking(watchdog_lock.fileno(), msvcrt.LK_UNLCK, 1)
        except Exception:
            pass
        watchdog_lock.close()
    return 0


def build_snapshot(args, seen):
    now_ms = int(time.time() * 1000)
    threads = read_threads(Path(args.projects_dir))
    if args.idb_dir:
        ldb_dir = Path(args.idb_dir)
        blob_dir = Path(args.blob_dir) if args.blob_dir else None
        if blob_dir is None:
            guessed = Path(str(ldb_dir).replace(".leveldb", ".blob"))
            blob_dir = guessed if guessed.exists() else None
    else:
        ldb_dir, blob_dir = discover_idb()
    if not ldb_dir or not Path(ldb_dir).is_dir():
        return {"state": None, "sessions": 0, "info": "geen Freebuff IndexedDB gevonden"}
    cache = IndexedDbCache(Path(ldb_dir), blob_dir)
    active_stale_ms = int(args.active_stale * 1000)
    done_hold_ms = int(args.done_hold * 1000)
    runs_lists, run_records = cache.read_chat_cache(
        thread_filter=args.thread,
        candidate_window_ms=max(30 * 60 * 1000, active_stale_ms * 2, done_hold_ms),
        now_ms=now_ms,
        active_stale_ms=active_stale_ms,
        done_hold_ms=done_hold_ms,
    )
    sessions = collect_sessions(
        runs_lists, run_records, threads, now_ms,
        active_stale_ms=active_stale_ms,
        done_hold_ms=done_hold_ms,
        thread_filter=args.thread,
    )
    state = build_state(sessions, threads, now_ms, seen)
    info = f"{len(runs_lists)} chats, {len(run_records)} runs, {len(sessions)} actieve sessies"
    return {"state": state, "sessions": len(sessions), "info": info, "ldb_dir": str(ldb_dir)}


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    parser = argparse.ArgumentParser(description="Publiceer actieve Freebuff-sessies automatisch naar de swarm view.")
    parser.add_argument("--interval", type=float, default=2.0, help="Poll-interval in seconden (standaard 2).")
    parser.add_argument("--once", action="store_true", help="Een keer lezen en publiceren, dan stoppen.")
    parser.add_argument("--dry-run", action="store_true", help="Niet naar de Worker publiceren.")
    parser.add_argument("--no-publish", action="store_true", help="Zelfde als --dry-run.")
    parser.add_argument("--print", action="store_true", dest="print_state", help="De state als JSON op stdout zetten (voor --once).")
    parser.add_argument("--state", default=str(DEFAULT_STATE_FILE), help="Lokaal statebestand.")
    parser.add_argument("--projects-dir", default=str(DEFAULT_PROJECTS_DIR), help="Freebuff projects-map met desktop-v2.db bestanden.")
    parser.add_argument("--idb-dir", default=None, help="Pad naar de IndexedDB .leveldb map (standaard automatisch).")
    parser.add_argument("--blob-dir", default=None, help="Pad naar de IndexedDB .blob map (standaard naast --idb-dir).")
    parser.add_argument("--thread", default=None, help="Alleen deze chat-thread volgen (voor tests).")
    parser.add_argument("--active-stale", type=float, default=1200.0, help="Seconden dat een 'running' run zonder updates nog actief telt.")
    parser.add_argument("--done-hold", type=float, default=90.0, help="Seconden dat een afgeronde sessie als klaar zichtbaar blijft.")
    parser.add_argument("--lock-file", default=str(DEFAULT_LOCK_FILE), help="Lockbestand tegen dubbele daemons.")
    parser.add_argument("--device", default=None, help="Apparaat-id voor de gedeelde Worker (standaard hostnaam of config device).")
    parser.add_argument("--watchdog", action="store_true", help="Start de brug als kindproces en herstart bij stoppen of crash.")
    parser.add_argument("--watchdog-child", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--stop-file", default=str(DEFAULT_STOP_FILE), help="Stopbestand voor de watchdog.")
    parser.add_argument("--restart-delay", type=float, default=3.0, help="Basisvertraging in seconden voor watchdog-herstart.")
    parser.add_argument("--max-restart-delay", type=float, default=60.0, help="Maximale watchdog-vertraging in seconden.")
    args = parser.parse_args()
    if args.watchdog:
        return run_watchdog(args, Path(args.stop_file))
    dry_run = args.dry_run or args.no_publish
    state_path = Path(args.state)
    seen = {}
    lock_handle = None

    if not args.once:
        lock_handle = acquire_single_instance_lock(Path(args.lock_file))
        if lock_handle is None:
            log("Er draait al een freebuff-sync; deze start stopt.")
            return 75 if args.watchdog_child else 0
        log(f"Gestart. Poll elke {args.interval:g}s.Projects={args.projects_dir}")

    last_published_fp = None
    last_logged = None
    last_published_state = None

    def one_pass():
        nonlocal last_published_fp, last_logged, last_published_state
        result = build_snapshot(args, seen)
        state = result["state"]
        info = result["info"]
        if info != last_logged:
            log(info)
            last_logged = info
        if state is None:
            if last_published_state and not args.once:
                # Keep the last published state (already marked done during the hold window).
                pass
            if args.once:
                log("Geen actieve Freebuff-sessie gevonden.")
            return
        state = shrink_state(state)
        fp = state_fingerprint(state)
        if args.once and dry_run:
            write_local_state(state_path, state)
            if args.print_state:
                print(json.dumps(state, ensure_ascii=False, indent=2))
            else:
                log(f"Dry-run: {state['title']} | {len(state['members'])} leden | {len(state['tasks'])} taken | {len(state['decisions'])} beslissingen")
            return
        if fp == last_published_fp and not args.once:
            return
        if not dry_run:
            ok, detail = publish_state(state, args.device)
            if ok:
                write_local_state(state_path, state)
                last_published_fp = fp
                last_published_state = state
                log(f"Gepubliceerd: {state['title']} ({len(state['members'])} leden, {len(state['tasks'])} taken, status {state['status']}) -> {detail}")
            else:
                write_local_state(state_path, state)
                log(f"Publiceren mislukt: {detail}. Lokale state staat in {state_path}; volgende ronde probeert opnieuw.")
        else:
            write_local_state(state_path, state)
            last_published_fp = fp
            last_published_state = state
            if args.print_state:
                print(json.dumps(state, ensure_ascii=False, indent=2))
            else:
                log(f"Dry-run bijgewerkt: {state['title']} ({len(state['members'])} leden, {len(state['tasks'])} taken, status {state['status']})")

    if args.once:
        one_pass()
        return 0

    try:
        while True:
            started = time.time()
            try:
                one_pass()
            except KeyboardInterrupt:
                raise
            except Exception as error:
                log(f"Fout bij lezen: {type(error).__name__}: {error}")
            elapsed = time.time() - started
            time.sleep(max(0.2, args.interval - elapsed))
    except KeyboardInterrupt:
        log("Gestopt.")
    finally:
        if lock_handle is not None:
            try:
                if os.name == "nt":
                    import msvcrt
                    lock_handle.seek(0)
                    msvcrt.locking(lock_handle.fileno(), msvcrt.LK_UNLCK, 1)
            except Exception:
                pass
            lock_handle.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
