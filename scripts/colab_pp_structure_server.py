#!/usr/bin/env python3
"""Colab & Remote GPU launcher for FieldNotes PP-StructureV3 service (Channel B).

Starts `services/pp-structure/app.py` via uvicorn with GPU acceleration enabled,
enforces a cryptographically random runtime Bearer token (`PP_STRUCTURE_V3_TOKEN`),
optionally opens a Cloudflare Quick Tunnel (`cloudflared`) or `ngrok` tunnel, and
prints copy-pasteable environment variables for connecting local FieldNotes Studio.

Pure helper functions use ONLY Python standard library modules for deterministic
unit testing without external dependencies or hardcoded secrets.
"""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import queue
import re
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import time
from typing import List, Mapping, Optional, Sequence
import urllib.error
import urllib.request


DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8080
DEFAULT_TUNNEL = "cloudflared"
TUNNEL_CHOICES = ("cloudflared", "ngrok", "none")

_CLOUDFLARED_TRY_URL_RE = re.compile(
    r"https://(?!api\.trycloudflare\.com\b)[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.trycloudflare\.com"
)
_NGROK_PUBLIC_URL_RE = re.compile(
    r"https://[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.(?:ngrok-free\.app|ngrok-free\.dev|ngrok\.app|ngrok\.io)"
)


def default_app_dir() -> Path:
    """Resolves `services/pp-structure` relative to this repository."""
    repo_root = Path(__file__).resolve().parents[1]
    return repo_root / "services" / "pp-structure"


def resolve_runtime_token(env: Optional[Mapping[str, str]] = None) -> str:
    """Returns configured PP_STRUCTURE_V3_TOKEN or generates a strong random URL-safe token."""
    env_map: Mapping[str, str] = os.environ if env is None else env
    configured = (
        env_map.get("PP_STRUCTURE_V3_TOKEN")
        or env_map.get("FIELDNOTES_PP_STRUCTURE_TOKEN")
        or ""
    ).strip()
    if configured:
        return configured
    return secrets.token_urlsafe(32)


def extract_cloudflared_url(log_text: str) -> Optional[str]:
    """Extracts the public `https://<id>.trycloudflare.com` quick tunnel URL from cloudflared output."""
    if not log_text:
        return None
    match = _CLOUDFLARED_TRY_URL_RE.search(log_text)
    return match.group(0) if match else None


def extract_ngrok_url(log_text: str) -> Optional[str]:
    """Extracts an HTTPS ngrok tunnel URL from ngrok stdout logs."""
    if not log_text:
        return None
    match = _NGROK_PUBLIC_URL_RE.search(log_text)
    return match.group(0) if match else None


def build_uvicorn_command(
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    app_dir: Optional[str] = None,
    python_executable: Optional[str] = None,
) -> List[str]:
    """Builds the `python -m uvicorn app:app` argv list (`shell=False` safe)."""
    py_exec = python_executable or sys.executable or "python3"
    resolved_dir = str(Path(app_dir).resolve()) if app_dir else str(default_app_dir())
    return [
        py_exec,
        "-m",
        "uvicorn",
        "app:app",
        "--app-dir",
        resolved_dir,
        "--host",
        str(host),
        "--port",
        str(int(port)),
    ]


def format_client_env_instructions(public_url: str, runtime_token: str) -> str:
    """Formats copy-pasteable shell environment setup & curl health check for local FieldNotes Studio."""
    clean_url = public_url.strip().rstrip("/")
    clean_tok = runtime_token.strip()
    lines = [
        "# ============================================================================",
        "# FieldNotes Studio — Remote / Colab GPU PP-StructureV3 Connection Setup",
        "# Copy and paste these exports into your local terminal before `npm run dev`:",
        "# ============================================================================",
        f'export FIELDNOTES_PP_STRUCTURE_URL="{clean_url}"',
        f'export PP_STRUCTURE_V3_TOKEN="{clean_tok}"',
        'export FIELDNOTES_PARSER_ACCELERATOR="pp_structure_remote"',
        "",
        "# Verify authenticated remote GPU /health telemetry:",
        'curl -fsS -H "Authorization: Bearer $PP_STRUCTURE_V3_TOKEN" "$FIELDNOTES_PP_STRUCTURE_URL/health"',
    ]
    return "\n".join(lines)


def _find_cloudflared_binary() -> Optional[str]:
    found = shutil.which("cloudflared")
    if found:
        return found
    for candidate in ("/usr/local/bin/cloudflared", "./cloudflared"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def _wait_for_local_health(host: str, port: int, token: str, timeout_sec: float = 90.0) -> bool:
    probe_host = "127.0.0.1" if host in ("0.0.0.0", "::") else host
    url = f"http://{probe_host}:{port}/health"
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        req = urllib.request.Request(
            url,
            headers={"Authorization": f"Bearer {token}"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=3.0) as resp:
                if resp.status == 200:
                    return True
        except (urllib.error.URLError, TimeoutError, OSError):
            time.sleep(0.5)
    return False


def _start_cloudflared_tunnel(local_url: str, timeout_sec: float = 45.0) -> tuple[subprocess.Popen[str], str]:
    binary = _find_cloudflared_binary()
    if not binary:
        raise RuntimeError(
            "cloudflared binary not found on PATH. Install cloudflared or pass `--tunnel none` / `--tunnel ngrok`."
        )

    proc = subprocess.Popen(
        [binary, "tunnel", "--no-autoupdate", "--url", local_url],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )

    line_queue: queue.Queue[str] = queue.Queue()

    def _reader() -> None:
        assert proc.stdout is not None
        for ln in proc.stdout:
            line_queue.put(ln)

    reader_thread = threading.Thread(target=_reader, daemon=True)
    reader_thread.start()

    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"cloudflared exited prematurely with code {proc.returncode}.")
        try:
            line = line_queue.get(timeout=0.5)
        except queue.Empty:
            continue
        url = extract_cloudflared_url(line)
        if url:
            return proc, url

    proc.terminate()
    raise RuntimeError("Timed out waiting for cloudflared quick tunnel URL.")


def _start_ngrok_tunnel(local_url: str, port: int, env: Mapping[str, str], timeout_sec: float = 30.0) -> tuple[Optional[subprocess.Popen[str]], str]:
    authtoken = (env.get("NGROK_AUTHTOKEN") or "").strip()
    if not authtoken:
        raise RuntimeError(
            "NGROK_AUTHTOKEN environment variable is required for `--tunnel ngrok` "
            "(never hardcode tokens; prefer `--tunnel cloudflared` for zero-account quick tunnels)."
        )

    try:
        from pyngrok import ngrok  # type: ignore[import-not-found]

        ngrok.set_auth_token(authtoken)
        tunnel = ngrok.connect(addr=str(port), proto="http", bind_tls=True)
        return None, str(tunnel.public_url)
    except ImportError:
        pass

    ngrok_bin = shutil.which("ngrok")
    if not ngrok_bin:
        raise RuntimeError(
            "Neither `pyngrok` package nor `ngrok` CLI binary was found. Install one or use `--tunnel cloudflared`."
        )

    child_env = dict(env)
    child_env["NGROK_AUTHTOKEN"] = authtoken
    proc = subprocess.Popen(
        [ngrok_bin, "http", local_url, "--log=stdout"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
        env=child_env,
    )

    line_queue: queue.Queue[str] = queue.Queue()

    def _reader() -> None:
        assert proc.stdout is not None
        for ln in proc.stdout:
            line_queue.put(ln)

    threading.Thread(target=_reader, daemon=True).start()

    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"ngrok exited prematurely with code {proc.returncode}.")
        try:
            line = line_queue.get(timeout=0.5)
        except queue.Empty:
            continue
        url = extract_ngrok_url(line)
        if url:
            return proc, url

    proc.terminate()
    raise RuntimeError("Timed out waiting for ngrok public HTTPS URL.")


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Launch FieldNotes GPU PP-StructureV3 server with Bearer auth and optional tunnel."
    )
    parser.add_argument(
        "--host",
        default=DEFAULT_HOST,
        help=f"Bind host for uvicorn (default: {DEFAULT_HOST}).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"Bind port for uvicorn (default: {DEFAULT_PORT}).",
    )
    parser.add_argument(
        "--tunnel",
        choices=TUNNEL_CHOICES,
        default=DEFAULT_TUNNEL,
        help=f"Public tunnel mode (default: {DEFAULT_TUNNEL}).",
    )
    parser.add_argument(
        "--device",
        default=None,
        help="Override PP_STRUCTURE_DEVICE (defaults to existing env or 'gpu').",
    )
    parser.add_argument(
        "--app-dir",
        default=None,
        help="Path to services/pp-structure directory containing app.py.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate configuration and print planned command & client exports without spawning processes.",
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    app_dir = Path(args.app_dir).resolve() if args.app_dir else default_app_dir()
    app_file = app_dir / "app.py"
    if not app_file.is_file():
        print(f"ERROR: Could not locate PP-StructureV3 service at {app_file}", file=sys.stderr)
        return 1

    child_env = dict(os.environ)
    effective_device = (args.device or child_env.get("PP_STRUCTURE_DEVICE") or "gpu").strip() or "gpu"
    token_was_preconfigured = bool(
        (child_env.get("PP_STRUCTURE_V3_TOKEN") or child_env.get("FIELDNOTES_PP_STRUCTURE_TOKEN") or "").strip()
    )
    runtime_token = resolve_runtime_token(child_env)

    child_env["PP_STRUCTURE_DEVICE"] = effective_device
    child_env["PP_STRUCTURE_V3_TOKEN"] = runtime_token
    child_env.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")

    uvicorn_cmd = build_uvicorn_command(
        host=args.host,
        port=args.port,
        app_dir=str(app_dir),
    )
    local_url = f"http://{'127.0.0.1' if args.host in ('0.0.0.0', '::') else args.host}:{args.port}"

    if args.dry_run:
        preview_url = (
            "https://example-quick-tunnel.trycloudflare.com"
            if args.tunnel == "cloudflared"
            else ("https://example-tunnel.ngrok-free.app" if args.tunnel == "ngrok" else local_url)
        )
        token_origin = "preconfigured_env" if token_was_preconfigured else "generated_ephemeral"
        print(f"[dry-run] PP_STRUCTURE_DEVICE={effective_device}")
        print(f"[dry-run] token_source={token_origin} (Bearer auth enabled)")
        print(f"[dry-run] tunnel={args.tunnel}")
        print(f"[dry-run] uvicorn_cmd={' '.join(uvicorn_cmd)}")
        print()
        print(format_client_env_instructions(preview_url, runtime_token))
        return 0

    uvicorn_proc: Optional[subprocess.Popen[bytes]] = None
    tunnel_proc: Optional[subprocess.Popen[str]] = None

    def _cleanup(*_sig_args: object) -> None:
        if tunnel_proc is not None and tunnel_proc.poll() is None:
            tunnel_proc.terminate()
        if uvicorn_proc is not None and uvicorn_proc.poll() is None:
            uvicorn_proc.terminate()

    signal.signal(signal.SIGINT, lambda s, f: (_cleanup(), sys.exit(0)))
    signal.signal(signal.SIGTERM, lambda s, f: (_cleanup(), sys.exit(0)))

    try:
        print(f"Starting FieldNotes PP-StructureV3 server on {local_url} (PP_STRUCTURE_DEVICE={effective_device})...")
        uvicorn_proc = subprocess.Popen(uvicorn_cmd, env=child_env)

        if not _wait_for_local_health(args.host, args.port, runtime_token, timeout_sec=90.0):
            raise RuntimeError(f"PP-StructureV3 server on {local_url}/health did not become ready within 90s.")

        if args.tunnel == "cloudflared":
            print("Opening Cloudflare Quick Tunnel (cloudflared)...")
            tunnel_proc, public_url = _start_cloudflared_tunnel(local_url)
        elif args.tunnel == "ngrok":
            print("Opening authenticated ngrok HTTPS tunnel...")
            tunnel_proc, public_url = _start_ngrok_tunnel(local_url, args.port, child_env)
        else:
            public_url = local_url

        print()
        print(format_client_env_instructions(public_url, runtime_token))
        print()
        print("Server is live. Press Ctrl+C to stop.")

        return uvicorn_proc.wait()
    finally:
        _cleanup()


if __name__ == "__main__":
    raise SystemExit(main())
