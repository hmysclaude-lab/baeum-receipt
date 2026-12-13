#!/usr/bin/env python3
"""Run the GPT Image 2 Codex-OAuth bridge (gptimage2_codex.py) unchanged, with one optional override.

The bridge hard-codes or auto-detects the chat model that hosts the image tool (HOST_MODEL).
ChatGPT-account Codex occasionally retires chat model names, and a retired name fails with
HTTP 400 model_not_found before any image is generated. This wrapper loads the bridge by path
and, when a host model is provided, overrides HOST_MODEL in memory without modifying the bridge.

    run_bridge.py <path/to/gptimage2_codex.py> <host-model or ""> [bridge arguments...]

Standard library only. Emits the exact JSON stdout/stderr of gptimage2_codex.py.
"""
import importlib.util
import json
import re
import sys


def main() -> None:
    if len(sys.argv) < 3:
        print(
            json.dumps({"ok": False, "error": "usage: run_bridge.py <bridge.py> <host-model> [args...]"}),
            file=sys.stderr,
        )
        raise SystemExit(2)
    bridge_path, host_model = sys.argv[1], sys.argv[2]
    if host_model and not re.fullmatch(r"[A-Za-z0-9._-]{1,60}", host_model):
        print(json.dumps({"ok": False, "error": "invalid host model name"}), file=sys.stderr)
        raise SystemExit(2)
    try:
        spec = importlib.util.spec_from_file_location("gptimage2_codex_bridge", bridge_path)
        if spec is None or spec.loader is None:
            raise RuntimeError("invalid module spec")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    except Exception as exc:  # noqa: BLE001
        print(
            json.dumps({"ok": False, "error": f"could not load image bridge: {type(exc).__name__}"}),
            file=sys.stderr,
        )
        raise SystemExit(1)
    if host_model and hasattr(module, "HOST_MODEL"):
        module.HOST_MODEL = host_model
    sys.argv = [bridge_path] + sys.argv[3:]
    module.main()


if __name__ == "__main__":
    main()
