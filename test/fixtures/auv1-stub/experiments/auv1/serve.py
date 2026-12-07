"""Test stub of experiments/auv1/serve.py: the same framed stdio protocol, no model.

Frames: 4-byte big-endian uint32 length + UTF-8 JSON. Used by test/auv1bridge.test.ts only.
Behaviour switches (environment): AUV1_STUB_EXIT_ON=<op> exits with code 3 on that op.
"""
import base64
import json
import os
import re
import struct
import sys


def send(msg):
    body = json.dumps(msg).encode("utf-8")
    sys.stdout.buffer.write(struct.pack(">I", len(body)) + body)
    sys.stdout.buffer.flush()


def read():
    head = sys.stdin.buffer.read(4)
    if len(head) < 4:
        return None
    (n,) = struct.unpack(">I", head)
    return json.loads(sys.stdin.buffer.read(n).decode("utf-8"))


def events_b64(triples):
    return base64.b64encode(b"".join(struct.pack("<iii", *t) for t in triples)).decode("ascii")


def main():
    exit_on = os.environ.get("AUV1_STUB_EXIT_ON")
    while True:
        req = read()
        if req is None:
            return
        op, rid = req.get("op"), req.get("request")
        if op == exit_on:
            sys.stderr.write("stub: exiting on request\n")
            sys.exit(3)
        if op == "status":
            send({"type": "status", "request": rid, "available": True, "device": "cpu", "model_revision": "stub-1", "has_phase_l": True, "has_phase_r": True})
        elif op == "songs":
            with open(req["audio_path"], "rb") as f:
                size = len(f.read())
            send({"type": "progress", "request": rid, "progress": 0.5})
            send({"type": "song", "request": rid, "song": req["audio_sha256"], "beats": size, "features": "ready"})
        elif op in ("generate", "regenerate"):
            if not 4 <= req["keys"] <= 10:
                send({"type": "error", "request": rid, "error": f"keys {req['keys']} not supported"})
                continue
            ref = req.get("ref")
            if ref is not None:
                m = re.search(r"^CircleSize:\s*(\d+)", ref["osu_text"], re.M)
                ref_keys = int(m.group(1)) if m else -1
                if ref_keys != req["keys"]:
                    send({"type": "error", "request": rid, "error": f"ref has {ref_keys} keys but the target has {req['keys']}"})
                    continue
            lo, hi = req.get("range_ms") or [0, 4000]
            ctx = base64.b64decode(req.get("context") or "")
            for k in range(req["candidates"]):
                t = int(lo) + 125 * k
                send({"type": "candidate", "request": rid, "k": k, "seed": req["seed"] + k, "score": 1 - k / 10, "warnings": [f"ctx {len(ctx) // 12}"], "events": events_b64([(t, k % req["keys"], -1), (t + 250, 0, t + 500)])})
            done = {"type": "done", "request": rid, "done": True, "ms": 7}
            if ref is not None:
                start, end = ref.get("bar_range", [0, 16])
                done.update(ref_applied=True, ref_strength=ref.get("strength", 1.0), ref_dropped_bars=max(0, end - start - 8), ref_style=[0.1, 0.2, 0.3, 0.4, 0.5])
            else:
                done["ref_applied"] = False
            send(done)
        elif op == "hang":
            continue
        elif op == "cancel":
            send({"type": "cancelled", "request": rid, "target_request": req["target_request"], "cancelled": True})
        else:
            send({"type": "error", "request": rid, "error": f"unknown op {op}"})


main()
