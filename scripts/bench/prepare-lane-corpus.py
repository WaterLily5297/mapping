#!/usr/bin/env python3
"""
Prepare Ranked osu!mania lane-training JSONL corpus from SQL dumps (or JSONL).

Separate non-blocking track for the 3,000-chart Ranked lane model (`train-lane-model.ts`).
Never used by or coupled to Strict Vibe Mapping (`src/vibe/`) or Mathematical Feel-Scoring (`src/analysis/feel.ts`).

Features:
- Full character-level SQL state-machine parser for `CREATE TABLE` schema mapping and
  multi-row `INSERT INTO ... VALUES (...), (...);` statements.
- Properly handles single/double quotes, backslash escapes (`\'`, `\\`, `\n`, `\r`, `\t`, `\0`),
  SQL doubled quotes (`''`), `NULL`, numeric/scientific literals, and binary/hex columns
  (`0x...`, `X'...'`, `_binary '...'`).
- Logs every rejected row with line number, reason, and truncated preview to `--rejected-log`.
- Built-in `--self-test` verifying tricky quotes, escapes, binary blobs, schema mapping, and malformed rows.

Usage:
  python3 scripts/bench/prepare-lane-corpus.py INPUT.sql [INPUT2.sql ...] -o charts.jsonl \
      [--rejected-log rejected.jsonl] [--table osu_beatmaps] [--keys 4,7] \
      [--min-year 2014] [--max-year 2022] [--min-rating 8.0] [--limit 3000]
  python3 scripts/bench/prepare-lane-corpus.py --self-test
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Sequence, Tuple


CREATE_TABLE_RE = re.compile(
    r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:`([^`]+)`|\"([^\"]+)\"|([A-Za-z0-9_$.]+))\s*\(",
    re.IGNORECASE,
)
INSERT_PREFIX_RE = re.compile(
    r"INSERT\s+(?:IGNORE\s+)?INTO\s+(?:`([^`]+)`|\"([^\"]+)\"|([A-Za-z0-9_$.]+))\s*",
    re.IGNORECASE,
)

ESCAPE_MAP = {
    "n": "\n",
    "r": "\r",
    "t": "\t",
    "0": "\0",
    "b": "\b",
    "Z": "\x1a",
    "'": "'",
    '"': '"',
    "\\": "\\",
}


@dataclass
class ParseStats:
    statements: int = 0
    rows_seen: int = 0
    rows_kept: int = 0
    rows_rejected: int = 0
    rejection_reasons: Dict[str, int] = field(default_factory=dict)

    def reject(self, reason: str) -> None:
        self.rows_rejected += 1
        self.rejection_reasons[reason] = self.rejection_reasons.get(reason, 0) + 1


def unquote_ident(ident: str) -> str:
    ident = ident.strip()
    if len(ident) >= 2 and ident[0] == ident[-1] and ident[0] in ("`", '"'):
        return ident[1:-1]
    return ident.split(".")[-1].strip("`\"")


def parse_create_table_columns(stmt: str) -> Optional[Tuple[str, List[str]]]:
    """Extract (table_name, [column_names...]) from a CREATE TABLE statement."""
    m = CREATE_TABLE_RE.search(stmt)
    if not m:
        return None
    table = unquote_ident(m.group(1) or m.group(2) or m.group(3))
    start = m.end()
    # Find matching closing parenthesis at depth 0 respecting quotes
    depth = 1
    in_quote: Optional[str] = None
    i = start
    n = len(stmt)
    while i < n and depth > 0:
        ch = stmt[i]
        if in_quote:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_quote:
                if i + 1 < n and stmt[i + 1] == in_quote:
                    i += 2
                    continue
                in_quote = None
        else:
            if ch in ("'", '"', "`"):
                in_quote = ch
            elif ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    break
        i += 1
    body = stmt[start:i]
    # Split top-level comma-separated definitions
    parts: List[str] = []
    buf: List[str] = []
    depth = 0
    in_quote = None
    j = 0
    while j < len(body):
        ch = body[j]
        if in_quote:
            buf.append(ch)
            if ch == "\\" and j + 1 < len(body):
                buf.append(body[j + 1])
                j += 2
                continue
            if ch == in_quote:
                if j + 1 < len(body) and body[j + 1] == in_quote:
                    buf.append(body[j + 1])
                    j += 2
                    continue
                in_quote = None
        else:
            if ch in ("'", '"', "`"):
                in_quote = ch
                buf.append(ch)
            elif ch == "(":
                depth += 1
                buf.append(ch)
            elif ch == ")":
                depth -= 1
                buf.append(ch)
            elif ch == "," and depth == 0:
                parts.append("".join(buf).strip())
                buf = []
            else:
                buf.append(ch)
        j += 1
    if buf:
        parts.append("".join(buf).strip())

    cols: List[str] = []
    constraint_prefixes = (
        "PRIMARY",
        "UNIQUE",
        "KEY",
        "INDEX",
        "FULLTEXT",
        "SPATIAL",
        "CONSTRAINT",
        "FOREIGN",
        "CHECK",
    )
    for part in parts:
        if not part:
            continue
        head = part.split(None, 1)[0].upper()
        if head in constraint_prefixes:
            continue
        col_m = re.match(r"^(?:`([^`]+)`|\"([^\"]+)\"|([A-Za-z_][A-Za-z0-9_]*))", part)
        if col_m:
            cols.append(col_m.group(1) or col_m.group(2) or col_m.group(3))
    return table, cols


def decode_sql_quoted(s: str, start: int, quote: str, binary: bool = False) -> Tuple[Any, int]:
    """Decode a quoted SQL string starting at `start` (pointing at opening quote)."""
    n = len(s)
    i = start + 1
    out_chars: List[str] = []
    out_bytes = bytearray()
    while i < n:
        ch = s[i]
        if ch == "\\" and i + 1 < n:
            nxt = s[i + 1]
            if nxt == "x" and i + 3 < n:
                hex_part = s[i + 2 : i + 4]
                try:
                    val = int(hex_part, 16)
                    if binary:
                        out_bytes.append(val)
                    else:
                        out_chars.append(chr(val))
                    i += 4
                    continue
                except ValueError:
                    pass
            mapped = ESCAPE_MAP.get(nxt, nxt)
            if binary:
                out_bytes.extend(mapped.encode("latin-1", errors="replace"))
            else:
                out_chars.append(mapped)
            i += 2
            continue
        if ch == quote:
            if i + 1 < n and s[i + 1] == quote:
                if binary:
                    out_bytes.append(ord(quote))
                else:
                    out_chars.append(quote)
                i += 2
                continue
            i += 1
            if binary:
                return {"__binary_b64__": base64.b64encode(bytes(out_bytes)).decode("ascii")}, i
            return "".join(out_chars), i
        if binary:
            out_bytes.extend(ch.encode("latin-1", errors="replace"))
        else:
            out_chars.append(ch)
        i += 1
    raise ValueError("unterminated quoted string")


def parse_sql_value(s: str, i: int) -> Tuple[Any, int]:
    """Parse one SQL literal value starting at index `i`, returning (value, next_index)."""
    n = len(s)
    while i < n and s[i].isspace():
        i += 1
    if i >= n:
        raise ValueError("unexpected end of tuple")

    # Charset / binary introducer: `_binary '...'`, `_utf8mb4 '...'`, `BINARY '...'`
    if s[i] == "_" or s[i : i + 6].upper() == "BINARY":
        intro_m = re.match(r"^(?:_([A-Za-z0-9_]+)|BINARY)\s*(['\"])", s[i:], re.IGNORECASE)
        if intro_m:
            is_bin = (intro_m.group(1) or "binary").lower() == "binary"
            q_idx = i + intro_m.end() - 1
            return decode_sql_quoted(s, q_idx, s[q_idx], binary=is_bin)

    # Hex string literal: X'...' or x'...'
    if s[i] in ("X", "x") and i + 1 < n and s[i + 1] == "'":
        end_q = s.find("'", i + 2)
        if end_q < 0:
            raise ValueError("unterminated hex literal X'...'")
        hex_str = s[i + 2 : end_q]
        try:
            raw = bytes.fromhex(hex_str)
        except ValueError as exc:
            raise ValueError(f"invalid hex literal: {exc}") from exc
        return {"__binary_b64__": base64.b64encode(raw).decode("ascii")}, end_q + 1

    # Quoted string
    if s[i] in ("'", '"'):
        return decode_sql_quoted(s, i, s[i], binary=False)

    # Bare token up to ',' or ')'
    j = i
    while j < n and s[j] not in (",", ")"):
        j += 1
    tok = s[i:j].strip()
    if not tok:
        raise ValueError("empty value token")
    upper = tok.upper()
    if upper == "NULL":
        return None, j
    if upper == "TRUE":
        return True, j
    if upper == "FALSE":
        return False, j
    # Hex numeric/binary literal 0x...
    if tok.startswith(("0x", "0X")):
        hex_str = tok[2:]
        if len(hex_str) % 2 == 1:
            hex_str = "0" + hex_str
        try:
            raw = bytes.fromhex(hex_str)
        except ValueError as exc:
            raise ValueError(f"invalid 0x hex literal: {exc}") from exc
        return {"__binary_b64__": base64.b64encode(raw).decode("ascii")}, j
    # Integer or float
    try:
        if any(c in tok for c in (".", "e", "E")):
            val = float(tok)
            return (val if math.isfinite(val) else None), j
        return int(tok), j
    except ValueError:
        return tok, j


def parse_insert_rows(
    stmt: str,
    schemas: Dict[str, List[str]],
    line_no: int,
) -> Tuple[str, Optional[List[str]], List[Tuple[Optional[List[Any]], Optional[str], str]]]:
    """
    Parse an INSERT INTO statement into (table, columns, [(row_values, error_reason, raw_preview), ...]).
    """
    m = INSERT_PREFIX_RE.match(stmt.lstrip())
    if not m:
        raise ValueError("not an INSERT statement")
    leading_ws = len(stmt) - len(stmt.lstrip())
    table = unquote_ident(m.group(1) or m.group(2) or m.group(3))
    i = leading_ws + m.end()
    n = len(stmt)

    # Optional explicit column list: (col1, col2, ...)
    cols: Optional[List[str]] = None
    while i < n and stmt[i].isspace():
        i += 1
    if i < n and stmt[i] == "(":
        end_c = stmt.find(")", i + 1)
        if end_c < 0:
            raise ValueError("unterminated column list in INSERT")
        cols = [unquote_ident(c) for c in stmt[i + 1 : end_c].split(",") if c.strip()]
        i = end_c + 1
    else:
        cols = schemas.get(table)

    # Find VALUES keyword
    val_m = re.match(r"\s*VALUES\s*", stmt[i:], re.IGNORECASE)
    if not val_m:
        raise ValueError("missing VALUES clause")
    i += val_m.end()

    rows: List[Tuple[Optional[List[Any]], Optional[str], str]] = []
    while i < n:
        while i < n and (stmt[i].isspace() or stmt[i] in (",", ";")):
            i += 1
        if i >= n:
            break
        if stmt[i] != "(":
            # Trailing ON DUPLICATE KEY UPDATE or comment
            if re.match(r"ON\s+DUPLICATE\s+KEY", stmt[i:], re.IGNORECASE):
                break
            rows.append((None, f"expected '(' at offset {i} (line {line_no})", stmt[i : i + 120]))
            break
        tuple_start = i
        i += 1
        values: List[Any] = []
        err: Optional[str] = None
        try:
            while i < n:
                while i < n and stmt[i].isspace():
                    i += 1
                if i < n and stmt[i] == ")" and not values:
                    i += 1
                    break
                val, i = parse_sql_value(stmt, i)
                values.append(val)
                while i < n and stmt[i].isspace():
                    i += 1
                if i < n and stmt[i] == ",":
                    i += 1
                    continue
                if i < n and stmt[i] == ")":
                    i += 1
                    break
                raise ValueError(f"expected ',' or ')' at offset {i}")
            else:
                raise ValueError("unterminated tuple")
        except ValueError as exc:
            err = str(exc)
            # Recover to next tuple boundary `),` if possible
            next_t = stmt.find("),(", i)
            if next_t >= 0:
                i = next_t + 2
            else:
                i = n
        preview = stmt[tuple_start : min(n, tuple_start + 160)]
        rows.append((None if err else values, err, preview))
    return table, cols, rows


def iter_sql_statements(stream: Sequence[str]) -> Iterator[Tuple[int, str]]:
    """Yield (start_line_no, statement) respecting quotes, escapes, and SQL comments."""
    buf: List[str] = []
    start_line = 1
    in_quote: Optional[str] = None
    in_block_comment = False

    for line_no, line in enumerate(stream, 1):
        if not buf:
            start_line = line_no
        i = 0
        n = len(line)
        while i < n:
            ch = line[i]
            if in_block_comment:
                if ch == "*" and i + 1 < n and line[i + 1] == "/":
                    in_block_comment = False
                    i += 2
                else:
                    i += 1
                continue
            if in_quote:
                buf.append(ch)
                if ch == "\\" and i + 1 < n:
                    buf.append(line[i + 1])
                    i += 2
                    continue
                if ch == in_quote:
                    if i + 1 < n and line[i + 1] == in_quote:
                        buf.append(line[i + 1])
                        i += 2
                        continue
                    in_quote = None
                i += 1
                continue
            # Outside quotes/comments
            if ch == "-" and i + 1 < n and line[i + 1] == "-":
                break  # line comment
            if ch == "#":
                break
            if ch == "/" and i + 1 < n and line[i + 1] == "*":
                in_block_comment = True
                i += 2
                continue
            if ch in ("'", '"'):
                in_quote = ch
                buf.append(ch)
                i += 1
                continue
            if ch == ";":
                stmt = "".join(buf).strip()
                buf = []
                if stmt:
                    yield start_line, stmt
                start_line = line_no
                i += 1
                continue
            buf.append(ch)
            i += 1
    tail = "".join(buf).strip()
    if tail:
        yield start_line, tail


def normalize_chart_record(row: Dict[str, Any]) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    """Map heterogeneous SQL schema column names onto train-lane-model.ts Chart JSONL schema."""
    def pick(*names: str) -> Any:
        for nm in names:
            if nm in row and row[nm] is not None:
                return row[nm]
        return None

    content = pick("content", "osu_content", "beatmap_text", "raw_osu")
    if isinstance(content, dict) and "__binary_b64__" in content:
        try:
            content = base64.b64decode(content["__binary_b64__"]).decode("utf-8", errors="replace")
        except Exception:
            return None, "invalid-binary-content"
    if not isinstance(content, str) or "[HitObjects]" not in content:
        return None, "missing-osu-content"

    try:
        beatmap_id = int(pick("beatmap_id", "id"))
        mode = int(pick("mode", "playmode") if pick("mode", "playmode") is not None else 3)
        approved = int(pick("approved", "ranked_status", "status") if pick("approved", "ranked_status", "status") is not None else 1)
        creator_id = int(pick("creator_id", "user_id", "mapper_id") or 0)
        diff_size = int(round(float(pick("diff_size", "cs", "keys", "circle_size") or 0)))
        stars = float(pick("difficultyrating", "star_rating", "stars") or 0.0)
        rating = float(pick("rating", "community_rating") if pick("rating", "community_rating") is not None else 10.0)
    except (TypeError, ValueError):
        return None, "invalid-numeric-metadata"

    audio_hash = pick("audio_hash", "file_md5", "audio_md5", "md5")
    if isinstance(audio_hash, dict) and "__binary_b64__" in audio_hash:
        audio_hash = base64.b64decode(audio_hash["__binary_b64__"]).hex()
    if not isinstance(audio_hash, str) or not audio_hash.strip():
        return None, "missing-audio-hash"

    approved_date = str(pick("approved_date", "ranked_date", "submit_date") or "")

    return {
        "beatmap_id": beatmap_id,
        "mode": mode,
        "approved": approved,
        "creator_id": creator_id,
        "diff_size": diff_size,
        "difficultyrating": stars if math.isfinite(stars) else None,
        "rating": rating if math.isfinite(rating) else None,
        "audio_hash": audio_hash.strip(),
        "approved_date": approved_date,
        "content": content,
    }, None


def process_sql_lines(
    lines: Sequence[str],
    target_table: Optional[str] = None,
    allowed_keys: Optional[set[int]] = None,
    min_year: int = 2014,
    max_year: int = 2022,
    min_rating: float = 8.0,
    min_stars: float = 2.5,
    max_stars: float = 8.0,
    limit: Optional[int] = None,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], ParseStats]:
    schemas: Dict[str, List[str]] = {}
    kept: List[Dict[str, Any]] = []
    rejected: List[Dict[str, Any]] = []
    stats = ParseStats()

    for line_no, stmt in iter_sql_statements(lines):
        stats.statements += 1
        head = stmt.lstrip()[:20].upper()
        if head.startswith("CREATE TABLE"):
            parsed = parse_create_table_columns(stmt)
            if parsed:
                schemas[parsed[0]] = parsed[1]
            continue
        if not head.startswith("INSERT"):
            continue

        try:
            table, cols, parsed_rows = parse_insert_rows(stmt, schemas, line_no)
        except ValueError as exc:
            stats.reject(f"insert-parse-error:{exc}")
            rejected.append({"line": line_no, "reason": str(exc), "preview": stmt[:160]})
            continue

        if target_table and table != target_table:
            continue

        for values, err, preview in parsed_rows:
            if limit is not None and len(kept) >= limit:
                return kept, rejected, stats
            stats.rows_seen += 1
            if err or values is None:
                stats.reject("malformed-tuple")
                rejected.append({"line": line_no, "table": table, "reason": err or "malformed-tuple", "preview": preview})
                continue
            if not cols:
                stats.reject("missing-schema")
                rejected.append({"line": line_no, "table": table, "reason": "missing-schema", "preview": preview})
                continue
            if len(values) != len(cols):
                stats.reject("column-count-mismatch")
                rejected.append({
                    "line": line_no,
                    "table": table,
                    "reason": f"column-count-mismatch: got {len(values)}, expected {len(cols)}",
                    "preview": preview,
                })
                continue

            raw_row = dict(zip(cols, values))
            rec, norm_err = normalize_chart_record(raw_row)
            if norm_err or rec is None:
                stats.reject(norm_err or "normalize-failed")
                rejected.append({"line": line_no, "table": table, "reason": norm_err, "preview": preview})
                continue

            # Filter criteria matching Ranked lane training
            if rec["mode"] != 3:
                stats.reject("non-mania-mode")
                rejected.append({"line": line_no, "table": table, "beatmap_id": rec["beatmap_id"], "reason": "non-mania-mode"})
                continue
            if rec["approved"] != 1:
                stats.reject("not-ranked")
                rejected.append({"line": line_no, "table": table, "beatmap_id": rec["beatmap_id"], "reason": "not-ranked"})
                continue
            if allowed_keys and rec["diff_size"] not in allowed_keys:
                stats.reject("keycount-filtered")
                rejected.append({"line": line_no, "table": table, "beatmap_id": rec["beatmap_id"], "reason": "keycount-filtered"})
                continue
            if rec["creator_id"] <= 0:
                stats.reject("missing-creator-id")
                rejected.append({"line": line_no, "table": table, "beatmap_id": rec["beatmap_id"], "reason": "missing-creator-id"})
                continue
            year = int(rec["approved_date"][:4]) if len(rec["approved_date"]) >= 4 and rec["approved_date"][:4].isdigit() else 0
            if not (min_year <= year <= max_year):
                stats.reject("year-out-of-range")
                rejected.append({"line": line_no, "table": table, "beatmap_id": rec["beatmap_id"], "reason": "year-out-of-range"})
                continue
            if rec["difficultyrating"] is None or not (min_stars <= rec["difficultyrating"] <= max_stars):
                stats.reject("stars-out-of-range")
                rejected.append({"line": line_no, "table": table, "beatmap_id": rec["beatmap_id"], "reason": "stars-out-of-range"})
                continue
            if rec["rating"] is None or rec["rating"] < min_rating:
                stats.reject("rating-too-low")
                rejected.append({"line": line_no, "table": table, "beatmap_id": rec["beatmap_id"], "reason": "rating-too-low"})
                continue

            kept.append(rec)
            stats.rows_kept += 1

    return kept, rejected, stats


def run_self_test() -> int:
    sample_osu = "osu file format v14\n[HitObjects]\n64,192,1000,1,0,0:0:0:0:\n"
    escaped_osu = sample_osu.replace("\n", "\\n")
    sql_dump = [
        "-- SQL dump self-test covering quotes, escapes, binary columns, schema mapping, and bad rows\n",
        "CREATE TABLE `osu_beatmaps` (\n",
        "  `beatmap_id` INT NOT NULL,\n",
        "  `mode` TINYINT NOT NULL,\n",
        "  `approved` TINYINT NOT NULL,\n",
        "  `creator_id` INT NOT NULL,\n",
        "  `diff_size` FLOAT NOT NULL,\n",
        "  `difficultyrating` DOUBLE,\n",
        "  `rating` DOUBLE,\n",
        "  `audio_hash` VARBINARY(16),\n",
        "  `approved_date` VARCHAR(32),\n",
        "  `title` VARCHAR(128),\n",
        "  `content` MEDIUMTEXT,\n",
        "  PRIMARY KEY (`beatmap_id`)\n",
        ");\n",
        # Row 1: valid 4K with hex binary hash, doubled quote and backslash quote in title
        f"INSERT INTO `osu_beatmaps` VALUES (101, 3, 1, 500, 4.0, 4.25, 9.1, 0xdeadbeef0123456789abcdef00112233, '2020-05-01', 'It''s a \\'quoted, (tricky);\\' song', '{escaped_osu}'),\n",
        # Row 2: valid 7K with _binary content and X'...' hash
        f"(102, 3, 1, 501, 7.0, 5.1, 8.8, X'aabbccdd00112233445566778899aabb', '2021-07-15', 'Binary test', _binary '{escaped_osu}'),\n",
        # Row 3: non-mania mode (should be rejected with reason)
        f"(103, 0, 1, 502, 4.0, 4.5, 9.0, 0x1122, '2020-01-01', 'Standard map', '{escaped_osu}'),\n",
        # Row 4: wrong column count (should be rejected cleanly, not crash!)
        "(104, 3, 1, 503),\n",
        # Row 5: missing HitObjects (should be rejected)
        "(105, 3, 1, 504, 4.0, 3.8, 9.0, 0x3344, '2020-01-01', 'Empty', 'not a map');\n",
    ]
    kept, rejected, stats = process_sql_lines(sql_dump, target_table="osu_beatmaps", allowed_keys={4, 7})
    assert stats.rows_seen == 5, f"expected 5 seen, got {stats.rows_seen}"
    assert stats.rows_kept == 2, f"expected 2 kept, got {stats.rows_kept}"
    assert stats.rows_rejected == 3, f"expected 3 rejected, got {stats.rows_rejected}"
    assert kept[0]["beatmap_id"] == 101 and kept[0]["audio_hash"] == "deadbeef0123456789abcdef00112233"
    assert kept[1]["beatmap_id"] == 102 and kept[1]["audio_hash"] == "aabbccdd00112233445566778899aabb"
    assert "[HitObjects]" in kept[0]["content"] and "[HitObjects]" in kept[1]["content"]
    assert stats.rejection_reasons.get("non-mania-mode") == 1
    assert stats.rejection_reasons.get("column-count-mismatch") == 1
    assert stats.rejection_reasons.get("missing-osu-content") == 1
    print(json.dumps({
        "self_test": "ok",
        "rows_seen": stats.rows_seen,
        "rows_kept": stats.rows_kept,
        "rows_rejected": stats.rows_rejected,
        "rejection_reasons": stats.rejection_reasons,
    }))
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Prepare Ranked osu!mania lane-training corpus from SQL dumps.")
    parser.add_argument("inputs", nargs="*", help="Input .sql dump files")
    parser.add_argument("-o", "--output", help="Output JSONL path")
    parser.add_argument("--rejected-log", help="Optional JSONL path to log rejected rows")
    parser.add_argument("--table", default=None, help="Filter to a specific SQL table name")
    parser.add_argument("--keys", default="4,7", help="Comma-separated key counts to keep (default: 4,7)")
    parser.add_argument("--min-year", type=int, default=2014)
    parser.add_argument("--max-year", type=int, default=2022)
    parser.add_argument("--min-rating", type=float, default=8.0)
    parser.add_argument("--min-stars", type=float, default=2.5)
    parser.add_argument("--max-stars", type=float, default=8.0)
    parser.add_argument("--limit", type=int, default=None, help="Maximum charts to keep (e.g. 3000)")
    parser.add_argument("--self-test", action="store_true", help="Run built-in SQL parser self-test")
    args = parser.parse_args(argv)

    if args.self_test:
        return run_self_test()

    if not args.inputs or not args.output:
        parser.error("Provide INPUT.sql ... and -o OUTPUT.jsonl (or --self-test)")

    allowed_keys = {int(k.strip()) for k in args.keys.split(",") if k.strip()}
    all_kept: List[Dict[str, Any]] = []
    all_rejected: List[Dict[str, Any]] = []
    agg = ParseStats()

    for inp in args.inputs:
        remaining = None if args.limit is None else max(0, args.limit - len(all_kept))
        if remaining == 0:
            break
        with Path(inp).open("r", encoding="utf-8", errors="replace") as fh:
            kept, rejected, st = process_sql_lines(
                fh.readlines(),
                target_table=args.table,
                allowed_keys=allowed_keys,
                min_year=args.min_year,
                max_year=args.max_year,
                min_rating=args.min_rating,
                min_stars=args.min_stars,
                max_stars=args.max_stars,
                limit=remaining,
            )
        all_kept.extend(kept)
        all_rejected.extend(rejected)
        agg.statements += st.statements
        agg.rows_seen += st.rows_seen
        agg.rows_kept += st.rows_kept
        agg.rows_rejected += st.rows_rejected
        for k, v in st.rejection_reasons.items():
            agg.rejection_reasons[k] = agg.rejection_reasons.get(k, 0) + v

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8") as fh:
        for rec in all_kept:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")

    if args.rejected_log:
        rej_path = Path(args.rejected_log)
        rej_path.parent.mkdir(parents=True, exist_ok=True)
        with rej_path.open("w", encoding="utf-8") as fh:
            for rec in all_rejected:
                fh.write(json.dumps(rec, ensure_ascii=False) + "\n")

    print(json.dumps({
        "output": str(out_path),
        "statements": agg.statements,
        "rows_seen": agg.rows_seen,
        "rows_kept": agg.rows_kept,
        "rows_rejected": agg.rows_rejected,
        "rejection_reasons": agg.rejection_reasons,
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
