"use client";

import { useMemo, useRef, useState } from "react";
import { Trash2 } from "lucide-react";

type PolicyFileEntry = {
  name: string;
  sizeBytes: number;
  updatedAt: string;
};

type FilesResponse = {
  files?: PolicyFileEntry[];
  uploaded?: string[];
  skipped?: string[];
  ok?: boolean;
  error?: string;
};

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDateTime(value: string) {
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Riyadh",
  }).format(new Date(value));
}

export function PolicyFilesPanel({
  initialFiles,
  initialSupportedExtensions,
}: {
  initialFiles: PolicyFileEntry[];
  initialSupportedExtensions: string[];
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [files, setFiles] = useState<PolicyFileEntry[]>(initialFiles);
  const [supportedExtensions] = useState<string[]>(initialSupportedExtensions);
  const [isUploading, setIsUploading] = useState(false);
  const [deletingFileName, setDeletingFileName] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");

  const hintText = useMemo(() => {
    if (!supportedExtensions.length) return "Supported: .pdf .txt .docx";
    return `Supported: ${supportedExtensions.join(" ")}`;
  }, [supportedExtensions]);

  async function onUpload(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFeedback("");

    const input = fileInputRef.current;
    const selected = input?.files ? Array.from(input.files) : [];
    if (!selected.length) {
      setFeedback("Select at least one policy file.");
      return;
    }

    setIsUploading(true);
    try {
      const formData = new FormData();
      for (const file of selected) {
        formData.append("files", file);
      }

      const response = await fetch("/api/policy-assistant/policies", {
        method: "POST",
        headers: {
          "x-demo-role": "MANAGER",
        },
        body: formData,
      });

      const payload = (await response.json()) as FilesResponse;

      if (!response.ok) {
        setFeedback(payload.error || "Upload failed.");
        return;
      }

      setFiles(payload.files ?? []);
      const uploaded = payload.uploaded?.length
        ? `Uploaded: ${payload.uploaded.join(", ")}`
        : "No files uploaded.";
      const skipped = payload.skipped?.length
        ? ` Skipped: ${payload.skipped.join(", ")}`
        : "";
      setFeedback(`${uploaded}${skipped}`);

      if (input) input.value = "";
    } catch {
      setFeedback("Upload failed.");
    } finally {
      setIsUploading(false);
    }
  }

  async function onDelete(fileName: string) {
    if (deletingFileName || isUploading) return;

    const confirmed = window.confirm(
      `Delete "${fileName}"?\n\nThis will remove the file and rebuild the policy index.`,
    );
    if (!confirmed) return;

    setFeedback("");
    setDeletingFileName(fileName);

    try {
      const response = await fetch(
        `/api/policy-assistant/files/${encodeURIComponent(fileName)}`,
        {
          method: "DELETE",
          headers: {
            "x-demo-role": "MANAGER",
          },
        },
      );

      const payload = (await response.json()) as FilesResponse;

      if (!response.ok || payload.ok === false) {
        setFeedback(payload.error || "Delete failed.");
        return;
      }

      setFiles((prev) => prev.filter((file) => file.name !== fileName));
      setFeedback(`Deleted: ${fileName}`);
    } catch {
      setFeedback("Delete failed.");
    } finally {
      setDeletingFileName(null);
    }
  }

  return (
    <section className="mt-6 rounded-lg border border-zinc-200 bg-white p-5">
      <h2 className="text-lg font-semibold">Company policy documents</h2>
      <p className="mt-2 text-sm text-zinc-600">
        Manager can upload policy files used by the employee policy assistant.
      </p>

      <form onSubmit={onUpload} className="mt-4 flex flex-col gap-3 sm:flex-row">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".pdf,.txt,.docx"
          className="block w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm"
        />
        <button
          type="submit"
          disabled={isUploading || Boolean(deletingFileName)}
          className="inline-flex h-10 items-center justify-center rounded-md bg-emerald-700 px-4 text-sm font-semibold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-zinc-300"
        >
          {isUploading ? "Uploading..." : "Upload files"}
        </button>
      </form>

      <p className="mt-2 text-xs text-zinc-500">{hintText}</p>

      {feedback ? (
        <p className="mt-3 rounded-md border border-zinc-200 bg-stone-50 px-3 py-2 text-sm text-zinc-700">
          {feedback}
        </p>
      ) : null}

      <div className="mt-4">
        <h3 className="text-sm font-semibold text-zinc-800">Current files</h3>
        {files.length ? (
          <div className="mt-2 divide-y divide-zinc-200 rounded-lg border border-zinc-200">
            {files.map((file) => (
              <div
                key={file.name}
                className="flex flex-col gap-2 px-3 py-2 text-sm sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <span className="font-medium text-zinc-800">{file.name}</span>
                  <p className="text-zinc-500">
                    {formatBytes(file.sizeBytes)} ·{" "}
                    {formatDateTime(file.updatedAt)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void onDelete(file.name)}
                  disabled={Boolean(deletingFileName) || isUploading}
                  className="inline-flex h-8 items-center justify-center gap-1 rounded-md border border-red-200 px-2 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Trash2 className="size-3.5" />
                  {deletingFileName === file.name ? "Deleting..." : "Delete"}
                </button>
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-sm text-zinc-500">
            No policy files uploaded yet.
          </p>
        )}
      </div>
    </section>
  );
}
