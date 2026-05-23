"""
Build or update a local FAISS index from files in `company_policies/`.

Supported formats:
- PDF
- TXT
- DOCX
"""

from __future__ import annotations

import argparse
import os
from pathlib import Path
from typing import Iterable, List

from dotenv import load_dotenv
from langchain_community.document_loaders import Docx2txtLoader, PyPDFLoader, TextLoader
from langchain_community.vectorstores import FAISS
from langchain_core.documents import Document
from langchain_openai import OpenAIEmbeddings
from langchain_text_splitters import RecursiveCharacterTextSplitter

DEFAULT_LLM_MODEL = "gpt-4o-mini"
DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small"
SUPPORTED_EXTENSIONS = {".pdf", ".txt", ".docx"}


def parse_args() -> argparse.Namespace:
    """Parse command-line options for indexing."""
    parser = argparse.ArgumentParser(description="Build or update FAISS policy index.")
    parser.add_argument(
        "--policies-dir",
        default="company_policies",
        help="Folder that contains policy files (default: company_policies).",
    )
    parser.add_argument(
        "--index-dir",
        default="faiss_index",
        help="Folder to store the FAISS index (default: faiss_index).",
    )
    parser.add_argument(
        "--chunk-size",
        type=int,
        default=1000,
        help="Document chunk size (default: 1000).",
    )
    parser.add_argument(
        "--chunk-overlap",
        type=int,
        default=150,
        help="Chunk overlap size (default: 150).",
    )
    parser.add_argument(
        "--embedding-model",
        default=DEFAULT_EMBEDDING_MODEL,
        help=f"Embedding model for OpenAI (default: {DEFAULT_EMBEDDING_MODEL}).",
    )
    parser.add_argument(
        "--append",
        action="store_true",
        help="Append new chunks to an existing index instead of rebuilding it.",
    )
    return parser.parse_args()


def get_embeddings(model_name: str) -> OpenAIEmbeddings:
    """Create an embeddings client for the official OpenAI API."""
    api_key = os.getenv("OPENAI_API_KEY")
    if not api_key:
        raise ValueError(
            "OPENAI_API_KEY is missing. Add it in your .env file or environment."
        )

    return OpenAIEmbeddings(
        model=model_name,
        api_key=api_key,
    )


def list_policy_files(policies_dir: Path) -> List[Path]:
    """Collect all supported policy files recursively."""
    if not policies_dir.exists():
        return []

    files = [
        path
        for path in policies_dir.rglob("*")
        if path.is_file() and path.suffix.lower() in SUPPORTED_EXTENSIONS
    ]
    return sorted(files)


def load_file(path: Path) -> List[Document]:
    """Load a single policy file with the right LangChain loader."""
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
    """Load all policy files and return one document list."""
    all_docs: List[Document] = []
    for file_path in policy_files:
        try:
            loaded = load_file(file_path)
            all_docs.extend(loaded)
            print(f"Loaded: {file_path.name} ({len(loaded)} document part(s))")
        except Exception as exc:  # pylint: disable=broad-except
            print(f"Skipped {file_path.name}: {exc}")
    return all_docs


def split_documents(
    documents: List[Document], chunk_size: int, chunk_overlap: int
) -> List[Document]:
    """Split long documents into smaller chunks for embedding."""
    splitter = RecursiveCharacterTextSplitter(
        chunk_size=chunk_size,
        chunk_overlap=chunk_overlap,
        separators=["\n\n", "\n", ". ", " ", ""],
    )
    chunks = splitter.split_documents(documents)
    return chunks


def save_index(
    chunks: List[Document],
    embeddings: OpenAIEmbeddings,
    index_dir: Path,
    append: bool,
) -> None:
    """Create or update the FAISS index on disk."""
    index_dir.mkdir(parents=True, exist_ok=True)

    faiss_file = index_dir / "index.faiss"
    pkl_file = index_dir / "index.pkl"
    has_existing_index = faiss_file.exists() and pkl_file.exists()

    if append and has_existing_index:
        print("Appending chunks to existing FAISS index...")
        vector_store = FAISS.load_local(
            folder_path=str(index_dir),
            embeddings=embeddings,
            allow_dangerous_deserialization=True,
        )
        vector_store.add_documents(chunks)
    else:
        if append and not has_existing_index:
            print("No existing index found. Creating a new index instead.")
        else:
            print("Rebuilding FAISS index from scratch...")
        vector_store = FAISS.from_documents(chunks, embeddings)

    vector_store.save_local(str(index_dir))
    print(f"Index saved to: {index_dir}")


def main() -> None:
    """Entry point for indexing command."""
    load_dotenv()
    args = parse_args()

    policies_dir = Path(args.policies_dir)
    index_dir = Path(args.index_dir)

    policy_files = list_policy_files(policies_dir)
    if not policy_files:
        policies_dir.mkdir(parents=True, exist_ok=True)
        print(
            "No supported files found in company_policies/. "
            "Add PDF/TXT/DOCX files first, then run ingest.py again."
        )
        return

    print(f"Chat model for app: {DEFAULT_LLM_MODEL}")
    print(f"Embedding model: {args.embedding_model}")
    print(f"Policy files discovered: {len(policy_files)}")

    documents = load_documents(policy_files)
    if not documents:
        print("No documents could be loaded. Please check file contents and format.")
        return

    chunks = split_documents(
        documents=documents,
        chunk_size=args.chunk_size,
        chunk_overlap=args.chunk_overlap,
    )
    print(f"Total chunks created: {len(chunks)}")

    embeddings = get_embeddings(args.embedding_model)
    save_index(
        chunks=chunks,
        embeddings=embeddings,
        index_dir=index_dir,
        append=args.append,
    )

    print("Ingestion complete.")


if __name__ == "__main__":
    main()
