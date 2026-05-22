import { execFileSync, spawn } from "node:child_process";

const nextPort = process.env.PORT ?? "3000";
const nextRunner = process.platform === "win32" ? "npx.cmd" : "npx";
const warmupUrl = `http://127.0.0.1:${nextPort}/api/policy-assistant/warmup`;
const warmupMaxAttempts = 30;
const warmupIntervalMs = 1000;
const warmupRequestTimeoutMs = 180_000;

function pidsOnPort(targetPort) {
  if (process.platform !== "win32") return [];

  try {
    const output = execFileSync("netstat", ["-ano"], { encoding: "utf8" });
    return [
      ...new Set(
        output
          .split(/\r?\n/)
          .filter((line) => line.includes(`:${targetPort}`) && line.includes("LISTENING"))
          .map((line) => line.trim().split(/\s+/).at(-1))
          .filter(Boolean),
      ),
    ];
  } catch {
    return [];
  }
}

function killPidTree(pid) {
  if (!pid) return;

  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(Number(pid), "SIGTERM");
    }
  } catch {
    // The process may already be stopped.
  }
}

for (const pid of pidsOnPort(nextPort)) {
  killPidTree(pid);
}

let shuttingDown = false;

const nextChild = spawn(nextRunner, ["next", "dev", "-p", nextPort], {
  stdio: "inherit",
  shell: process.platform === "win32",
  windowsHide: true,
});

async function attemptPolicyWorkerWarmup() {
  console.log("[dev] Policy worker warm-up started");

  for (let attempt = 1; attempt <= warmupMaxAttempts; attempt += 1) {
    if (shuttingDown) return;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), warmupRequestTimeoutMs);

    try {
      const response = await fetch(warmupUrl, {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
      });
      const payload = await response.json().catch(() => null);

      if (
        response.ok &&
        payload &&
        typeof payload === "object" &&
        "ok" in payload &&
        payload.ok === true &&
        "ready" in payload &&
        payload.ready === true
      ) {
        console.log("[dev] Policy worker ready");
        return;
      }
    } catch {
      // Next server may not be ready yet.
    } finally {
      clearTimeout(timeoutId);
    }

    await new Promise((resolve) => setTimeout(resolve, warmupIntervalMs));
  }

  console.warn("[dev] Policy worker warm-up failed, will lazy-start on first chat");
}

void attemptPolicyWorkerWarmup();

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  killPidTree(nextChild.pid);

  process.exit(signal === "SIGINT" ? 130 : 143);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

nextChild.on("exit", (code, signal) => {
  if (signal) shutdown(signal);
  process.exit(code ?? 0);
});
