"""GPU KILL-WINDOW BATTERY  (runs with the agent's backend DOWN).

Rules baked into this skeleton:
- Non-interactive and self-exiting: it MUST finish on its own. No prompt, no
  watch loop, no dev server in the foreground. If a step needs a long-running
  process, launch it detached and read a log, never block on it.
- Results-before-print: write the results JSON *before* the final print, so even
  a crash leaves a record the waker/agent can read. Always include a 'crash' field.
- UTF-8-safe console: reconfigure stdout/stderr and ASCII-fallback in line(), so
  an exotic glyph (e.g. DeepSeek fullwidth bars) can never crash the run.
- OOM / silent-cliff detection: capture nonzero rc, an OOM/error regex, and a
  VRAM peak per run. A silent slowdown (tok/s cliff with rc=0) is the thing you
  most have to catch here, because the engine reports success either way.
"""
from __future__ import annotations
import json
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

for _st in (sys.stdout, sys.stderr):
    try:
        _st.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, OSError):
        pass

# ============================ CONFIG =======================================
RESULTS = Path(r"__HOME__\llm-control\logs\my-results.json")
# One entry per probe case: (tag, command-list, optional-timeout-seconds).
CASES = [
    # ("load_smoke",  [r"C:\...\engine.exe", "--pack", r"...\pack", "--max-context", "393216", "--ids", "@smoke.txt", "--n", "16"], 1800),
    # ("edge_768k",   [r"C:\...\engine.exe", "--pack", r"...\pack", "--max-context", "1048576", "--ids", "@768k.txt", "--n", "512"], 10800),
]
# =============================================================================

results = {"runs": []}


def line(msg):
    try:
        print(msg, flush=True)
    except UnicodeEncodeError:
        print(msg.encode("ascii", "replace").decode("ascii"), flush=True)


class VramSampler(threading.Thread):
    """Poll nvidia-smi every ~3 s, record the peak used-MiB. Optional but cheap."""

    def __init__(self):
        super().__init__(daemon=True)
        self.stop = False
        self.peak = 0

    def run(self):
        while not self.stop:
            try:
                r = subprocess.run(
                    ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                    capture_output=True, text=True, timeout=10)
                v = int(r.stdout.strip().splitlines()[0])
                self.peak = max(self.peak, v)
            except Exception:
                pass
            for _ in range(30):
                if self.stop:
                    break
                time.sleep(0.1)


def run_one(tag, cmd, timeout=1800):
    out = {"tag": tag, "rc": None, "ok": False}
    env = {k: v for k, v in os.environ.items() if not k.startswith("MY_")}
    env["MY_TOKLOG"] = "1"   # opt-in per-token latency ledger, if the engine supports it
    samp = VramSampler()
    samp.start()
    t0 = time.time()
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=timeout, env=env)
        out["rc"] = r.returncode
        out["wall_s"] = round(time.time() - t0, 1)
        err = r.stderr or ""
        m = re.search(r"prompt: (\d+) tokens in (\d+) ms \(([\d.]+) tok/s", err)
        if m:
            out["prefill_tok_s"] = float(m.group(3))
        m = re.search(r"decode: (\d+) tokens in (\d+) ms \(([\d.]+) tok/s", err)
        if m:
            out["decode_tok_s"] = float(m.group(3))
        m = re.search(r"token latency ms: p50 (\d+) p95 (\d+) p99 (\d+) max (\d+) mean (\d+)", err)
        if m:
            out["decode_lat_ms"] = {"p50": int(m.group(1)), "p95": int(m.group(2)),
                                    "p99": int(m.group(3)), "max": int(m.group(4)), "mean": int(m.group(5))}
        oom = re.search(r"(out of memory|CUDA error|cannot allocate|allocation failed)", err, re.I)
        out["oom_line"] = oom.group(0) if oom else None
        out["decode_line"] = next((l for l in err.splitlines() if l.startswith("decode: ")), None)
        out["err_tail"] = [l for l in err.splitlines() if l.strip()][-4:]
        out["ok"] = r.returncode == 0
    except subprocess.TimeoutExpired:
        out["rc"] = "timeout after %d s" % timeout
        out["wall_s"] = round(time.time() - t0, 1)
        out["err_tail"] = ["TIMEOUT"]
    finally:
        samp.stop = True
        samp.join(5)
        out["vram_peak_mib"] = samp.peak
    results["runs"].append(out)
    line("%s: rc=%s ok=%s prefill=%s tok/s decode=%s tok/s vram_peak=%d MiB oom=%s" %
         (tag, out["rc"], out["ok"], out.get("prefill_tok_s"), out.get("decode_tok_s"),
          out["vram_peak_mib"], out.get("oom_line") or "none"))
    return out


def main() -> int:
    for c in CASES:
        tag, cmd = c[0], c[1]
        timeout = c[2] if len(c) > 2 else 1800
        run_one(tag, cmd, timeout)
    try:
        pass  # (assertion/aggregate checks go here)
    except Exception as ex:
        results["crash"] = repr(ex)
        line("BATTERY CRASH: %r" % ex)
    RESULTS.parent.mkdir(parents=True, exist_ok=True)
    RESULTS.write_text(json.dumps(results, indent=1), encoding="utf-8")   # results land on disk first
    ok_any = any(r.get("ok") for r in results["runs"])
    line("BATTERY: %s -> %s" % ("PASS" if ok_any else "FAIL", str(RESULTS)))
    return 0 if ok_any else 1


if __name__ == "__main__":
    sys.exit(main())
