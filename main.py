"""Python sandbox entrypoint for predicted-stocks-week-01.

The trading strategy itself lives in the Node bot (see main.ts and
node/bot.mjs). In the sandbox this entrypoint has one narrow job: take
the bind receipt that was placed beside the bot and reproduce it,
unchanged, in the output directory the grader reads.

No network access and no secrets are needed for that copy, so this file
uses only the standard library and never rewrites the receipt bytes.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path

RECEIPT_NAME = "PREDICTED.json"


def _directory_from_env(name: str, fallback: str) -> Path:
    """Return the configured directory, ignoring blank overrides."""
    configured = os.environ.get(name, "").strip()
    return Path(configured or fallback).expanduser()


def _checked_receipt(source: Path) -> bytes:
    """Read the receipt and reject empty or malformed JSON early.

    The bytes themselves are returned untouched: validation only decides
    whether the copy may proceed, it never re-serializes the document,
    so formatting and field order survive exactly as issued.
    """
    receipt = source.read_bytes()
    if not receipt.strip():
        raise ValueError(f"{source} is empty")
    try:
        document = json.loads(receipt)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"{source} is not valid JSON: {exc}") from exc
    if not isinstance(document, dict):
        raise ValueError(f"{source} must contain a JSON object")
    return receipt


def copy_receipt(bot_dir: Path, output_dir: Path) -> Path:
    """Copy the receipt byte-for-byte and return its destination.

    The copy lands through a temporary file in the output directory and
    an atomic rename, so a crash mid-write can never leave the grader a
    truncated receipt. The staged bytes are hashed before the rename;
    a mismatch aborts instead of publishing a corrupt copy.
    """
    source = bot_dir / RECEIPT_NAME
    destination = output_dir / RECEIPT_NAME
    receipt = _checked_receipt(source)

    output_dir.mkdir(parents=True, exist_ok=True)
    staged: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=output_dir, prefix=".predicted-", suffix=".tmp", delete=False
        ) as handle:
            staged = Path(handle.name)
            handle.write(receipt)
            handle.flush()
            os.fsync(handle.fileno())

        if hashlib.sha256(staged.read_bytes()).digest() != hashlib.sha256(receipt).digest():
            raise OSError(f"staged copy of {RECEIPT_NAME} failed its hash check")

        os.replace(staged, destination)
        staged = None
    finally:
        if staged is not None:
            staged.unlink(missing_ok=True)
    return destination


def main() -> int:
    bot_dir = _directory_from_env("MAKEFUN_BOT_DIR", "/bot")
    output_dir = _directory_from_env("MAKEFUN_OUTPUT_DIR", "/output")

    try:
        copy_receipt(bot_dir, output_dir)
    except (OSError, ValueError) as exc:
        print(f"could not copy {RECEIPT_NAME}: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
