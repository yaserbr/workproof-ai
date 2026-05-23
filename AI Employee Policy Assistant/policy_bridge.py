"""
Bridge CLI for integrating the policy assistant with external callers.

Commands:
  - chat: answer one policy question and return JSON
  - rebuild-index: ensure the local FAISS index is up to date and return JSON
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import sys
import time
from typing import Any, Dict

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
    f"[policy_bridge] imports completed durationMs={IMPORT_TIMER_MS:.2f}",
    file=sys.stderr,
)


def run_quietly(callable_obj, *args, **kwargs):
    """Capture stdout from assistant internals and forward it to stderr."""
    captured = io.StringIO()
    with contextlib.redirect_stdout(captured):
        result = callable_obj(*args, **kwargs)

    logs = captured.getvalue().strip()
    if logs:
        print(logs, file=sys.stderr)

    return result


def boot_runtime():
    """Initialize OpenAI clients and load/rebuild vector store as needed."""
    runtime_start = time.perf_counter()
    api_key = get_api_key()
    embeddings = get_embeddings(api_key)
    llm = get_llm(api_key)
    vector_store = run_quietly(ensure_knowledge_base, embeddings)
    runtime_ms = (time.perf_counter() - runtime_start) * 1000
    print(
        f"[policy_bridge] knowledge_base_load durationMs={runtime_ms:.2f}",
        file=sys.stderr,
    )
    return vector_store, llm


def run_chat(question: str) -> Dict[str, Any]:
    chat_start = time.perf_counter()
    vector_store, llm = boot_runtime()

    retrieval_duration_ms = 0.0
    llm_duration_ms = 0.0

    vector_store_class = type(vector_store)
    llm_class = type(llm)

    original_similarity_search = getattr(vector_store_class, "similarity_search", None)
    original_invoke = getattr(llm_class, "invoke", None)

    patched_similarity = False
    patched_invoke = False

    def timed_similarity_search(self, *args, **kwargs):
        nonlocal retrieval_duration_ms
        started = time.perf_counter()
        result = original_similarity_search(self, *args, **kwargs)
        retrieval_duration_ms = (time.perf_counter() - started) * 1000
        print(
            f"[policy_bridge] retrieval durationMs={retrieval_duration_ms:.2f}",
            file=sys.stderr,
        )
        return result

    def timed_invoke(self, *args, **kwargs):
        nonlocal llm_duration_ms
        started = time.perf_counter()
        result = original_invoke(self, *args, **kwargs)
        llm_duration_ms = (time.perf_counter() - started) * 1000
        print(
            f"[policy_bridge] llm_call durationMs={llm_duration_ms:.2f}",
            file=sys.stderr,
        )
        return result

    try:
        if callable(original_similarity_search):
            try:
                setattr(vector_store_class, "similarity_search", timed_similarity_search)
                patched_similarity = True
            except Exception as exc:  # pylint: disable=broad-except
                print(
                    f"[policy_bridge] retrieval instrumentation skipped: {exc}",
                    file=sys.stderr,
                )

        if callable(original_invoke):
            try:
                setattr(llm_class, "invoke", timed_invoke)
                patched_invoke = True
            except Exception as exc:  # pylint: disable=broad-except
                print(
                    f"[policy_bridge] llm instrumentation skipped: {exc}",
                    file=sys.stderr,
                )

        answer, sources = run_quietly(
            ask_policy_assistant,
            question=question,
            vector_store=vector_store,
            llm=llm,
        )
    finally:
        if patched_similarity and callable(original_similarity_search):
            setattr(vector_store_class, "similarity_search", original_similarity_search)

        if patched_invoke and callable(original_invoke):
            setattr(llm_class, "invoke", original_invoke)

    total_chat_ms = (time.perf_counter() - chat_start) * 1000
    print(
        (
            f"[policy_bridge] chat_total durationMs={total_chat_ms:.2f} "
            f"retrievalMs={retrieval_duration_ms:.2f} llmMs={llm_duration_ms:.2f}"
        ),
        file=sys.stderr,
    )

    return {
        "ok": True,
        "answer": answer,
        "sources": sources,
        "fallback": answer == FALLBACK_MESSAGE,
    }


def run_rebuild_index() -> Dict[str, Any]:
    # ensure_knowledge_base() is called during boot; it rebuilds only when needed.
    boot_runtime()
    return {
        "ok": True,
        "success": True,
        "message": "Knowledge base is ready.",
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Policy assistant bridge CLI.")
    subparsers = parser.add_subparsers(dest="command", required=True)

    chat_parser = subparsers.add_parser("chat", help="Answer one question.")
    chat_parser.add_argument("--question", required=True, help="Employee question text.")

    subparsers.add_parser(
        "rebuild-index",
        help="Ensure FAISS index is up to date.",
    )

    return parser.parse_args()


def emit(payload: Dict[str, Any], exit_code: int) -> int:
    print(json.dumps(payload, ensure_ascii=True))
    return exit_code


def main() -> int:
    main_start = time.perf_counter()
    print("[policy_bridge] main entry", file=sys.stderr)
    args = parse_args()
    print(f"[policy_bridge] command={args.command}", file=sys.stderr)

    try:
        if args.command == "chat":
            question = (args.question or "").strip()
            if not question:
                return emit({"ok": False, "error": "Question is required."}, 2)
            result = emit(run_chat(question), 0)
            total_main_ms = (time.perf_counter() - main_start) * 1000
            print(
                f"[policy_bridge] main total durationMs={total_main_ms:.2f}",
                file=sys.stderr,
            )
            return result

        if args.command == "rebuild-index":
            result = emit(run_rebuild_index(), 0)
            total_main_ms = (time.perf_counter() - main_start) * 1000
            print(
                f"[policy_bridge] main total durationMs={total_main_ms:.2f}",
                file=sys.stderr,
            )
            return result

        return emit({"ok": False, "error": "Unknown command."}, 2)
    except Exception as exc:  # pylint: disable=broad-except
        return emit(
            {
                "ok": False,
                "error": str(exc) or "Policy assistant command failed.",
            },
            1,
        )


if __name__ == "__main__":
    raise SystemExit(main())
