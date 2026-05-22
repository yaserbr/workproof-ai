"""
Persistent stdin/stdout JSON-lines worker for policy assistant chat.

Stdout is reserved for JSON lines only.
Diagnostics are written to stderr.
"""

from __future__ import annotations

import contextlib
import io
import json
import sys
import time
from typing import Any, Dict, Optional, Tuple

IMPORT_TIMER_START = time.perf_counter()

from app import (  # pylint: disable=import-error
    FALLBACK_MESSAGE,
    ask_policy_assistant,
    ensure_knowledge_base,
    get_api_key,
    get_embeddings,
    get_llm,
)

IMPORT_TIMER_MS = (time.perf_counter() - IMPORT_TIMER_START) * 1000
print(
    f"[policy_worker] imports completed durationMs={IMPORT_TIMER_MS:.2f}",
    file=sys.stderr,
)


def emit_json(payload: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def run_quietly(callable_obj, *args, **kwargs):
    """Capture assistant stdout noise and forward it to stderr."""
    captured = io.StringIO()
    with contextlib.redirect_stdout(captured):
        result = callable_obj(*args, **kwargs)

    logs = captured.getvalue().strip()
    if logs:
        print(logs, file=sys.stderr)

    return result


def clean_error_message(error: Exception) -> str:
    text = str(error).strip()
    if not text:
        return "Policy Assistant failed to process this request."
    return text


def boot_runtime() -> Tuple[Any, Any]:
    started = time.perf_counter()
    api_key = get_api_key()
    embeddings = get_embeddings(api_key)
    llm = get_llm(api_key)
    vector_store = run_quietly(ensure_knowledge_base, embeddings)
    elapsed_ms = (time.perf_counter() - started) * 1000
    print(
        f"[policy_worker] runtime boot durationMs={elapsed_ms:.2f}",
        file=sys.stderr,
    )
    return vector_store, llm


def process_chat_request(
    request_id: str, question: str, vector_store: Any, llm: Any
) -> Dict[str, Any]:
    started = time.perf_counter()
    answer, sources = run_quietly(
        ask_policy_assistant,
        question=question,
        vector_store=vector_store,
        llm=llm,
    )
    elapsed_ms = (time.perf_counter() - started) * 1000
    print(
        f"[policy_worker] chat durationMs={elapsed_ms:.2f} id={request_id}",
        file=sys.stderr,
    )
    return {
        "id": request_id,
        "ok": True,
        "answer": answer,
        "sources": sources,
        "fallback": answer == FALLBACK_MESSAGE,
    }


def parse_request(line: str) -> Optional[Dict[str, Any]]:
    stripped = line.strip()
    if not stripped:
        return None
    payload = json.loads(stripped)
    if not isinstance(payload, dict):
        raise ValueError("Request payload must be an object.")
    return payload


def main() -> int:
    print("[policy_worker] main entry", file=sys.stderr)

    try:
        vector_store, llm = boot_runtime()
    except Exception as exc:  # pylint: disable=broad-except
        emit_json(
            {
                "type": "ready",
                "ok": False,
                "error": clean_error_message(exc),
            }
        )
        return 1

    emit_json({"type": "ready", "ok": True})

    for raw_line in sys.stdin:
        try:
            payload = parse_request(raw_line)
            if payload is None:
                continue

            request_id = str(payload.get("id", "")).strip()
            command = str(payload.get("command", "")).strip().lower()

            if not request_id:
                emit_json(
                    {
                        "id": "",
                        "ok": False,
                        "error": "Request id is required.",
                    }
                )
                continue

            if command != "chat":
                emit_json(
                    {
                        "id": request_id,
                        "ok": False,
                        "error": "Unsupported command.",
                    }
                )
                continue

            question = str(payload.get("question", "")).strip()
            if not question:
                emit_json(
                    {
                        "id": request_id,
                        "ok": False,
                        "error": "Question is required.",
                    }
                )
                continue

            response = process_chat_request(
                request_id=request_id,
                question=question,
                vector_store=vector_store,
                llm=llm,
            )
            emit_json(response)
        except Exception as exc:  # pylint: disable=broad-except
            request_id = ""
            try:
                raw_payload = json.loads(raw_line)
                if isinstance(raw_payload, dict):
                    request_id = str(raw_payload.get("id", "")).strip()
            except Exception:  # pylint: disable=broad-except
                pass

            emit_json(
                {
                    "id": request_id,
                    "ok": False,
                    "error": clean_error_message(exc),
                }
            )
            print(f"[policy_worker] request failed: {exc}", file=sys.stderr)

    print("[policy_worker] stdin closed; shutting down", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
