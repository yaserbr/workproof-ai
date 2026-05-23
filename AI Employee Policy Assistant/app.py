"""
CLI chatbot for company policy Q&A using LangChain + FAISS + OpenAI.

Run:
    python app.py
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple

from dotenv import load_dotenv
from langchain_community.document_loaders import Docx2txtLoader, PyPDFLoader, TextLoader
from langchain_community.vectorstores import FAISS
from langchain_core.documents import Document
from langchain_core.messages import HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI, OpenAIEmbeddings
from langchain_text_splitters import RecursiveCharacterTextSplitter

CHAT_MODEL = "gpt-4o-mini"
EMBEDDING_MODEL = "text-embedding-3-small"
FALLBACK_MESSAGE = (
    "I could not find this information in the company policy documents."
)

POLICIES_DIR = Path("company_policies")
INDEX_DIR = Path("faiss_index")
INDEX_FAISS_FILE = INDEX_DIR / "index.faiss"
INDEX_PKL_FILE = INDEX_DIR / "index.pkl"
MANIFEST_FILE = INDEX_DIR / "manifest.json"

SUPPORTED_EXTENSIONS = {".pdf", ".txt", ".docx"}
CHUNK_SIZE = 1000
CHUNK_OVERLAP = 150
TOP_K = 4


def get_api_key() -> str:
    """Read OpenAI API key from environment."""
    api_key = os.getenv("OPENAI_API_KEY", "").strip()
    if not api_key:
        raise ValueError("OPENAI_API_KEY is missing. Add it to your .env file first.")
    return api_key


def get_embeddings(api_key: str) -> OpenAIEmbeddings:
    """Create OpenAI embeddings client."""
    return OpenAIEmbeddings(model=EMBEDDING_MODEL, api_key=api_key)


def get_llm(api_key: str) -> ChatOpenAI:
    """Create OpenAI chat model."""
    return ChatOpenAI(model=CHAT_MODEL, temperature=0, api_key=api_key)


def list_policy_files(policies_dir: Path) -> List[Path]:
    """Collect all supported policy files recursively."""
    if not policies_dir.exists():
        return []

    files = [
        path
        for path in policies_dir.rglob("*")
        if path.is_file() and path.suffix.lower() in SUPPORTED_EXTENSIONS
    ]
    return sorted(files, key=lambda p: p.as_posix().lower())


def compute_sha256(path: Path) -> str:
    """Return a SHA-256 hash for a file."""
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest()


def build_manifest(policy_files: Iterable[Path]) -> Dict[str, object]:
    """Build the current fingerprint for policy files and ingest settings."""
    files_payload: List[Dict[str, object]] = []
    for path in policy_files:
        stat = path.stat()
        relative_path = path.relative_to(POLICIES_DIR).as_posix()
        files_payload.append(
            {
                "path": relative_path,
                "size": stat.st_size,
                "mtime_ns": stat.st_mtime_ns,
                "sha256": compute_sha256(path),
            }
        )

    return {
        "schema_version": 1,
        "embedding_model": EMBEDDING_MODEL,
        "chunk_size": CHUNK_SIZE,
        "chunk_overlap": CHUNK_OVERLAP,
        "files": files_payload,
    }


def load_manifest(path: Path) -> Optional[Dict[str, object]]:
    """Load saved manifest JSON if available."""
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def save_manifest(path: Path, payload: Dict[str, object]) -> None:
    """Persist manifest JSON to disk."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=True), encoding="utf-8")


def index_exists() -> bool:
    """Check whether FAISS index files exist."""
    return INDEX_FAISS_FILE.exists() and INDEX_PKL_FILE.exists()


def should_rebuild(
    current_manifest: Dict[str, object],
    saved_manifest: Optional[Dict[str, object]],
    policy_files: List[Path],
) -> bool:
    """Decide whether the FAISS index should be rebuilt."""
    if not index_exists():
        return True

    if saved_manifest is not None:
        return saved_manifest != current_manifest

    # Legacy mode: if no manifest is present, use file times as a safe fallback.
    latest_policy_mtime = max(path.stat().st_mtime_ns for path in policy_files)
    earliest_index_mtime = min(
        INDEX_FAISS_FILE.stat().st_mtime_ns,
        INDEX_PKL_FILE.stat().st_mtime_ns,
    )
    return latest_policy_mtime > earliest_index_mtime


def load_file(path: Path) -> List[Document]:
    """Load one policy file with the proper loader."""
    suffix = path.suffix.lower()
    if suffix == ".pdf":
        loader = PyPDFLoader(str(path))
    elif suffix == ".txt":
        loader = TextLoader(str(path), encoding="utf-8")
    elif suffix == ".docx":
        loader = Docx2txtLoader(str(path))
    else:
        return []

    docs = loader.load()
    for doc in docs:
        doc.metadata["source"] = str(path)
        doc.metadata["source_file"] = path.name
    return docs


def load_documents(policy_files: Iterable[Path]) -> List[Document]:
    """Load all policy files into one list of documents."""
    all_docs: List[Document] = []
    for file_path in policy_files:
        try:
            all_docs.extend(load_file(file_path))
        except Exception as exc:  # pylint: disable=broad-except
            print(f"Warning: skipped {file_path.name} ({exc})")
    return all_docs


def split_documents(documents: List[Document]) -> List[Document]:
    """Split long documents into chunks for embedding."""
    splitter = RecursiveCharacterTextSplitter(
        chunk_size=CHUNK_SIZE,
        chunk_overlap=CHUNK_OVERLAP,
        separators=["\n\n", "\n", ". ", " ", ""],
    )
    return splitter.split_documents(documents)


def build_and_save_index(policy_files: List[Path], embeddings: OpenAIEmbeddings) -> FAISS:
    """Build FAISS index from policy files and save it locally."""
    documents = load_documents(policy_files)
    if not documents:
        raise RuntimeError(
            "No documents could be loaded from company_policies/. "
            "Check your file formats and contents."
        )

    chunks = split_documents(documents)
    if not chunks:
        raise RuntimeError("No chunks were generated from the loaded documents.")

    vector_store = FAISS.from_documents(chunks, embeddings)
    INDEX_DIR.mkdir(parents=True, exist_ok=True)
    vector_store.save_local(str(INDEX_DIR))
    return vector_store


def load_existing_index(embeddings: OpenAIEmbeddings) -> FAISS:
    """Load an existing local FAISS index."""
    return FAISS.load_local(
        folder_path=str(INDEX_DIR),
        embeddings=embeddings,
        allow_dangerous_deserialization=True,
    )


def ensure_knowledge_base(embeddings: OpenAIEmbeddings) -> FAISS:
    """
    Ensure index is present and up-to-date.
    Rebuild when index is missing or policy files changed.
    """
    policy_files = list_policy_files(POLICIES_DIR)
    if not policy_files:
        POLICIES_DIR.mkdir(parents=True, exist_ok=True)
        raise FileNotFoundError(
            "No supported files found in company_policies/. "
            "Add PDF/TXT/DOCX policy files and run `python app.py` again."
        )

    current_manifest = build_manifest(policy_files)
    saved_manifest = load_manifest(MANIFEST_FILE)
    needs_rebuild = should_rebuild(
        current_manifest=current_manifest,
        saved_manifest=saved_manifest,
        policy_files=policy_files,
    )

    if needs_rebuild:
        print("Building knowledge base...")
        vector_store = build_and_save_index(policy_files=policy_files, embeddings=embeddings)
        save_manifest(MANIFEST_FILE, current_manifest)
        print("Knowledge base ready.")
        return vector_store

    try:
        vector_store = load_existing_index(embeddings)
    except Exception:  # pylint: disable=broad-except
        print("Building knowledge base...")
        vector_store = build_and_save_index(policy_files=policy_files, embeddings=embeddings)
        save_manifest(MANIFEST_FILE, current_manifest)
        print("Knowledge base ready.")
        return vector_store

    if saved_manifest is None:
        save_manifest(MANIFEST_FILE, current_manifest)

    print("Knowledge base loaded.")
    return vector_store


def extract_sources(docs: List[Document]) -> List[str]:
    """Return unique source file names from retrieved chunks."""
    seen = set()
    sources: List[str] = []
    for doc in docs:
        source_name = doc.metadata.get("source_file")
        if not source_name:
            source_path = doc.metadata.get("source", "")
            source_name = Path(source_path).name if source_path else "Unknown source"
        if source_name not in seen:
            seen.add(source_name)
            sources.append(source_name)
    return sources


def build_context(docs: List[Document]) -> str:
    """Create one context string from retrieved chunks."""
    sections = []
    for i, doc in enumerate(docs, start=1):
        source_name = doc.metadata.get("source_file", "Unknown source")
        chunk_text = doc.page_content.strip()
        sections.append(f"[Chunk {i}] Source: {source_name}\n{chunk_text}")
    return "\n\n".join(sections)


def clean_json_text(text: str) -> str:
    """Remove optional markdown code fences around JSON."""
    cleaned = text.strip()
    cleaned = re.sub(r"^```json\s*", "", cleaned)
    cleaned = re.sub(r"^```\s*", "", cleaned)
    cleaned = re.sub(r"\s*```$", "", cleaned)
    return cleaned.strip()


def parse_grounded_flag(value: object) -> bool:
    """Safely parse grounded flag from model JSON."""
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() in {"true", "yes", "1"}
    return False


def normalize_text(text: str) -> str:
    """Normalize text for safer substring comparisons."""
    return re.sub(r"\s+", " ", text).strip().lower()


def generate_grounded_answer(
    question: str, docs: List[Document], llm: ChatOpenAI
) -> str:
    """Answer strictly from retrieved context, otherwise return fallback."""
    if not docs:
        return FALLBACK_MESSAGE

    context = build_context(docs)
    system_prompt = (
        "You are an HR policy assistant.\n"
        "You must answer ONLY using the provided policy context.\n"
        "If the answer is not in the context, do not guess.\n"
        "Return ONLY valid JSON with this exact schema:\n"
        '{\n  "grounded": true/false,\n  "answer": "string",\n'
        '  "evidence": "short direct quote from context"\n}\n'
        f'If not found, set grounded to false and answer to: "{FALLBACK_MESSAGE}"\n'
        "Do not add any extra keys."
    )
    user_prompt = (
        f"Question:\n{question}\n\n"
        f"Policy context:\n{context}\n\n"
        "Return JSON now."
    )

    response = llm.invoke(
        [SystemMessage(content=system_prompt), HumanMessage(content=user_prompt)]
    )
    raw = str(response.content)

    try:
        payload: Dict[str, object] = json.loads(clean_json_text(raw))
    except json.JSONDecodeError:
        return FALLBACK_MESSAGE

    grounded = parse_grounded_flag(payload.get("grounded", False))
    answer = str(payload.get("answer", "")).strip()
    evidence = str(payload.get("evidence", "")).strip()

    if not grounded:
        return FALLBACK_MESSAGE

    if not answer:
        return FALLBACK_MESSAGE

    if not evidence:
        return FALLBACK_MESSAGE

    context_norm = normalize_text(context)
    evidence_norm = normalize_text(evidence)
    if not evidence_norm or evidence_norm not in context_norm:
        return FALLBACK_MESSAGE

    return answer


def ask_policy_assistant(
    question: str, vector_store: FAISS, llm: ChatOpenAI
) -> Tuple[str, List[str]]:
    """Retrieve chunks, generate answer, and return source names."""
    docs = vector_store.similarity_search(question, k=TOP_K)
    answer = generate_grounded_answer(question=question, docs=docs, llm=llm)
    sources = [] if answer == FALLBACK_MESSAGE else extract_sources(docs)
    return answer, sources


def print_banner() -> None:
    """Print startup banner."""
    print("==================================")
    print("AI Employee Policy Assistant")
    print("Type 'exit' to quit")
    print("==================================")


def run_chat_loop(vector_store: FAISS, llm: ChatOpenAI) -> None:
    """Run interactive CLI loop."""
    while True:
        try:
            question = input("Ask a question: ").strip()
        except (KeyboardInterrupt, EOFError):
            print("\nGoodbye.")
            break

        if not question:
            continue

        if question.lower() == "exit":
            print("Goodbye.")
            break

        try:
            answer, sources = ask_policy_assistant(
                question=question,
                vector_store=vector_store,
                llm=llm,
            )
        except Exception as exc:  # pylint: disable=broad-except
            print("\nError:")
            print(f"Could not process the question: {exc}")
            print()
            continue

        print("\nAnswer:")
        print(answer)

        if sources:
            print("\nSource:")
            for source in sources:
                print(source)

        print()


def main() -> None:
    """Application entry point."""
    load_dotenv()

    try:
        api_key = get_api_key()
        embeddings = get_embeddings(api_key)
        llm = get_llm(api_key)
        vector_store = ensure_knowledge_base(embeddings)
    except Exception as exc:  # pylint: disable=broad-except
        print("Startup error:")
        print(exc)
        sys.exit(1)

    print_banner()
    run_chat_loop(vector_store=vector_store, llm=llm)


if __name__ == "__main__":
    main()
