#!/usr/bin/env python3
"""Automatic live bridge from Freebuff Desktop sessions to the swarm view.

Reads the local Freebuff Desktop data (SQLite thread metadata + the Electron
IndexedDB chat cache) and the Freebuff cloud chat API (active Code chats bound
to this device) and publishes the active swarm sessions, their subagents,
tasks, decisions and messages to the swarm view Worker API without any helper
calls from the session itself.

Usage:
  python freebuff-sync.py [--interval 2] [--once] [--dry-run] [--print]
  python freebuff-sync.py --projects-dir <dir> --idb-dir <leveldb dir> --blob-dir <blob dir>
"""
from __future__ import annotations

import argparse
import base64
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
import threading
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

CLOUD_API_BASE = "https://www.codebuff.com"
CLOUD_USER_AGENT = "Mozilla/5.0 SwarmViewBridge/1.2"
DEFAULT_FREEBUFF_STATE = Path.home() / ".config" / "freebuff-desktop" / "state.json"
DEFAULT_FREEBUFF_VAULT = DEFAULT_FREEBUFF_STATE.with_name("state.json.auth-secrets.json")
CLOUD_ACTIVE_STATUSES = ("running", "queued", "in_progress", "in-progress", "streaming", "working", "active", "starting", "waiting")
CLOUD_TERMINAL_STATUSES = ("completed", "complete", "success", "done", "finished", "failed", "error", "cancelled", "canceled", "blocked")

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


def normalize_usage(value):
    """Keep only real token numbers from a Freebuff metrics/usage object."""
    if not isinstance(value, dict):
        return None
    out = {}
    for field in ("inputTokens", "outputTokens", "cachedInputTokens", "reasoningOutputTokens", "totalTokens"):
        number = value.get(field)
        if isinstance(number, bool) or not isinstance(number, (int, float)):
            continue
        if number < 0 or number != number or number in (float("inf"), float("-inf")):
            continue
        out[field] = int(number) if float(number).is_integer() else float(number)
    if "totalTokens" not in out and "inputTokens" in out and "outputTokens" in out:
        out["totalTokens"] = out["inputTokens"] + out["outputTokens"]
    cost = value.get("costUsd")
    if isinstance(cost, (int, float)) and not isinstance(cost, bool) and cost >= 0:
        out["costUsd"] = cost
    return out or None


def merge_usage(values):
    valid = [item for item in (normalize_usage(value) for value in values) if item]
    if not valid:
        return None
    out = {}
    for field in ("inputTokens", "outputTokens", "cachedInputTokens", "reasoningOutputTokens", "totalTokens", "costUsd"):
        numbers = [item[field] for item in valid if field in item]
        if numbers:
            out[field] = sum(numbers)
    return out or None


def card_title(title, prompt=""):
    """Short share-card title: the goal or subject in 1 to 4 words."""
    text = re.sub(r"\s+", " ", str(title or "")).strip()
    if not text or re.match(r"^Freebuff( live)?: \d+ sessie", text, re.IGNORECASE):
        text = re.sub(r"\s+", " ", str(prompt or "")).strip()
    text = re.sub(r"[`*_#>\[\]]", "", text)
    for separator in (" - ", " — ", " – ", " | ", ": "):
        if separator in text:
            text = text.split(separator, 1)[0]
            break
    words = [word for word in re.split(r"\s+", text) if word]
    if not words:
        return "Swarm run"
    out = " ".join(words[:4]).strip(" .,;:!?-")
    if len(out) > 34:
        out = out[:33].rstrip() + "…"
    return out or "Swarm run"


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
# Freebuff cloud chats (active Code chats bound to this device)
# ---------------------------------------------------------------------------

def dpapi_unprotect(blob: bytes) -> bytes:
    if os.name != "nt":
        raise OSError("cloud-token alleen op Windows")
    import ctypes
    import ctypes.wintypes as wt

    class DATA_BLOB(ctypes.Structure):
        _fields_ = [("cbData", wt.DWORD), ("pbData", ctypes.c_void_p)]

    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    crypt32.CryptUnprotectData.argtypes = [
        ctypes.POINTER(DATA_BLOB), ctypes.POINTER(wt.LPWSTR), ctypes.POINTER(DATA_BLOB),
        ctypes.c_void_p, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(DATA_BLOB),
    ]
    crypt32.CryptUnprotectData.restype = wt.BOOL
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p
    src_buf = ctypes.create_string_buffer(blob, len(blob))
    src = DATA_BLOB(len(blob), ctypes.cast(src_buf, ctypes.c_void_p))
    out = DATA_BLOB()
    if not crypt32.CryptUnprotectData(ctypes.byref(src), None, None, None, None, 0, ctypes.byref(out)):
        raise OSError(f"DPAPI-fout {ctypes.get_last_error()}")
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        kernel32.LocalFree(out.pbData)


def aes_gcm_decrypt(key: bytes, blob: bytes) -> bytes:
    if os.name != "nt":
        raise OSError("cloud-token alleen op Windows")
    import ctypes
    import ctypes.wintypes as wt
    if blob[:3] != b"v10":
        raise ValueError("onbekende tokenversleuteling")
    nonce, ciphertext, tag = blob[3:15], blob[15:-16], blob[-16:]

    class AUTH_INFO(ctypes.Structure):
        _fields_ = [
            ("cbSize", wt.ULONG), ("dwInfoVersion", wt.ULONG),
            ("pbNonce", ctypes.c_void_p), ("cbNonce", wt.ULONG),
            ("pbAuthData", ctypes.c_void_p), ("cbAuthData", wt.ULONG),
            ("pbTag", ctypes.c_void_p), ("cbTag", wt.ULONG),
            ("pbMacContext", ctypes.c_void_p), ("cbMacContext", wt.ULONG),
            ("cbAAD", wt.ULONG), ("cbData", ctypes.c_ulonglong), ("dwFlags", wt.ULONG),
        ]

    bcrypt = ctypes.WinDLL("bcrypt", use_last_error=True)
    bcrypt.BCryptOpenAlgorithmProvider.argtypes = [ctypes.POINTER(ctypes.c_void_p), wt.LPCWSTR, wt.LPCWSTR, wt.ULONG]
    bcrypt.BCryptOpenAlgorithmProvider.restype = ctypes.c_long
    bcrypt.BCryptSetProperty.argtypes = [ctypes.c_void_p, wt.LPCWSTR, ctypes.c_void_p, wt.ULONG, wt.ULONG]
    bcrypt.BCryptSetProperty.restype = ctypes.c_long
    bcrypt.BCryptGenerateSymmetricKey.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p, wt.ULONG, ctypes.c_void_p, wt.ULONG, wt.ULONG]
    bcrypt.BCryptGenerateSymmetricKey.restype = ctypes.c_long
    bcrypt.BCryptDecrypt.argtypes = [ctypes.c_void_p, ctypes.c_void_p, wt.ULONG, ctypes.c_void_p, ctypes.c_void_p, wt.ULONG, ctypes.c_void_p, wt.ULONG, ctypes.POINTER(wt.ULONG), wt.ULONG]
    bcrypt.BCryptDecrypt.restype = ctypes.c_long
    bcrypt.BCryptDestroyKey.argtypes = [ctypes.c_void_p]
    bcrypt.BCryptDestroyKey.restype = ctypes.c_long
    bcrypt.BCryptCloseAlgorithmProvider.argtypes = [ctypes.c_void_p, wt.ULONG]
    bcrypt.BCryptCloseAlgorithmProvider.restype = ctypes.c_long
    h_alg = ctypes.c_void_p()
    if bcrypt.BCryptOpenAlgorithmProvider(ctypes.byref(h_alg), "AES", None, 0) != 0:
        raise OSError("AES-provider niet beschikbaar")
    try:
        mode = ctypes.create_unicode_buffer("ChainingModeGCM")
        if bcrypt.BCryptSetProperty(h_alg, "ChainingMode", mode, ctypes.sizeof(mode), 0) != 0:
            raise OSError("AES-GCM niet ondersteund")
        key_buf = ctypes.create_string_buffer(key, len(key))
        h_key = ctypes.c_void_p()
        if bcrypt.BCryptGenerateSymmetricKey(h_alg, ctypes.byref(h_key), None, 0, key_buf, len(key), 0) != 0:
            raise OSError("AES-sleutel ongeldig")
        try:
            nonce_buf = ctypes.create_string_buffer(nonce, len(nonce))
            tag_buf = ctypes.create_string_buffer(tag, len(tag))
            ct_buf = ctypes.create_string_buffer(ciphertext, len(ciphertext))
            out_buf = ctypes.create_string_buffer(len(ciphertext) + 16)
            info = AUTH_INFO()
            info.cbSize = ctypes.sizeof(AUTH_INFO)
            info.dwInfoVersion = 1
            info.pbNonce = ctypes.cast(nonce_buf, ctypes.c_void_p)
            info.cbNonce = len(nonce)
            info.pbTag = ctypes.cast(tag_buf, ctypes.c_void_p)
            info.cbTag = len(tag)
            result = wt.ULONG(0)
            if bcrypt.BCryptDecrypt(h_key, ct_buf, len(ciphertext), ctypes.byref(info), None, 0, out_buf, len(out_buf), ctypes.byref(result), 0) != 0:
                raise OSError("token ontsleutelen mislukt")
            return out_buf.raw[:result.value]
        finally:
            bcrypt.BCryptDestroyKey(h_key)
    finally:
        bcrypt.BCryptCloseAlgorithmProvider(h_alg, 0)


def cloud_subagent_name(prompt, display_name="", agent_id=""):
    text = str(prompt or "")
    match = re.search(r"subagent\s+[\"'\u201c\u201d\u2018\u2019]([^\"'\u201c\u201d\u2018\u2019]{1,60})", text, re.IGNORECASE)
    if not match:
        match = re.search(r"^\s*(?:name|naam)\s*[:=]\s*([A-Za-z0-9_.-]{1,40})", text, re.IGNORECASE | re.MULTILINE)
    if match:
        name = match.group(1).strip()
    elif display_name and display_name.strip().lower() not in ("buffy subagent", "subagent", "agent"):
        name = display_name.strip()
    else:
        name = f"subagent-{(agent_id or 'x')[-4:]}"
    return short(name, 32) or "subagent"


def cloud_tool_input(tool_name, tool_input):
    if not isinstance(tool_input, dict):
        return {}
    if tool_name in ("write_file", "str_replace", "edit_file"):
        path = str(tool_input.get("path") or "").replace("\\", "/").strip()
        added = 0
        removed = 0
        if tool_name == "write_file":
            content = tool_input.get("content")
            if isinstance(content, str):
                added = content.count("\n") + (1 if content and not content.endswith("\n") else 0)
        elif tool_name == "str_replace":
            for replacement in tool_input.get("replacements") or []:
                if not isinstance(replacement, dict):
                    continue
                old_text = replacement.get("old") or replacement.get("oldString") or ""
                new_text = replacement.get("new") or replacement.get("newString") or ""
                added += str(new_text).count("\n") + (1 if new_text else 0)
                removed += str(old_text).count("\n") + (1 if old_text else 0)
        elif tool_name == "edit_file":
            old_text = tool_input.get("old_string") or tool_input.get("oldString") or ""
            new_text = tool_input.get("new_string") or tool_input.get("newString") or ""
            if old_text or new_text:
                added = str(new_text).count("\n") + (1 if new_text else 0)
                removed = str(old_text).count("\n") + (1 if old_text else 0)
        return {"path": path, "_added": added, "_removed": removed}
    if tool_name == "spawn_agents":
        agents = []
        for entry in tool_input.get("agents") or []:
            if isinstance(entry, dict):
                agents.append({
                    "name": str(entry.get("name") or ""),
                    "prompt": str(entry.get("prompt") or ""),
                })
        return {"agents": agents}
    result = {}
    for key in ("path", "file_path", "pattern", "query"):
        value = tool_input.get(key)
        if isinstance(value, str):
            result[key] = value[:300]
    return result


class FreebuffCloud:
    def __init__(self, api_base=CLOUD_API_BASE):
        self.api_base = api_base.rstrip("/")
        self._token = None
        self._key = None
        self._secret_mtime = None
        self._bindings = None
        self._bindings_at = 0.0
        self._buffy_cache = {}

    def _load_key(self):
        if self._key:
            return self._key
        local_state = Path(os.environ.get("APPDATA", "")) / "Freebuff" / "Local State"
        if not local_state.exists():
            raise OSError("Local State niet gevonden")
        data = json.loads(local_state.read_text(encoding="utf-8"))
        encrypted = base64.b64decode(data["os_crypt"]["encrypted_key"])
        if encrypted[:5] == b"DPAPI":
            encrypted = encrypted[5:]
        self._key = dpapi_unprotect(encrypted)
        return self._key

    def _load_token(self, force=False):
        if not DEFAULT_FREEBUFF_VAULT.exists():
            raise OSError("auth-secrets niet gevonden")
        mtime = DEFAULT_FREEBUFF_VAULT.stat().st_mtime
        if self._token and not force and self._secret_mtime == mtime:
            return self._token
        vault = json.loads(DEFAULT_FREEBUFF_VAULT.read_text(encoding="utf-8"))
        digest = hashlib.sha256(self.api_base.encode("utf-8")).hexdigest()
        value = vault.get("auth/" + digest)
        if not value:
            raise OSError("geen cloud-token")
        blob = base64.b64decode(value)
        plain = aes_gcm_decrypt(self._load_key(), blob)
        obj = json.loads(plain.decode("utf-8"))
        token = str(obj.get("token") or "").strip()
        if not token:
            raise OSError("lege cloud-token")
        self._token = token
        self._secret_mtime = mtime
        return token

    def request(self, path, timeout=6.0):
        for attempt in range(2):
            token = self._load_token(force=attempt > 0)
            request = urllib.request.Request(
                self.api_base + path,
                headers={
                    "Authorization": "Bearer " + token,
                    "x-freebuff-device-chats": "1",
                    "Accept": "application/json",
                    "User-Agent": CLOUD_USER_AGENT,
                },
            )
            try:
                with urllib.request.urlopen(request, timeout=timeout) as response:
                    return json.loads(response.read().decode("utf-8"))
            except urllib.error.HTTPError as error:
                if error.code == 401 and attempt == 0:
                    self._token = None
                    continue
                raise RuntimeError(f"cloud HTTP {error.code}") from None
            except Exception as error:
                raise RuntimeError(f"cloud {type(error).__name__}") from None
        raise RuntimeError("cloud 401")

    def local_bindings(self):
        now = time.time()
        if self._bindings is not None and now - self._bindings_at < 15:
            return self._bindings
        try:
            data = json.loads(DEFAULT_FREEBUFF_STATE.read_text(encoding="utf-8-sig"))
        except Exception:
            return None
        binds = set()
        for grant in data.get("deviceReconnectGrants") or []:
            if not isinstance(grant, dict):
                continue
            host = str(grant.get("apiHost") or "").rstrip("/")
            if host and host != self.api_base:
                continue
            for key in ("bindingId", "sessionId"):
                value = str(grant.get(key) or "").strip().lower()
                if value:
                    binds.add(value)
        self._bindings = binds
        self._bindings_at = now
        return binds

    def list_chats(self, limit=100):
        data = self.request(f"/api/v1/cloud/history/chats?limit={int(limit)}")
        items = []
        seen = set()
        for source in (data.get("items"), data.get("pinnedItems")):
            if not isinstance(source, list):
                continue
            for chat in source:
                if not isinstance(chat, dict):
                    continue
                chat_id = str(chat.get("id") or "")
                if chat_id and chat_id in seen:
                    continue
                seen.add(chat_id)
                items.append(chat)
        return items

    def is_buffy_chat(self, chat_id):
        if not chat_id:
            return False
        if chat_id in self._buffy_cache:
            return self._buffy_cache[chat_id]
        try:
            chat = self.request(f"/api/v1/cloud/history/chats/{chat_id}", timeout=4.0)
        except Exception:
            return False
        flagged = bool(chat.get("buffy")) or (
            not chat.get("projectId") and str(chat.get("title") or "").strip().lower() == "buffy"
        )
        if len(self._buffy_cache) > 256:
            self._buffy_cache.clear()
        self._buffy_cache[chat_id] = flagged
        return flagged


class CloudRunState:
    def __init__(self, chat, run_id, now_ms):
        self.chat_id = str(chat.get("id") or "")
        self.run_id = str(run_id)
        self.title = str(chat.get("title") or "").strip()
        latest = chat.get("latestRun") if isinstance(chat.get("latestRun"), dict) else {}
        self.model = str(latest.get("model") or "")
        self.prompt_preview = str(latest.get("promptPreview") or "")
        self.created_ms = parse_iso_ms(latest.get("createdAt")) or now_ms
        self.status = str(latest.get("status") or "running").lower()
        self.error = ""
        self.prompt = ""
        self.items = []
        self.last_event_id = "0"
        self.last_event_ms = now_ms
        self.started_ms = self.created_ms
        terminal = self.status in CLOUD_TERMINAL_STATUSES
        self.finished_ms = parse_iso_ms(latest.get("finishedAt")) or (now_ms if terminal else 0)
        self.loaded = False
        self.agent_seen = False
        self.stale = False
        self.last_error = ""
        self.usage = None
        self.cost_usd = None

    def update_chat(self, chat, now_ms):
        title = str(chat.get("title") or "").strip()
        if title:
            self.title = title
        latest = chat.get("latestRun") if isinstance(chat.get("latestRun"), dict) else {}
        if latest.get("model"):
            self.model = str(latest["model"])
        if latest.get("promptPreview"):
            self.prompt_preview = str(latest["promptPreview"])
        if self.status not in CLOUD_TERMINAL_STATUSES and not self.finished_ms:
            latest_status = str(latest.get("status") or "").lower()
            if latest_status in CLOUD_TERMINAL_STATUSES:
                self.finished_ms = parse_iso_ms(latest.get("finishedAt")) or now_ms

    def apply_events(self, events, now_ms):
        for event in events:
            if not isinstance(event, dict):
                continue
            kind = event.get("kind")
            payload = event.get("payload")
            if kind == "user":
                if isinstance(payload, dict) and not self.prompt:
                    prompt = payload.get("prompt")
                    if isinstance(prompt, str) and prompt.strip():
                        self.prompt = prompt
                continue
            if kind == "metrics":
                if isinstance(payload, dict):
                    usage = normalize_usage(payload.get("usage"))
                    if usage:
                        self.usage = usage
                    cost = payload.get("costUsd")
                    if isinstance(cost, (int, float)) and not isinstance(cost, bool) and cost >= 0:
                        self.cost_usd = cost
                continue
            if kind != "event" or not isinstance(payload, dict):
                continue
            ptype = str(payload.get("type") or "")
            agent_id = str(payload.get("agentId") or "")
            if ptype == "text":
                text = payload.get("text")
                if isinstance(text, str) and text.strip():
                    self.items.append(("text", agent_id, text))
            elif ptype == "tool_call":
                tool_name = str(payload.get("toolName") or "")
                tool_input = cloud_tool_input(tool_name, payload.get("input"))
                if tool_name == "spawn_agents":
                    self.agent_seen = True
                self.items.append(("tool", agent_id, tool_name, tool_input))
            elif ptype == "turn_changes":
                changes = []
                for change in payload.get("changes") or []:
                    if not isinstance(change, dict):
                        continue
                    path = str(change.get("path") or "").replace("\\", "/").strip()
                    if not path:
                        continue
                    changes.append({
                        "path": path,
                        "adds": max(0, int(change.get("adds") or 0)),
                        "dels": max(0, int(change.get("dels") or 0)),
                    })
                if changes:
                    self.items.append(("changes", agent_id, changes))
            elif ptype == "subagent_start":
                self.agent_seen = True
                self.items.append((
                    "agent_start",
                    str(payload.get("agentId") or ""),
                    str(payload.get("prompt") or ""),
                    str(payload.get("displayName") or ""),
                    str(payload.get("parentAgentId") or ""),
                    str(payload.get("agentType") or ""),
                ))
            elif ptype == "subagent_finish":
                self.items.append(("agent_finish", str(payload.get("agentId") or ""), str(payload.get("status") or "completed")))
        if events:
            self.last_event_ms = now_ms

    def build_parts(self, now_ms):
        main_parts = []
        agents = {}
        spawn_records = []
        path_owner = {}
        last_sub_agent = ""

        def is_main(agent_id):
            return not agent_id or agent_id == "main-agent"

        for item in self.items:
            kind = item[0]
            if kind == "agent_start":
                agent_id, prompt, display_name, parent_id, agent_type = item[1], item[2], item[3], item[4], item[5]
                if not agent_id:
                    continue
                agent = agents.get(agent_id)
                if agent is None:
                    agent = {
                        "id": agent_id,
                        "name": cloud_subagent_name(prompt, display_name, agent_id),
                        "displayName": display_name,
                        "prompt": prompt,
                        "parent": parent_id,
                        "agentType": agent_type,
                        "status": "running",
                        "blocks": [],
                    }
                    agents[agent_id] = agent
                    linked = None
                    for record in spawn_records:
                        if prompt and prompt in record["remaining"]:
                            record["remaining"].remove(prompt)
                            linked = record
                            break
                    if linked is None:
                        for record in reversed(spawn_records):
                            if not record["agents"]:
                                linked = record
                                break
                    if linked is not None:
                        linked["agents"].append(agent)
                elif prompt:
                    agent["prompt"] = prompt
                last_sub_agent = agent_id
            elif kind == "agent_finish":
                agent = agents.get(item[1])
                if agent is not None:
                    agent["status"] = str(item[2] or "completed").lower()
            elif kind == "text":
                agent_id, text = item[1], item[2]
                if is_main(agent_id) or agent_id not in agents:
                    main_parts.append({"kind": "text", "text": text})
                else:
                    agents[agent_id]["blocks"].append({"kind": "text", "text": text})
                    last_sub_agent = agent_id
            elif kind == "tool":
                agent_id, tool_name, tool_input = item[1], item[2], item[3]
                part = {"kind": "tool", "toolName": tool_name, "input": tool_input}
                owner = "main" if is_main(agent_id) or agent_id not in agents else agent_id
                path = str(tool_input.get("path") or "").strip()
                if path and tool_name in ("write_file", "str_replace", "edit_file"):
                    path_owner[path] = owner
                if owner == "main":
                    if tool_name == "spawn_agents":
                        prompts = []
                        for entry in tool_input.get("agents") or []:
                            if isinstance(entry, dict) and entry.get("prompt"):
                                prompts.append(str(entry.get("prompt")))
                        record = {"part": part, "remaining": list(prompts), "agents": []}
                        spawn_records.append(record)
                        main_parts.append({"__spawn__": record})
                    else:
                        main_parts.append(part)
                else:
                    agents[owner]["blocks"].append(part)
                    last_sub_agent = owner
            elif kind == "changes":
                agent_id, changes = item[1], item[2]
                owner = None
                if agent_id in agents:
                    owner = agent_id
                elif is_main(agent_id):
                    owner = "main"
                else:
                    for change in changes:
                        candidate = path_owner.get(change["path"])
                        if candidate:
                            owner = candidate
                            break
                    if owner is None:
                        owner = last_sub_agent or "main"
                part = {"kind": "changes", "files": changes}
                if owner in agents:
                    agents[owner]["blocks"].append(part)
                    last_sub_agent = owner
                else:
                    main_parts.append(part)

        parts = []
        placed = set()
        for entry in main_parts:
            if isinstance(entry, dict) and "__spawn__" in entry:
                record = entry["__spawn__"]
                parts.append(record["part"])
                for agent in record["agents"]:
                    parts.append(self._agent_part(agent))
                    placed.add(agent["id"])
                continue
            parts.append(entry)
        for agent in agents.values():
            if agent["id"] in placed:
                continue
            parts.append(self._agent_part(agent))
        return parts

    @staticmethod
    def _agent_part(agent):
        return {
            "kind": "agent",
            "id": agent["id"],
            "name": agent["name"],
            "displayName": agent.get("displayName") or "Subagent",
            "prompt": agent.get("prompt") or "",
            "status": agent.get("status") or "running",
            "blocks": agent.get("blocks") or [],
        }

    def to_session(self, now_ms, threads):
        live = self.status in CLOUD_ACTIVE_STATUSES
        parts = self.build_parts(now_ms)
        meta = dict(threads.get(self.chat_id, {}))
        if self.title:
            meta["title"] = self.title
        if self.model:
            meta["model"] = self.model
        item = {
            "id": self.run_id,
            "status": self.status,
            "createdAt": iso_ms(self.started_ms),
            "finishedAt": iso_ms(self.finished_ms) if self.finished_ms else None,
            "promptPreview": self.prompt_preview or short(self.prompt, 200),
            "model": self.model,
        }
        run = {
            "prompt": self.prompt or self.prompt_preview or self.title,
            "status": self.status,
            "startedAt": self.started_ms,
            "finishedAt": self.finished_ms if not live else 0,
            "error": self.error or None,
            "parts": parts,
        }
        if self.usage:
            run["usage"] = dict(self.usage)
        if self.cost_usd is not None:
            run["costUsd"] = self.cost_usd
        saved = self.last_event_ms if live else (self.finished_ms or self.last_event_ms)
        return {
            "threadId": self.chat_id,
            "runId": self.run_id,
            "item": item,
            "run": run,
            "savedAt": saved,
            "finishedAt": self.finished_ms,
            "live": live,
            "meta": meta,
        }


class CloudTracker:
    def __init__(self, client, active_stale_ms, done_hold_ms, thread_filter=None):
        self.client = client
        self.active_stale_ms = active_stale_ms
        self.done_hold_ms = done_hold_ms
        self.thread_filter = thread_filter
        self.runs = {}
        self._chats = []
        self._chats_at = 0
        self._last_error = ""
        self.info = ""

    @staticmethod
    def _on_device(chat, bindings):
        device = chat.get("deviceExecution")
        if not isinstance(device, dict):
            return False
        for key in ("bindingId", "sessionId"):
            value = str(device.get(key) or "").strip().lower()
            if value and value in bindings:
                return True
        return False

    def _poll(self, state, now_ms):
        try:
            after = state.last_event_id if state.loaded else "0"
            pages = 0
            status = state.status
            error = ""
            total_new = 0
            while pages < 25:
                data = self.client.request(f"/api/v1/cloud/runs/{state.run_id}?after={after}", timeout=5.0)
                pages += 1
                events = data.get("events") if isinstance(data.get("events"), list) else []
                polled_status = str(data.get("status") or "").lower()
                if polled_status:
                    status = polled_status
                error = data.get("error") or error
                if events:
                    state.apply_events(events, now_ms)
                    last_id = events[-1].get("id")
                    if last_id is not None:
                        after = str(last_id)
                        state.last_event_id = after
                    total_new += len(events)
                state.loaded = True
                if len(events) < 500:
                    break
            state.status = status
            if error:
                state.error = error if isinstance(error, str) else json.dumps(error, ensure_ascii=False)[:200]
            if status in CLOUD_TERMINAL_STATUSES and not state.finished_ms:
                state.finished_ms = now_ms
            if total_new:
                state.last_event_ms = now_ms
            state.last_error = ""
        except Exception as err:
            state.last_error = str(err)[:100]

    def collect(self, now_ms, threads):
        sessions = []
        bindings = self.client.local_bindings()
        if bindings is None:
            self.info = "cloud: geen Freebuff-state"
            return sessions
        if not bindings:
            self.info = "cloud: geen apparaatbindingen"
            return sessions
        now_ms = int(now_ms)
        if not self._chats or now_ms - self._chats_at >= 4000:
            try:
                self._chats = self.client.list_chats(limit=100)
                self._chats_at = now_ms
                self._last_error = ""
            except Exception as err:
                self._last_error = str(err)[:90]
        chats = self._chats
        seen_active = set()
        for chat in chats:
            if not isinstance(chat, dict) or chat.get("buffy") is True:
                continue
            chat_id = str(chat.get("id") or "")
            if not chat_id:
                continue
            if self.thread_filter and chat_id != self.thread_filter:
                continue
            if not self._on_device(chat, bindings):
                continue
            latest = chat.get("latestRun") if isinstance(chat.get("latestRun"), dict) else {}
            run_id = str(latest.get("id") or "")
            if not run_id:
                continue
            status = str(latest.get("status") or "").lower()
            state = self.runs.get(run_id)
            if status in CLOUD_ACTIVE_STATUSES:
                if state is None:
                    state = CloudRunState(chat, run_id, now_ms)
                    self.runs[run_id] = state
                else:
                    state.update_chat(chat, now_ms)
                seen_active.add(run_id)
                self._poll(state, now_ms)
            elif status in CLOUD_TERMINAL_STATUSES:
                if state is None:
                    finished = parse_iso_ms(latest.get("finishedAt")) or parse_iso_ms(chat.get("updatedAt")) or 0
                    if not finished or now_ms - finished > self.done_hold_ms:
                        continue
                    state = CloudRunState(chat, run_id, now_ms)
                    state.status = status
                    state.finished_ms = finished
                    self.runs[run_id] = state
                else:
                    state.update_chat(chat, now_ms)
                    if state.status not in CLOUD_TERMINAL_STATUSES:
                        state.status = status
                    if not state.finished_ms:
                        state.finished_ms = parse_iso_ms(latest.get("finishedAt")) or now_ms
                    if state.loaded and now_ms - state.finished_ms > self.done_hold_ms:
                        self.runs.pop(run_id, None)
                        continue
                self._poll(state, now_ms)
        for run_id, state in list(self.runs.items()):
            if run_id in seen_active:
                continue
            if self.thread_filter and state.chat_id != self.thread_filter:
                continue
            if state.status in CLOUD_ACTIVE_STATUSES:
                self._poll(state, now_ms)
            elif state.status in CLOUD_TERMINAL_STATUSES and not state.loaded:
                self._poll(state, now_ms)

        cloud_count = 0
        for run_id, state in list(self.runs.items()):
            live = state.status in CLOUD_ACTIVE_STATUSES
            if live:
                if now_ms - state.last_event_ms > self.active_stale_ms:
                    state.stale = True
                    continue
                state.stale = False
            else:
                if state.finished_ms and now_ms - state.finished_ms > self.done_hold_ms and state.loaded:
                    self.runs.pop(run_id, None)
                    continue
                if not state.finished_ms:
                    state.finished_ms = now_ms
            if not state.loaded or not state.agent_seen:
                continue
            sessions.append(state.to_session(now_ms, threads))
            cloud_count += 1
        note = f"cloud: {len(chats)} chats, {cloud_count} sessies"
        if self._last_error:
            note = f"cloud fout: {self._last_error}; {note}"
        self.info = note
        return sessions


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


def run_has_agents(run) -> bool:
    for part in (run or {}).get("parts") or []:
        if not isinstance(part, dict):
            continue
        if part.get("kind") == "agent":
            return True
        if part.get("kind") == "tool" and part.get("toolName") == "spawn_agents":
            return True
    return False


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
                if "_added" in tool_input or "_removed" in tool_input:
                    added = max(0, int(tool_input.get("_added") or 0))
                    removed = max(0, int(tool_input.get("_removed") or 0))
                elif tool == "write_file":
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
    short_title = card_title(title, prompt)
    metrics = run.get("metrics") if isinstance(run.get("metrics"), dict) else {}
    usage = normalize_usage(run.get("usage"))
    if usage is None:
        usage = normalize_usage(metrics.get("usage"))
    if usage is not None and "costUsd" not in usage:
        cost = run.get("costUsd", metrics.get("costUsd"))
        if isinstance(cost, (int, float)) and not isinstance(cost, bool) and cost >= 0:
            usage["costUsd"] = cost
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

    agent_summaries = [
        {
            "id": member.get("id"),
            "name": member.get("name") or member.get("id"),
            "role": member.get("role") or "",
            "status": member.get("status") or "",
            "orchestrator": bool(re.search(r"orchestrator", str(member.get("role") or ""), re.IGNORECASE)),
        }
        for member in members
        if member.get("id")
    ]
    return {
        "threadId": thread_id,
        "title": title,
        "shortTitle": short_title,
        "prompt": prompt,
        "live": live,
        "runId": run_id,
        "startedAt": run_start,
        "finishedAt": run_end,
        "savedAt": session["savedAt"],
        "runStatus": run_status,
        "usage": usage,
        "agents": agent_summaries,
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
    runs_out = [
        {
            "id": item["runId"],
            "title": item["title"],
            "shortTitle": item.get("shortTitle") or card_title(item["title"], item.get("prompt")),
            "status": "live" if item["live"] else "done",
            "startedAt": iso_ms(item["startedAt"]) if item.get("startedAt") else "",
            "finishedAt": iso_ms(item["finishedAt"]) if item.get("finishedAt") else None,
            "usage": item.get("usage"),
            "agents": item.get("agents") or [],
        }
        for item in built_sessions
    ]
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
        "usage": merge_usage(item.get("usage") for item in built_sessions),
        "runs": runs_out,
    }
    if len(runs_out) == 1:
        state["runId"] = runs_out[0]["id"]
        state["shortTitle"] = runs_out[0]["shortTitle"]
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
# Replay event log (append-only, 7-day retention)
# ---------------------------------------------------------------------------

EVENT_REFRESH_SECONDS = 90.0
EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
EVENT_TERMINAL_DONE = ("completed", "complete", "success", "done", "finished")
EVENT_TERMINAL_FAILED = ("failed", "error")
EVENT_CANCELLED = ("cancelled", "canceled")
EVENT_BLOCK_WORDS = ("blocked", "approval", "hook", "guard", "denied", "toestemming", "goedkeuring", "fence")
EVENT_QUEUE_WORDS = ("rate limit", "too many", "queue", "busy", "limit reached", "429", "wachtrij")
EVENT_LIVE_STATUSES = ("running", "queued", "in_progress", "in-progress", "streaming", "working", "active", "starting", "waiting")
EVENT_PRIORITY = {"start": 0, "turn": 1, "spawn": 2, "queue": 3, "error": 4, "block": 5, "end": 6}


def event_id(run_id, kind, key) -> str:
    return hashlib.sha1(f"{run_id}|{kind}|{key}".encode("utf-8")).hexdigest()[:16]


def event_time(run_start, axis_end, index, total) -> int:
    span = max(1, axis_end - run_start)
    return int(run_start + span * index / max(1, total))


def tool_input_dict(part) -> dict:
    value = part.get("input") if isinstance(part, dict) else None
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}
    return {}


def tool_output_text(part) -> str:
    for field in ("error", "output", "result"):
        value = part.get(field)
        if not value:
            continue
        if isinstance(value, str):
            try:
                parsed = json.loads(value)
                if isinstance(parsed, dict):
                    value = parsed.get("errorMessage") or parsed.get("message") or parsed.get("error") or value
                elif isinstance(parsed, list):
                    chunks = []
                    for item in parsed:
                        if isinstance(item, dict) and isinstance(item.get("value"), dict):
                            val = item["value"]
                            chunks.append(str(val.get("errorMessage") or val.get("message") or val.get("error") or ""))
                        elif isinstance(item, dict):
                            chunks.append(str(item.get("text") or item.get("content") or ""))
                    if any(chunks):
                        value = " ".join(chunk for chunk in chunks if chunk)
            except Exception:
                pass
        if isinstance(value, (dict, list)):
            value = json.dumps(value, ensure_ascii=False)
        text = short(value, 180)
        if text:
            return text
    return ""


def build_run_events(run, meta, thread_id, device, run_id, now_ms):
    """Derive one deterministic event list for a run; ids are stable so appends dedupe."""
    parts = [p for p in (run.get("parts") or []) if isinstance(p, dict)]
    prompt = str(run.get("prompt") or "")
    raw_title = str((meta or {}).get("title") or "").strip()
    if not raw_title or raw_title.lower() in ("hey", "new chat", "nieuwe chat"):
        raw_title = short(prompt, 64) or "Freebuff-sessie"
    title = short(raw_title, 80)
    short_title = card_title(title, prompt)
    run_status = str(run.get("status") or "").lower()
    live = run_status in EVENT_LIVE_STATUSES
    run_start = as_ms(run.get("startedAt")) or now_ms
    run_end = as_ms(run.get("finishedAt"))
    if live:
        run_end = 0
    axis_end = run_end if (run_end and run_end > run_start) else max(now_ms, run_start + 1000)
    total = max(1, len(parts))
    metrics = run.get("metrics") if isinstance(run.get("metrics"), dict) else {}
    usage = normalize_usage(run.get("usage")) or normalize_usage(metrics.get("usage")) or {}
    model = str((meta or {}).get("model") or "")

    def at(index):
        return max(run_start, event_time(run_start, axis_end, index, total))

    events = []
    start_event = {
        "id": event_id(run_id, "start", "start"),
        "t": int(run_start),
        "type": "start",
        "title": title,
        "shortTitle": short_title,
        "runId": run_id,
        "prompt": short(prompt, 260),
        "device": device,
    }
    if model:
        start_event["model"] = short(model, 60)
    events.append(start_event)

    turn_parts = [(i, p) for i, p in enumerate(parts) if p.get("kind") == "text" and str(p.get("text") or "").strip()]
    if not turn_parts:
        turn_parts = [(i, p) for i, p in enumerate(parts) if p.get("kind") == "tool" and p.get("toolName") == "spawn_agents"]
    turn_indices = [i for i, _ in turn_parts]

    def turn_for(index):
        for pos, ti in enumerate(turn_indices):
            if ti > index:
                return pos + 1
        return max(1, len(turn_indices))

    previous_turn_index = -1
    for pos, (index, part) in enumerate(turn_parts):
        tools = sum(1 for p in parts[previous_turn_index + 1:index + 1] if p.get("kind") == "tool")
        if part.get("kind") == "tool":
            names = [str(e.get("name")).strip() for e in (tool_input_dict(part).get("agents") or []) if isinstance(e, dict) and e.get("name")]
            text = f"Subagents aangeroepen: {', '.join(names[:6])}" + ("…" if len(names) > 6 else "") if names else "Subagents aangeroepen"
        else:
            text = short(part.get("text"), 220)
        turn_event = {"id": event_id(run_id, "turn", pos), "t": at(index), "type": "turn", "n": pos + 1, "text": text}
        if tools:
            turn_event["tools"] = tools
        events.append(turn_event)
        previous_turn_index = index

    wave = 0
    spawn_anchor = {}
    agent_ids = []
    for index, part in enumerate(parts):
        kind = part.get("kind")
        if kind == "tool":
            tool_name = str(part.get("toolName") or "")
            if tool_name == "spawn_agents":
                wave += 1
                spawn_anchor[wave] = index
                names = [str(e.get("name")).strip() for e in (tool_input_dict(part).get("agents") or []) if isinstance(e, dict) and e.get("name")]
                if len(names) > 5:
                    events.append({
                        "id": event_id(run_id, "queue", f"wave{wave}"),
                        "t": at(index),
                        "type": "queue",
                        "text": short(f"Golf {wave}: {len(names)} subagents aangevraagd (maximaal 5 tegelijk)", 220),
                    })
            status = str(part.get("status") or "").lower()
            if status in ("failure", "error", "failed") or part.get("error"):
                detail = tool_output_text(part)
                text = short(f"{tool_name or 'tool'}: {detail}" if detail else f"{tool_name or 'tool'} mislukt", 220)
                low = detail.lower()
                if any(word in low for word in EVENT_BLOCK_WORDS):
                    event_kind = "block"
                elif any(word in low for word in EVENT_QUEUE_WORDS):
                    event_kind = "queue"
                else:
                    event_kind = "error"
                events.append({"id": event_id(run_id, event_kind, f"tool{index}"), "t": at(index), "type": event_kind, "text": text})
        elif kind == "agent":
            agent = str(part.get("id") or f"agent-{index}")
            name = str(part.get("name") or part.get("displayName") or f"Subagent {len(agent_ids) + 1}").strip()
            agent_type = str(part.get("agentType") or "").strip()
            wave_no = max(1, wave)
            anchor = spawn_anchor.get(wave_no, index)
            spawn_event = {
                "id": event_id(run_id, "spawn", agent),
                "t": at(index),
                "type": "spawn",
                "agent": agent,
                "name": short(name, 60),
                "role": short(agent_type or f"Golf {wave_no}", 60),
                "wave": wave_no,
                "turn": turn_for(anchor),
            }
            finished = part.get("finishedAt")
            try:
                finished_number = float(finished) if finished is not None else None
            except (TypeError, ValueError):
                finished_number = None
            if finished_number and finished_number > 0:
                if finished_number > 1e12:
                    duration = max(0, int(finished_number) - spawn_event["t"])
                else:
                    duration = int(finished_number * 60_000)
                if duration:
                    spawn_event["dur"] = min(duration, 24 * 60 * 60 * 1000)
            agent_status = str(part.get("status") or "").lower()
            if agent_status:
                spawn_event["status"] = short(agent_status, 20)
            events.append(spawn_event)
            if agent not in agent_ids:
                agent_ids.append(agent)
            if agent_status in ("failed", "error"):
                events.append({"id": event_id(run_id, "error", f"agent-{agent}"), "t": at(index), "type": "error", "text": short(f"Subagent {name} mislukt", 220), "agent": short(name, 60)})
            elif agent_status == "blocked":
                events.append({"id": event_id(run_id, "block", f"agent-{agent}"), "t": at(index), "type": "block", "text": short(f"Subagent {name} geblokkeerd", 220), "agent": short(name, 60)})

    if run.get("error"):
        events.append({"id": event_id(run_id, "error", "run"), "t": at(max(0, len(parts) - 1)), "type": "error", "text": short(f"Sessie: {run.get('error')}", 220)})

    if run_status in EVENT_TERMINAL_DONE + EVENT_TERMINAL_FAILED + EVENT_CANCELLED + ("blocked",):
        if run_status in EVENT_TERMINAL_DONE:
            end_status = "done"
        elif run_status in EVENT_TERMINAL_FAILED:
            end_status = "failed"
        elif run_status in EVENT_CANCELLED:
            end_status = "cancelled"
        else:
            end_status = "blocked"
        end_event = {
            "id": event_id(run_id, "end", "end"),
            "t": int(run_end if (run_end and run_end > run_start) else axis_end),
            "type": "end",
            "status": end_status,
        }
        tokens = usage.get("totalTokens") if isinstance(usage, dict) else None
        if isinstance(tokens, (int, float)) and not isinstance(tokens, bool) and tokens > 0:
            end_event["tokens"] = int(tokens)
        end_event["agents"] = len(agent_ids)
        events.append(end_event)

    deduped = {}
    for event in events:
        deduped.setdefault(event["id"], event)
    return sorted(deduped.values(), key=lambda e: (e["t"], EVENT_PRIORITY.get(e["type"], 9)))


def collect_replay_runs(threads, now_ms, terminal_cache):
    """Read local Freebuff runs with subagents from the last seven days."""
    ldb_dir, blob_dir = discover_idb()
    if not ldb_dir or not Path(ldb_dir).is_dir():
        return []
    cache = IndexedDbCache(Path(ldb_dir), blob_dir)
    cache._load()
    raw = {}
    for seq, db_id, _store_id, index_id, rest, value in cache._records:
        if index_id != 1:
            continue
        key_text = key_string(rest)
        if not key_text:
            continue
        chunks = key_text.split(":", 2)
        if len(chunks) < 3 or chunks[1] not in ACCOUNT_KINDS:
            continue
        kind, ident = chunks[1], chunks[2]
        previous = raw.get((kind, ident))
        if previous is None or seq > previous[0]:
            raw[(kind, ident)] = (seq, db_id, rest, value)
    runs_lists = {}
    for (kind, ident), (_seq, db_id, rest, value) in raw.items():
        if kind != "runs":
            continue
        decoded = cache.decode_record(value, db_id, rest, cache)
        if not isinstance(decoded, dict):
            continue
        inner = decoded.get("value")
        if not isinstance(inner, dict):
            continue
        runs_lists[ident] = {"savedAt": as_ms(decoded.get("savedAt")), "items": inner.get("items") if isinstance(inner.get("items"), list) else []}
    cutoff = now_ms - EVENT_RETENTION_MS
    terminal_statuses = EVENT_TERMINAL_DONE + EVENT_TERMINAL_FAILED + EVENT_CANCELLED + ("blocked",)
    result = []
    for thread_id, runs_list in runs_lists.items():
        for item in runs_list["items"]:
            if not isinstance(item, dict) or is_system_prompt(item.get("promptPreview")):
                continue
            run_id = item.get("id")
            if not run_id:
                continue
            created = run_sort_time(item)
            if created and created < cutoff:
                continue
            fingerprint = (str(item.get("status") or "").lower(), str(item.get("finishedAt") or ""))
            cached = terminal_cache.get(run_id)
            if cached and cached.get("fingerprint") == fingerprint:
                result.append(cached["entry"])
                continue
            if ("run", run_id) not in raw:
                continue
            _seq, db_id, rest, value = raw[("run", run_id)]
            decoded = cache.decode_record(value, db_id, rest, cache)
            if not isinstance(decoded, dict):
                continue
            run = decoded.get("value")
            if not isinstance(run, dict) or not run_has_agents(run):
                continue
            started = as_ms(run.get("startedAt")) or created
            if not started or started < cutoff:
                continue
            entry = {
                "runId": run_id,
                "threadId": thread_id,
                "run": run,
                "meta": threads.get(thread_id, {}),
                "startedAt": started,
            }
            result.append(entry)
            if str(run.get("status") or "").lower() in terminal_statuses:
                terminal_cache[run_id] = {"fingerprint": fingerprint, "entry": entry}
    return result


def post_replay_events(cfg, payload):
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    request = urllib.request.Request(
        f"{cfg['url']}/api/events",
        data=body,
        method="POST",
        headers={
            "content-type": "application/json; charset=utf-8",
            "x-swarm-key": cfg["key"],
            "x-swarm-device": cfg["device"],
            "user-agent": "swarm-view-sync/1.2",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            if 200 <= response.status < 300:
                try:
                    return True, json.loads(response.read().decode("utf-8") or "{}")
                except Exception:
                    return True, {}
            return False, f"HTTP {response.status}"
    except urllib.error.HTTPError as error:
        return False, f"HTTP {error.code}"
    except Exception as error:
        return False, str(error)


def sync_replay_events(args, sent=None, terminal_cache=None, dry_run=False):
    cfg = load_view_config()
    if not cfg:
        return 0, 0
    now_ms = int(time.time() * 1000)
    threads = read_threads(Path(args.projects_dir))
    entries = collect_replay_runs(threads, now_ms, terminal_cache if terminal_cache is not None else {})
    total_new = 0
    runs_touched = 0
    for entry in entries:
        run_id = entry["runId"]
        events = build_run_events(entry["run"], entry["meta"], entry["threadId"], cfg["device"], run_id, now_ms)
        already = sent.get(run_id) if sent is not None else None
        fresh = [event for event in events if not already or event["id"] not in already]
        if not fresh:
            continue
        runs_touched += 1
        total_new += len(fresh)
        if dry_run:
            continue
        ok, detail = post_replay_events(cfg, {"runId": run_id, "startedAt": int(entry["startedAt"]), "events": fresh})
        if ok:
            if sent is not None:
                sent.setdefault(run_id, set()).update(event["id"] for event in fresh)
        else:
            log(f"Replay-log mislukt voor {run_id[:8]}: {detail}")
    return total_new, runs_touched


def sync_live_events(sessions, sent, dry_run=False):
    """Append events for the sessions the live bridge is watching right now."""
    cfg = load_view_config()
    if not cfg or not sessions:
        return 0
    now_ms = int(time.time() * 1000)
    total = 0
    for session in sessions:
        run = session.get("run") if isinstance(session, dict) else None
        if not isinstance(run, dict):
            continue
        run_id = str(session.get("runId") or "")
        if not run_id:
            continue
        events = build_run_events(run, session.get("meta") or {}, session.get("threadId") or "", cfg["device"], run_id, now_ms)
        already = sent.setdefault(run_id, set())
        fresh = [event for event in events if event["id"] not in already]
        if not fresh:
            continue
        if dry_run:
            already.update(event["id"] for event in fresh)
            total += len(fresh)
            continue
        started = as_ms(run.get("startedAt")) or now_ms
        ok, detail = post_replay_events(cfg, {"runId": run_id, "startedAt": int(started), "events": fresh})
        if ok:
            already.update(event["id"] for event in fresh)
            total += len(fresh)
        else:
            log(f"Replay-log live mislukt voor {run_id[:8]}: {detail}")
    return total


def replay_event_loop(args):
    sent = {}
    terminal_cache = {}
    time.sleep(4.0)
    while True:
        try:
            new_events, runs_touched = sync_replay_events(args, sent=sent, terminal_cache=terminal_cache)
            if new_events:
                log(f"Replay-log: {new_events} gebeurtenissen voor {runs_touched} swarm(s) bijgewerkt")
            cutoff = int(time.time() * 1000) - EVENT_RETENTION_MS
            for run_id in list(terminal_cache):
                if terminal_cache[run_id].get("entry", {}).get("startedAt", 0) < cutoff:
                    terminal_cache.pop(run_id, None)
                    sent.pop(run_id, None)
        except Exception as error:
            log(f"Replay-log fout: {type(error).__name__}: {short(str(error), 100)}")
        time.sleep(EVENT_REFRESH_SECONDS)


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
    if args.no_cloud:
        child_args.append("--no-cloud")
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


def cloud_enabled(args) -> bool:
    if args.no_cloud:
        return False
    if args.idb_dir or args.blob_dir:
        return False
    try:
        if Path(args.projects_dir).resolve() != DEFAULT_PROJECTS_DIR.resolve():
            return False
    except Exception:
        return False
    return True


def build_snapshot(args, seen, cloud_client=None, cloud_tracker=None):
    now_ms = int(time.time() * 1000)
    threads = read_threads(Path(args.projects_dir))
    active_stale_ms = int(args.active_stale * 1000)
    done_hold_ms = int(args.done_hold * 1000)
    local_sessions = []
    info_parts = []
    ldb_dir = None
    if args.idb_dir:
        ldb_dir = Path(args.idb_dir)
        blob_dir = Path(args.blob_dir) if args.blob_dir else None
        if blob_dir is None:
            guessed = Path(str(ldb_dir).replace(".leveldb", ".blob"))
            blob_dir = guessed if guessed.exists() else None
    else:
        ldb_dir, blob_dir = discover_idb()
    if ldb_dir and Path(ldb_dir).is_dir():
        cache = IndexedDbCache(Path(ldb_dir), blob_dir)
        runs_lists, run_records = cache.read_chat_cache(
            thread_filter=args.thread,
            candidate_window_ms=max(30 * 60 * 1000, active_stale_ms * 2, done_hold_ms),
            now_ms=now_ms,
            active_stale_ms=active_stale_ms,
            done_hold_ms=done_hold_ms,
        )
        local_sessions = collect_sessions(
            runs_lists, run_records, threads, now_ms,
            active_stale_ms=active_stale_ms,
            done_hold_ms=done_hold_ms,
            thread_filter=args.thread,
        )
        local_sessions = [s for s in local_sessions if run_has_agents(s.get("run"))]
        if cloud_client is not None and local_sessions:
            local_sessions = [s for s in local_sessions if not cloud_client.is_buffy_chat(s["threadId"])]
        info_parts.append(f"{len(runs_lists)} chats, {len(run_records)} runs, {len(local_sessions)} lokaal")
    else:
        info_parts.append("geen IndexedDB")
    cloud_sessions = []
    if not args.no_cloud and cloud_tracker is not None:
        try:
            cloud_sessions = cloud_tracker.collect(now_ms, threads)
        except Exception as error:
            cloud_tracker.info = f"cloud fout: {type(error).__name__}: {short(str(error), 80)}"
        if cloud_tracker.info:
            info_parts.append(cloud_tracker.info)
    cloud_thread_ids = {s["threadId"] for s in cloud_sessions}
    sessions = [s for s in local_sessions if s["threadId"] not in cloud_thread_ids] + cloud_sessions
    if args.thread:
        sessions = [s for s in sessions if s["threadId"] == args.thread]
    sessions.sort(key=lambda s: max(s["savedAt"] or 0, s["finishedAt"] or 0, as_ms(s["run"].get("startedAt"))), reverse=True)
    state = build_state(sessions, threads, now_ms, seen)
    info = "; ".join(info_parts) + f"; {len(sessions)} actieve sessies"
    return {"state": state, "sessions": len(sessions), "sessions_list": sessions, "info": info, "ldb_dir": str(ldb_dir) if ldb_dir else ""}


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
    parser.add_argument("--no-cloud", action="store_true", help="Alleen lokale SQLite/IndexedDB lezen, niet de Freebuff cloud-API.")
    parser.add_argument("--events-once", action="store_true", help="Een keer de replay-eventlogs van de afgelopen 7 dagen bijwerken en stoppen.")
    parser.add_argument("--no-events", action="store_true", help="Geen replay-eventlogs bijhouden.")
    parser.add_argument("--watchdog", action="store_true", help="Start de brug als kindproces en herstart bij stoppen of crash.")
    parser.add_argument("--watchdog-child", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--stop-file", default=str(DEFAULT_STOP_FILE), help="Stopbestand voor de watchdog.")
    parser.add_argument("--restart-delay", type=float, default=3.0, help="Basisvertraging in seconden voor watchdog-herstart.")
    parser.add_argument("--max-restart-delay", type=float, default=60.0, help="Maximale watchdog-vertraging in seconden.")
    args = parser.parse_args()
    if args.watchdog:
        return run_watchdog(args, Path(args.stop_file))
    dry_run = args.dry_run or args.no_publish
    if args.events_once:
        new_events, runs_touched = sync_replay_events(args, sent=None, terminal_cache={}, dry_run=dry_run)
        log(f"Replay-log: {new_events} nieuwe gebeurtenissen voor {runs_touched} swarm(s)" + (" (dry-run)" if dry_run else ""))
        return 0
    state_path = Path(args.state)
    seen = {}
    lock_handle = None
    cloud_client = None
    cloud_tracker = None
    if cloud_enabled(args):
        cloud_client = FreebuffCloud()
        cloud_tracker = CloudTracker(
            cloud_client,
            active_stale_ms=int(args.active_stale * 1000),
            done_hold_ms=int(args.done_hold * 1000),
            thread_filter=args.thread,
        )

    if not args.once:
        lock_handle = acquire_single_instance_lock(Path(args.lock_file))
        if lock_handle is None:
            log("Er draait al een freebuff-sync; deze start stopt.")
            return 75 if args.watchdog_child else 0
        log(f"Gestart. Poll elke {args.interval:g}s.Projects={args.projects_dir}")

    if not args.once and not dry_run and not args.no_events:
        threading.Thread(target=replay_event_loop, args=(args,), daemon=True, name="replay-events").start()

    last_published_fp = None
    last_logged = None
    last_published_state = None
    live_event_sent = {}

    def one_pass():
        nonlocal last_published_fp, last_logged, last_published_state
        result = build_snapshot(args, seen, cloud_client, cloud_tracker)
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
        if not dry_run:
            live_events = sync_live_events(result.get("sessions_list") or [], live_event_sent)
            if live_events:
                log(f"Replay-log: {live_events} live gebeurtenissen bijgewerkt")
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
