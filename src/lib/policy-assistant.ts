import {
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  createInterface,
  type Interface as ReadLineInterface,
} from "node:readline";

export const POLICY_ASSISTANT_FALLBACK_MESSAGE =
  "I could not find this information in the company policy documents.";

export const POLICY_ASSISTANT_SERVICE_DOWN_MESSAGE =
  "Policy Assistant is currently unavailable.";

const ASSISTANT_DIR = path.join(
  /*turbopackIgnore: true*/ process.cwd(),
  "AI Employee Policy Assistant",
);
const BRIDGE_SCRIPT_NAME = "policy_bridge.py";
const BRIDGE_SCRIPT_PATH = path.join(ASSISTANT_DIR, BRIDGE_SCRIPT_NAME);
const WORKER_SCRIPT_NAME = "policy_worker.py";
const WORKER_SCRIPT_PATH = path.join(ASSISTANT_DIR, WORKER_SCRIPT_NAME);
const POLICIES_DIR = path.join(ASSISTANT_DIR, "company_policies");
const INDEX_DIR = path.join(ASSISTANT_DIR, "faiss_index");
const MAX_POLICY_FILE_SIZE_BYTES = 20 * 1024 * 1024; // 20MB
const assistantTimeoutFromEnv = Number(process.env.POLICY_ASSISTANT_TIMEOUT_MS);
const ASSISTANT_COMMAND_TIMEOUT_MS =
  Number.isFinite(assistantTimeoutFromEnv) && assistantTimeoutFromEnv > 0
    ? assistantTimeoutFromEnv
    : 120_000;
const PYTHON_RUNNER =
  process.env.POLICY_ASSISTANT_PYTHON?.trim() ||
  (process.platform === "win32" ? "python" : "python3");

const SUPPORTED_EXTENSIONS = new Set([".pdf", ".txt", ".docx"]);

type PolicyAssistantChatBridgeResponse = {
  ok?: boolean;
  answer: string;
  sources: string[];
  fallback: boolean;
  error?: string;
};

type PolicyAssistantRebuildBridgeResponse = {
  ok?: boolean;
  success: boolean;
  message: string;
  error?: string;
};

type WorkerReadyResponse = {
  type: "ready";
  ok: boolean;
  error?: string;
};

type WorkerChatResponse = {
  id: string;
  ok: boolean;
  answer?: string;
  sources?: string[];
  fallback?: boolean;
  error?: string;
};

type BridgeCommandResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

type PendingWorkerRequest = {
  resolve: (response: PolicyAssistantChatBridgeResponse) => void;
  reject: (error: Error) => void;
  timeoutId: NodeJS.Timeout;
};

export type PolicyFileEntry = {
  name: string;
  sizeBytes: number;
  updatedAt: string;
};

let workerProcess: ChildProcessWithoutNullStreams | null = null;
let workerStdoutReader: ReadLineInterface | null = null;
let workerReady = false;
let workerStartPromise: Promise<void> | null = null;
let workerStartResolve: (() => void) | null = null;
let workerStartReject: ((error: Error) => void) | null = null;
let workerRequestCounter = 0;
const workerPendingRequests = new Map<string, PendingWorkerRequest>();

function sanitizeFileName(input: string) {
  const base = path.basename(input.trim());
  const safe = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  return safe || `policy_${Date.now()}.txt`;
}

function validatePolicyFileNameForDelete(input: string) {
  const value = input.trim();
  if (!value) {
    return { ok: false as const, error: "File name is required." };
  }

  if (value === ".gitkeep") {
    return { ok: false as const, error: "This file cannot be deleted." };
  }

  if (
    value.includes("../") ||
    value.includes("..\\") ||
    value.includes("/") ||
    value.includes("\\") ||
    path.isAbsolute(value)
  ) {
    return { ok: false as const, error: "Invalid file name." };
  }

  const normalized = path.basename(value);
  if (normalized !== value) {
    return { ok: false as const, error: "Invalid file name." };
  }

  const extension = extensionOf(value);
  if (!SUPPORTED_EXTENSIONS.has(extension)) {
    return { ok: false as const, error: "Unsupported policy file type." };
  }

  return { ok: true as const, fileName: normalized };
}

function extensionOf(fileName: string) {
  return path.extname(fileName).toLowerCase();
}

function parseJsonFromTextSafe(text: string) {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeAssistantError(rawError: string) {
  const message = rawError.trim();
  if (!message) return POLICY_ASSISTANT_SERVICE_DOWN_MESSAGE;

  const normalized = message.toLowerCase();

  if (
    normalized.includes("no module named") ||
    normalized.includes("modulenotfounderror")
  ) {
    return "Policy Assistant dependencies are missing. Install Python requirements and restart.";
  }

  if (normalized.includes("openai_api_key")) {
    return "OPENAI_API_KEY is missing. Add it to the main .env file.";
  }

  if (normalized.includes("no supported files found in company_policies")) {
    return "No policy files found. Ask a manager to upload policy documents first.";
  }

  if (normalized.includes("timed out")) {
    return message;
  }

  if (normalized.includes("traceback")) {
    return "Policy Assistant failed to process this request. Please try again.";
  }

  if (!message.includes("\n") && message.length <= 160) {
    return message;
  }

  return "Policy Assistant failed to process this request. Please try again.";
}

async function ensurePoliciesDir() {
  await fs.mkdir(POLICIES_DIR, { recursive: true });
}

async function exists(filePath: string) {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function reserveUniquePath(fileName: string) {
  const extension = extensionOf(fileName);
  const stem = path.basename(fileName, extension);
  let candidate = fileName;
  let counter = 1;

  while (await exists(path.join(POLICIES_DIR, candidate))) {
    candidate = `${stem}_${counter}${extension}`;
    counter += 1;
  }

  return path.join(POLICIES_DIR, candidate);
}

function rejectPendingWorkerRequests(reason: string) {
  for (const pending of workerPendingRequests.values()) {
    clearTimeout(pending.timeoutId);
    pending.reject(new Error(reason));
  }
  workerPendingRequests.clear();
}

function rejectWorkerStartup(reason: string) {
  if (!workerStartReject) return;
  const reject = workerStartReject;
  workerStartResolve = null;
  workerStartReject = null;
  reject(new Error(reason));
}

function resolveWorkerStartup() {
  if (!workerStartResolve) return;
  const resolve = workerStartResolve;
  workerStartResolve = null;
  workerStartReject = null;
  resolve();
}

function teardownWorker(reason: string, shouldKill: boolean, rejectStart: boolean) {
  const child = workerProcess;
  const reader = workerStdoutReader;

  if (reader) {
    reader.removeAllListeners();
    try {
      reader.close();
    } catch {
      // ignore close errors
    }
  }

  if (child) {
    child.stdout.removeAllListeners();
    child.stderr.removeAllListeners();
    child.stdin.removeAllListeners();
    child.removeAllListeners();
    if (shouldKill && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore kill errors
      }
    }
  }

  workerProcess = null;
  workerStdoutReader = null;
  workerReady = false;
  workerStartPromise = null;

  if (rejectStart) {
    rejectWorkerStartup(reason);
  }

  rejectPendingWorkerRequests(reason);
}

function refreshWorkerAfterPolicyDataChange() {
  teardownWorker("Policy data changed; restarting worker.", true, false);
  void warmupPolicyAssistantWorker().catch((error) => {
    const message =
      error instanceof Error ? error.message : "Policy worker warm-up failed.";
    console.warn(`[Policy Assistant][worker] post-change warm-up failed: ${message}`);
  });
}

function isWorkerReadyResponse(payload: unknown): payload is WorkerReadyResponse {
  return (
    isRecord(payload) &&
    payload.type === "ready" &&
    typeof payload.ok === "boolean"
  );
}

function isWorkerChatResponse(payload: unknown): payload is WorkerChatResponse {
  return (
    isRecord(payload) &&
    typeof payload.id === "string" &&
    typeof payload.ok === "boolean"
  );
}

function handleWorkerStdoutLine(line: string) {
  const payload = parseJsonFromTextSafe(line);
  if (!payload) {
    console.warn(`[Policy Assistant][worker] non-JSON stdout: ${line}`);
    return;
  }

  if (isWorkerReadyResponse(payload)) {
    if (!payload.ok) {
      const message = normalizeAssistantError(
        typeof payload.error === "string"
          ? payload.error
          : "Policy worker startup failed.",
      );
      teardownWorker(message, true, true);
      return;
    }

    workerReady = true;
    resolveWorkerStartup();
    console.info("[Policy Assistant][worker] ready");
    return;
  }

  if (!isWorkerChatResponse(payload)) {
    console.warn(`[Policy Assistant][worker] unexpected payload: ${line}`);
    return;
  }

  const pending = workerPendingRequests.get(payload.id);
  if (!pending) {
    console.warn(
      `[Policy Assistant][worker] response for unknown request id=${payload.id}`,
    );
    return;
  }

  workerPendingRequests.delete(payload.id);
  clearTimeout(pending.timeoutId);

  if (!payload.ok) {
    const message = normalizeAssistantError(
      typeof payload.error === "string"
        ? payload.error
        : "Policy Assistant worker request failed.",
    );
    pending.reject(new Error(message));
    return;
  }

  pending.resolve({
    ok: true,
    answer:
      typeof payload.answer === "string" && payload.answer
        ? payload.answer
        : POLICY_ASSISTANT_FALLBACK_MESSAGE,
    sources: Array.isArray(payload.sources)
      ? payload.sources.filter((value): value is string => typeof value === "string")
      : [],
    fallback: Boolean(payload.fallback),
  });
}

async function ensureWorkerReady() {
  if (workerProcess && workerReady) return;
  if (workerStartPromise) return workerStartPromise;

  const hasWorkerScript = await exists(WORKER_SCRIPT_PATH);
  if (!hasWorkerScript) {
    throw new Error("Policy worker script is missing.");
  }

  workerStartPromise = new Promise((resolve, reject) => {
    workerStartResolve = resolve;
    workerStartReject = reject;
    workerReady = false;

    console.info(
      `[Policy Assistant][worker] starting runner=${PYTHON_RUNNER} script=${WORKER_SCRIPT_NAME}`,
    );

    const child = spawn(PYTHON_RUNNER, [WORKER_SCRIPT_NAME], {
      cwd: ASSISTANT_DIR,
      env: {
        ...process.env,
        OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      },
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    workerProcess = child;
    child.stdin.setDefaultEncoding("utf8");

    workerStdoutReader = createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });
    workerStdoutReader.on("line", handleWorkerStdoutLine);

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString().trim();
      if (text) {
        console.warn(`[Policy Assistant][worker][stderr] ${text}`);
      }
    });

    child.on("error", (error) => {
      const message =
        error instanceof Error ? error.message : "Unknown worker process error.";
      const normalized = normalizeAssistantError(message);
      console.error(`[Policy Assistant][worker] process error: ${normalized}`);
      teardownWorker(normalized, false, true);
    });

    child.on("exit", (code, signal) => {
      const message = `Policy worker exited (code=${code ?? "unknown"}, signal=${signal ?? "none"}).`;
      console.error(`[Policy Assistant][worker] ${message}`);
      teardownWorker(message, false, true);
    });
  });

  try {
    await workerStartPromise;
  } catch (error) {
    workerStartPromise = null;
    throw error;
  }
}

function sendWorkerChatRequest(question: string) {
  return new Promise<PolicyAssistantChatBridgeResponse>(async (resolve, reject) => {
    try {
      await ensureWorkerReady();
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    if (
      !workerProcess ||
      workerProcess.stdin.destroyed ||
      !workerProcess.stdin.writable
    ) {
      reject(new Error("Policy worker input stream is unavailable."));
      return;
    }

    const requestId = `req_${Date.now()}_${++workerRequestCounter}`;
    const timeoutId = setTimeout(() => {
      workerPendingRequests.delete(requestId);
      reject(
        new Error(
          `Policy Assistant worker request timed out after ${Math.floor(ASSISTANT_COMMAND_TIMEOUT_MS / 1000)} seconds.`,
        ),
      );
    }, ASSISTANT_COMMAND_TIMEOUT_MS);

    workerPendingRequests.set(requestId, { resolve, reject, timeoutId });

    const payload = JSON.stringify({
      id: requestId,
      command: "chat",
      question,
    });
    workerProcess.stdin.write(`${payload}\n`, "utf8", (error) => {
      if (!error) return;

      const pending = workerPendingRequests.get(requestId);
      if (!pending) return;

      workerPendingRequests.delete(requestId);
      clearTimeout(pending.timeoutId);
      pending.reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

async function runWorkerChatWithSingleRestart(question: string) {
  try {
    return await sendWorkerChatRequest(question);
  } catch (firstError) {
    const message =
      firstError instanceof Error ? firstError.message : String(firstError);
    console.warn(`[Policy Assistant][worker] first attempt failed: ${message}`);

    teardownWorker("Restarting policy worker after failure.", true, true);
    return sendWorkerChatRequest(question);
  }
}

async function ensureWorkerReadyWithSingleRestart() {
  try {
    await ensureWorkerReady();
    return;
  } catch (firstError) {
    const message =
      firstError instanceof Error ? firstError.message : String(firstError);
    console.warn(`[Policy Assistant][worker] warm-up first attempt failed: ${message}`);

    teardownWorker("Restarting policy worker after warm-up failure.", true, true);
    await ensureWorkerReady();
  }
}

function extractBridgeError(payload: unknown) {
  if (
    isRecord(payload) &&
    "error" in payload &&
    typeof payload.error === "string"
  ) {
    return payload.error;
  }

  return "Policy Assistant command failed.";
}

function extractBridgePayloadFromStdout(stdout: string) {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (!lines.length) return null;
  return parseJsonFromTextSafe(lines[lines.length - 1]);
}

async function runBridgeCommand<T>(args: string[]): Promise<BridgeCommandResult<T>> {
  const hasBridge = await exists(BRIDGE_SCRIPT_PATH);
  if (!hasBridge) {
    return {
      ok: false,
      error: "Policy Assistant backend is not configured correctly.",
    };
  }

  return new Promise((resolve) => {
    const spawnStart = Date.now();
    console.info(
      `[Policy Assistant][bridge] spawn start runner=${PYTHON_RUNNER} script=${BRIDGE_SCRIPT_NAME} args=${args.join(" ")}`,
    );

    const child = spawn(PYTHON_RUNNER, [BRIDGE_SCRIPT_NAME, ...args], {
      cwd: ASSISTANT_DIR,
      env: {
        ...process.env,
        OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      },
      windowsHide: true,
      shell: false,
    });

    let stdout = "";
    let stderr = "";
    let finished = false;

    const finish = (result: BridgeCommandResult<T>) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeoutId);
      resolve(result);
    };

    const timeoutId = setTimeout(() => {
      child.kill("SIGTERM");
      finish({
        ok: false,
        error: `Policy Assistant request timed out after ${Math.floor(ASSISTANT_COMMAND_TIMEOUT_MS / 1000)} seconds.`,
      });
    }, ASSISTANT_COMMAND_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[Policy Assistant][bridge] process error: ${message}`);
      finish({ ok: false, error: POLICY_ASSISTANT_SERVICE_DOWN_MESSAGE });
    });

    child.on("close", (code) => {
      const elapsedMs = Date.now() - spawnStart;
      console.info(
        `[Policy Assistant][bridge] process exit code=${code ?? "unknown"} durationMs=${elapsedMs}`,
      );

      const payload = extractBridgePayloadFromStdout(stdout);

      if (stderr.trim()) {
        console.warn(`[Policy Assistant][bridge][stderr] ${stderr.trim()}`);
      }

      if (payload === null) {
        const nonEmptyStdout = stdout.trim();
        const fallbackError =
          nonEmptyStdout ||
          stderr.trim() ||
          `Policy Assistant returned empty output (exit code ${code ?? "unknown"}).`;
        console.error(
          `[Policy Assistant][bridge] invalid output: ${fallbackError}`,
        );
        finish({ ok: false, error: normalizeAssistantError(fallbackError) });
        return;
      }

      const commandError = extractBridgeError(payload);
      if (
        !isRecord(payload) ||
        !("ok" in payload) ||
        (typeof payload.ok === "boolean" && !payload.ok)
      ) {
        finish({ ok: false, error: normalizeAssistantError(commandError) });
        return;
      }

      finish({ ok: true, data: payload as T });
    });
  });
}

export async function askPolicyAssistant(question: string) {
  const startedAt = Date.now();

  try {
    const response = await runWorkerChatWithSingleRestart(question);
    const elapsedMs = Date.now() - startedAt;
    console.info(
      `[Policy Assistant] askPolicyAssistant totalDurationMs=${elapsedMs} mode=worker ok=true`,
    );

    return {
      answer: response.answer || POLICY_ASSISTANT_FALLBACK_MESSAGE,
      sources: response.sources ?? [],
      fallback: Boolean(response.fallback),
    };
  } catch (workerError) {
    const workerMessage = normalizeAssistantError(
      workerError instanceof Error ? workerError.message : String(workerError),
    );
    console.error(
      `[Policy Assistant][worker] falling back to bridge: ${workerMessage}`,
    );
  }

  const bridgeResponse = await runBridgeCommand<PolicyAssistantChatBridgeResponse>([
    "chat",
    "--question",
    question,
  ]);

  const elapsedMs = Date.now() - startedAt;
  console.info(
    `[Policy Assistant] askPolicyAssistant totalDurationMs=${elapsedMs} mode=bridge ok=${bridgeResponse.ok}`,
  );

  if (!bridgeResponse.ok) {
    return {
      answer: POLICY_ASSISTANT_FALLBACK_MESSAGE,
      sources: [] as string[],
      fallback: true,
      error: bridgeResponse.error,
    };
  }

  return {
    answer: bridgeResponse.data.answer || POLICY_ASSISTANT_FALLBACK_MESSAGE,
    sources: bridgeResponse.data.sources ?? [],
    fallback: Boolean(bridgeResponse.data.fallback),
  };
}

export async function warmupPolicyAssistantWorker() {
  const startedAt = Date.now();

  try {
    await ensureWorkerReadyWithSingleRestart();
    const elapsedMs = Date.now() - startedAt;
    console.info(`[Policy Assistant][worker] warm-up ready durationMs=${elapsedMs}`);
    return { ok: true, ready: true as const };
  } catch (error) {
    const message = normalizeAssistantError(
      error instanceof Error ? error.message : String(error),
    );
    console.error(`[Policy Assistant][worker] warm-up failed: ${message}`);
    return { ok: false, ready: false as const, error: message };
  }
}

export async function rebuildPolicyAssistantIndex() {
  const response = await runBridgeCommand<PolicyAssistantRebuildBridgeResponse>([
    "rebuild-index",
  ]);

  if (!response.ok) {
    return { success: false, error: response.error };
  }

  refreshWorkerAfterPolicyDataChange();

  return { success: Boolean(response.data.success), message: response.data.message };
}

async function clearPolicyIndexArtifacts() {
  try {
    await fs.rm(INDEX_DIR, { recursive: true, force: true });
    return { ok: true as const };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false as const, error: `Could not clear policy index: ${message}` };
  }
}

export async function listPolicyFiles(): Promise<PolicyFileEntry[]> {
  await ensurePoliciesDir();
  const entries = await fs.readdir(POLICIES_DIR, { withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name !== ".gitkeep" &&
          SUPPORTED_EXTENSIONS.has(extensionOf(entry.name)),
      )
      .map(async (entry) => {
        const absolutePath = path.join(POLICIES_DIR, entry.name);
        const stats = await fs.stat(absolutePath);
        return {
          name: entry.name,
          sizeBytes: stats.size,
          updatedAt: stats.mtime.toISOString(),
        };
      }),
  );

  return files.sort((a, b) => a.name.localeCompare(b.name));
}

export async function savePolicyFiles(files: File[]) {
  await ensurePoliciesDir();

  const uploaded: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    const originalName = typeof file.name === "string" ? file.name : "";
    const safeName = sanitizeFileName(originalName);
    const extension = extensionOf(safeName);

    if (!SUPPORTED_EXTENSIONS.has(extension)) {
      skipped.push(`${originalName || "unnamed"} (unsupported extension)`);
      continue;
    }

    if (file.size <= 0) {
      skipped.push(`${safeName} (empty file)`);
      continue;
    }

    if (file.size > MAX_POLICY_FILE_SIZE_BYTES) {
      skipped.push(`${safeName} (exceeds 20MB limit)`);
      continue;
    }

    const destinationPath = await reserveUniquePath(safeName);
    const bytes = Buffer.from(await file.arrayBuffer());
    await fs.writeFile(destinationPath, bytes);
    uploaded.push(path.basename(destinationPath));
  }

  let rebuildError: string | undefined;
  if (uploaded.length) {
    const rebuild = await rebuildPolicyAssistantIndex();
    if (!rebuild.success) {
      rebuildError = rebuild.error || "Could not rebuild policy index.";
    }
  }

  return { uploaded, skipped, rebuildError };
}

export async function deletePolicyFile(fileName: string) {
  await ensurePoliciesDir();

  const validated = validatePolicyFileNameForDelete(fileName);
  if (!validated.ok) {
    return { ok: false as const, error: validated.error };
  }

  const targetPath = path.resolve(POLICIES_DIR, validated.fileName);
  const policiesRoot = path.resolve(POLICIES_DIR);
  const safePrefix = `${policiesRoot}${path.sep}`.toLowerCase();
  if (!targetPath.toLowerCase().startsWith(safePrefix)) {
    return { ok: false as const, error: "Invalid file path." };
  }

  try {
    await fs.unlink(targetPath);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { ok: false as const, error: "File was not found." };
    }
    return { ok: false as const, error: "Could not delete policy file." };
  }

  const remainingFiles = await listPolicyFiles();

  if (!remainingFiles.length) {
    const clearIndexResult = await clearPolicyIndexArtifacts();
    if (!clearIndexResult.ok) {
      return { ok: false as const, error: clearIndexResult.error };
    }
    refreshWorkerAfterPolicyDataChange();
    return { ok: true as const };
  }

  const rebuild = await rebuildPolicyAssistantIndex();
  if (!rebuild.success) {
    return {
      ok: false as const,
      error: rebuild.error || "Could not rebuild policy index.",
    };
  }

  return { ok: true as const };
}

export function supportedPolicyExtensions() {
  return Array.from(SUPPORTED_EXTENSIONS.values());
}
