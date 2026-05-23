import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");
const requirementsPath = path.join(
  projectRoot,
  "AI Employee Policy Assistant",
  "requirements.txt",
);

function log(message) {
  console.log(`[setup] ${message}`);
}

function warn(message) {
  console.warn(`[setup] ${message}`);
}

function run(command, args) {
  return spawnSync(command, args, {
    cwd: projectRoot,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });
}

function hasSuccess(result) {
  return !result.error && result.status === 0;
}

function pickPythonRuntime() {
  const candidates = [
    { command: "python", prefixArgs: [], display: "python" },
    { command: "py", prefixArgs: ["-3"], display: "py -3" },
    { command: "py", prefixArgs: [], display: "py" },
  ];

  for (const candidate of candidates) {
    const check = run(candidate.command, [...candidate.prefixArgs, "--version"]);
    if (hasSuccess(check)) {
      return candidate;
    }
  }

  return null;
}

function trimToOneLine(value) {
  const text = (value || "").trim();
  if (!text) return "";
  const [firstLine] = text.split(/\r?\n/);
  return firstLine.trim();
}

function main() {
  if (!existsSync(requirementsPath)) {
    warn(
      "Python requirements file not found at AI Employee Policy Assistant/requirements.txt. Skipping.",
    );
    return;
  }

  const runtime = pickPythonRuntime();
  if (!runtime) {
    warn("Python was not detected. Skipping Python dependency installation.");
    return;
  }

  const pipCheck = run(runtime.command, [
    ...runtime.prefixArgs,
    "-m",
    "pip",
    "--version",
  ]);
  if (!hasSuccess(pipCheck)) {
    warn(`pip is not available for ${runtime.display}. Skipping Python dependencies.`);
    return;
  }

  log("Installing Python dependencies...");
  const install = run(runtime.command, [
    ...runtime.prefixArgs,
    "-m",
    "pip",
    "install",
    "-r",
    requirementsPath,
  ]);

  if (!hasSuccess(install)) {
    const hint = trimToOneLine(install.stderr) || trimToOneLine(install.stdout);
    warn(
      `Python dependency installation failed${hint ? `: ${hint}` : "."} You can retry manually with "${runtime.display} -m pip install -r \"AI Employee Policy Assistant/requirements.txt\"".`,
    );
    return;
  }

  log("Python dependencies installed");
}

try {
  main();
} catch (error) {
  const message =
    error instanceof Error ? error.message : "Unknown setup error.";
  warn(`Python dependency setup skipped: ${message}`);
}
