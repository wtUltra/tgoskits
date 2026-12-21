#!/usr/bin/env node
// Deterministic L2 functional suite for Gemini CLI (@google/gemini-cli 0.73.0).
// Runs identically on Linux host (oracle) and StarryOS guest using an in-process
// loopback Mock Gemini SSE server and real filesystem/process/git/HTTP checks.

import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const GEMINI_BIN = process.env.GEMINI_BIN || "/usr/local/bin/gemini";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const PLATFORM_TAG = process.env.GEMINI_SUITE_PLATFORM || `${os.platform()}-${os.release()}`;
const CASE_TIMEOUT_MS = Number(process.env.GEMINI_CASE_TIMEOUT_MS || "180000");

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

function makeResponse(parts) {
  return {
    candidates: [
      {
        content: {
          role: "model",
          parts,
        },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: 16,
      candidatesTokenCount: 16,
      totalTokenCount: 32,
    },
  };
}

function writeGeminiSettings(homeDir) {
  const dir = path.join(homeDir, ".gemini");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "settings.json"),
    JSON.stringify(
      {
        security: {
          auth: { selectedType: "gemini-api-key" },
          folderTrust: { enabled: false },
        },
        general: {
          enableAutoUpdate: false,
          checkForUpdates: false,
        },
        telemetry: { enabled: false },
        privacy: { usageStatisticsEnabled: false },
      },
      null,
      2
    )
  );
}

function extractLastFunctionResponse(body) {
  const contents = body?.contents || [];
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const parts = contents[i]?.parts || [];
    for (const part of parts) {
      if (part?.functionResponse) {
        return part.functionResponse;
      }
    }
  }
  return null;
}

function startMockGeminiServer(steps) {
  const requests = [];
  let idx = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed = {};
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = {};
      }
      const lastResp = extractLastFunctionResponse(parsed);
      requests.push({
        method: req.method,
        url: req.url,
        lastFunctionResponse: lastResp,
      });

      const step = steps[idx] || { parts: [{ text: "UNEXPECTED_EXTRA_TURN" }] };
      idx += 1;

      if (typeof step.onRequest === "function") {
        try {
          step.onRequest(parsed, lastResp);
        } catch (err) {
          step.validationError = err;
        }
      }

      const payload = makeResponse(step.parts);
      if ((req.url || "").includes("streamGenerateContent")) {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.end(`data: ${JSON.stringify(payload)}\n\n`);
      } else {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        requests,
        getTurnCount: () => idx,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function runGeminiPrompt({ cwd, homeDir, port, prompt }) {
  return new Promise((resolve, reject) => {
    const isJs = GEMINI_BIN.endsWith(".js");
    const cmd = isJs ? process.execPath : GEMINI_BIN;
    const args = isJs
      ? [GEMINI_BIN, "-m", GEMINI_MODEL, "--yolo", "--skip-trust", "-p", prompt]
      : ["-m", GEMINI_MODEL, "--yolo", "--skip-trust", "-p", prompt];

    const env = {
      ...process.env,
      HOME: homeDir,
      GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`,
      GEMINI_API_KEY: "starry-mock-key",
      GEMINI_CLI_NO_RELAUNCH: "true",
      GEMINI_TELEMETRY_ENABLED: "false",
      NO_BROWSER: "true",
      TERM: "xterm-256color",
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      http_proxy: "",
      https_proxy: "",
      ALL_PROXY: "",
      all_proxy: "",
    };

    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`gemini timed out after ${CASE_TIMEOUT_MS}ms\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    }, CASE_TIMEOUT_MS);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function runScenario(id, fn) {
  const t0 = Date.now();
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `gemini-${id.toLowerCase()}-`));
  const homeDir = path.join(baseDir, "home");
  const projDir = path.join(baseDir, "proj");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  writeGeminiSettings(homeDir);

  try {
    const detail = await fn({ baseDir, homeDir, projDir });
    const ms = Date.now() - t0;
    console.log(`L2_MATRIX_ROW: ${id}|PASS|${ms}ms|${detail}`);
    return { id, ok: true, ms, detail };
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = (err && err.message ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 240);
    console.log(`L2_MATRIX_ROW: ${id}|FAIL|${ms}ms|${msg}`);
    console.error(`[${id}] error detail:`, err);
    return { id, ok: false, ms, detail: msg };
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

async function testD1Fs({ homeDir, projDir }) {
  const observed = {};
  const steps = [
    {
      parts: [
        {
          functionCall: {
            name: "write_file",
            args: {
              file_path: "notes/report.txt",
              content: "alpha=1\nbeta=2\ngamma=3\n",
            },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.write = JSON.stringify(resp);
      },
      parts: [
        {
          functionCall: {
            name: "read_file",
            args: { file_path: "notes/report.txt" },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.read1 = JSON.stringify(resp);
      },
      parts: [
        {
          functionCall: {
            name: "replace",
            args: {
              file_path: "notes/report.txt",
              instruction: "Update beta value from 2 to 42",
              old_string: "beta=2",
              new_string: "beta=42",
            },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.replace = JSON.stringify(resp);
      },
      parts: [
        {
          functionCall: {
            name: "read_file",
            args: { file_path: "notes/report.txt" },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.read2 = JSON.stringify(resp);
      },
      parts: [{ text: "D1_FS_DONE" }],
    },
  ];

  const mock = await startMockGeminiServer(steps);
  try {
    const res = await runGeminiPrompt({
      cwd: projDir,
      homeDir,
      port: mock.port,
      prompt: "Create, read, edit, and verify notes/report.txt.",
    });
    assert(res.code === 0, `exit code=${res.code} stderr=${res.stderr}`);
    assert(res.stdout.includes("D1_FS_DONE"), `missing final text: ${res.stdout}`);
    assert(mock.getTurnCount() === 5, `expected 5 turns, got ${mock.getTurnCount()}`);
    assert(observed.read1.includes("beta=2"), `read1 missing beta=2: ${observed.read1}`);
    assert(observed.read2.includes("beta=42"), `read2 missing beta=42: ${observed.read2}`);
    const onDisk = fs.readFileSync(path.join(projDir, "notes", "report.txt"), "utf8");
    assert(onDisk === "alpha=1\nbeta=42\ngamma=3\n", `unexpected disk content: ${JSON.stringify(onDisk)}`);
    return `turns=${mock.getTurnCount()} bytes=${onDisk.length}`;
  } finally {
    await mock.close();
  }
}

async function testD2Shell({ homeDir, projDir }) {
  const observed = {};
  const steps = [
    {
      parts: [
        {
          functionCall: {
            name: "write_file",
            args: {
              file_path: "hello.c",
              content: '#include <stdio.h>\nint main(void){puts("GEMINI_L2_HELLO_OK");return 0;}\n',
            },
          },
        },
      ],
    },
    {
      parts: [
        {
          functionCall: {
            name: "run_shell_command",
            args: {
              command: "gcc -Wall -Wextra -Werror hello.c -o hello && ./hello",
            },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.buildRun = JSON.stringify(resp);
      },
      parts: [
        {
          functionCall: {
            name: "run_shell_command",
            args: {
              command: "sh -c 'echo STARRY_ERR_PROBE >&2; exit 7'",
            },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.failCmd = JSON.stringify(resp);
      },
      parts: [{ text: "D2_SHELL_DONE" }],
    },
  ];

  const mock = await startMockGeminiServer(steps);
  try {
    const res = await runGeminiPrompt({
      cwd: projDir,
      homeDir,
      port: mock.port,
      prompt: "Write hello.c, compile and run it, then probe command failure recovery.",
    });
    assert(res.code === 0, `exit code=${res.code} stderr=${res.stderr}`);
    assert(res.stdout.includes("D2_SHELL_DONE"), `missing final text: ${res.stdout}`);
    assert(observed.buildRun.includes("GEMINI_L2_HELLO_OK"), `shell output missing marker: ${observed.buildRun}`);
    assert(observed.failCmd.includes("STARRY_ERR_PROBE"), `stderr missing from failed command: ${observed.failCmd}`);
    assert(observed.failCmd.includes("7"), `exit status 7 missing from failed command: ${observed.failCmd}`);
    const binPath = path.join(projDir, "hello");
    assert(fs.existsSync(binPath), "compiled binary hello missing on disk");
    const directOut = execFileSync(binPath, { encoding: "utf8" }).trim();
    assert(directOut === "GEMINI_L2_HELLO_OK", `direct binary output mismatch: ${directOut}`);
    return `turns=${mock.getTurnCount()} direct_exec=ok`;
  } finally {
    await mock.close();
  }
}

async function testD3Search({ homeDir, projDir }) {
  execFileSync("git", ["init", "-q"], { cwd: projDir });
  fs.mkdirSync(path.join(projDir, "src", "core"), { recursive: true });
  fs.mkdirSync(path.join(projDir, "ignored_dir"), { recursive: true });
  fs.writeFileSync(path.join(projDir, ".gitignore"), "ignored_dir/\n");
  fs.writeFileSync(path.join(projDir, "src", "main.rs"), "fn main() { /* NEEDLE_ALPHA_77 */ }\n");
  fs.writeFileSync(path.join(projDir, "src", "core", "lib.rs"), "pub const K: &str = \"NEEDLE_ALPHA_77\";\n");
  fs.writeFileSync(path.join(projDir, "ignored_dir", "skip.rs"), "// NEEDLE_ALPHA_77 should be ignored\n");

  const observed = {};
  const steps = [
    {
      parts: [
        {
          functionCall: {
            name: "list_directory",
            args: { dir_path: "src" },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.listDir = JSON.stringify(resp);
      },
      parts: [
        {
          functionCall: {
            name: "glob",
            args: { pattern: "**/*.rs" },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.glob = JSON.stringify(resp);
      },
      parts: [
        {
          functionCall: {
            name: "grep_search",
            args: { pattern: "NEEDLE_ALPHA_77" },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.grep = JSON.stringify(resp);
      },
      parts: [
        {
          functionCall: {
            name: "run_shell_command",
            args: { command: "rg -n NEEDLE_ALPHA_77 src" },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.rg = JSON.stringify(resp);
      },
      parts: [{ text: "D3_SEARCH_DONE" }],
    },
  ];

  const mock = await startMockGeminiServer(steps);
  try {
    const res = await runGeminiPrompt({
      cwd: projDir,
      homeDir,
      port: mock.port,
      prompt: "Inspect src, glob Rust files, and search NEEDLE_ALPHA_77.",
    });
    assert(res.code === 0, `exit code=${res.code} stderr=${res.stderr}`);
    assert(res.stdout.includes("D3_SEARCH_DONE"), `missing final text: ${res.stdout}`);
    assert(observed.listDir.includes("main.rs"), `list_directory missing main.rs: ${observed.listDir}`);
    assert(observed.glob.includes("main.rs") && observed.glob.includes("lib.rs"), `glob missing targets: ${observed.glob}`);
    assert(!observed.glob.includes("skip.rs"), `glob leaked gitignored file: ${observed.glob}`);
    assert(observed.grep.includes("main.rs") && observed.grep.includes("lib.rs"), `grep_search missing matches: ${observed.grep}`);
    assert(!observed.grep.includes("skip.rs"), `grep_search leaked gitignored file: ${observed.grep}`);
    assert(observed.rg.includes("src/main.rs:1:") && observed.rg.includes("src/core/lib.rs:1:"), `rg mismatch: ${observed.rg}`);
    return `turns=${mock.getTurnCount()} list+glob+grep+rg=ok`;
  } finally {
    await mock.close();
  }
}

async function testD4Git({ homeDir, projDir }) {
  const observed = {};
  const steps = [
    {
      parts: [
        {
          functionCall: {
            name: "write_file",
            args: {
              file_path: "app.txt",
              content: "version=1\n",
            },
          },
        },
      ],
    },
    {
      parts: [
        {
          functionCall: {
            name: "run_shell_command",
            args: {
              command:
                "git init && git config user.name 'Starry Tester' && git config user.email 'tester@starry.local' && git add app.txt && git commit -m 'init app'",
            },
          },
        },
      ],
    },
    {
      parts: [
        {
          functionCall: {
            name: "replace",
            args: {
              file_path: "app.txt",
              instruction: "Bump version to 2",
              old_string: "version=1",
              new_string: "version=2",
            },
          },
        },
      ],
    },
    {
      parts: [
        {
          functionCall: {
            name: "run_shell_command",
            args: {
              command: "git diff && git commit -am 'bump v2' && git log --oneline",
            },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.gitLog = JSON.stringify(resp);
      },
      parts: [{ text: "D4_GIT_DONE" }],
    },
  ];

  const mock = await startMockGeminiServer(steps);
  try {
    const res = await runGeminiPrompt({
      cwd: projDir,
      homeDir,
      port: mock.port,
      prompt: "Initialize git repo, commit v1, edit to v2, diff and commit v2.",
    });
    assert(res.code === 0, `exit code=${res.code} stderr=${res.stderr}`);
    assert(res.stdout.includes("D4_GIT_DONE"), `missing final text: ${res.stdout}`);
    assert(observed.gitLog.includes("bump v2") && observed.gitLog.includes("init app"), `git log mismatch: ${observed.gitLog}`);
    const count = execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: projDir, encoding: "utf8" }).trim();
    const status = execFileSync("git", ["status", "--short"], { cwd: projDir, encoding: "utf8" }).trim();
    assert(count === "2", `expected 2 commits, got ${count}`);
    assert(status === "", `expected clean git status, got ${status}`);
    return `turns=${mock.getTurnCount()} commits=${count} clean=true`;
  } finally {
    await mock.close();
  }
}

async function testD5Net({ homeDir, projDir }) {
  let healthHits = 0;
  let echoHits = 0;
  let sawHeader = false;
  let sawBody = "";

  const targetServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.method === "GET" && req.url === "/health") {
        healthHits += 1;
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("LOOPBACK_HEALTH_OK\n");
      } else if (req.method === "POST" && req.url === "/echo") {
        echoHits += 1;
        sawHeader = req.headers["x-starry-probe"] === "gemini-net-check";
        sawBody = body;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ echoed: body, ok: sawHeader }));
      } else {
        res.writeHead(404);
        res.end("missing");
      }
    });
  });

  await new Promise((resolve, reject) => {
    targetServer.on("error", reject);
    targetServer.listen(0, "127.0.0.1", resolve);
  });
  const targetPort = targetServer.address().port;

  const observed = {};
  const steps = [
    {
      parts: [
        {
          functionCall: {
            name: "run_shell_command",
            args: {
              command: `curl -fsS http://127.0.0.1:${targetPort}/health && curl -fsS -X POST -H 'X-Starry-Probe: gemini-net-check' -d 'ping-starry' http://127.0.0.1:${targetPort}/echo`,
            },
          },
        },
      ],
    },
    {
      onRequest: (_body, resp) => {
        observed.net = JSON.stringify(resp);
      },
      parts: [{ text: "D5_NET_DONE" }],
    },
  ];

  const mock = await startMockGeminiServer(steps);
  try {
    const res = await runGeminiPrompt({
      cwd: projDir,
      homeDir,
      port: mock.port,
      prompt: "Probe local loopback HTTP health and echo endpoints via curl.",
    });
    assert(res.code === 0, `exit code=${res.code} stderr=${res.stderr}`);
    assert(res.stdout.includes("D5_NET_DONE"), `missing final text: ${res.stdout}`);
    assert(observed.net.includes("LOOPBACK_HEALTH_OK"), `missing health output: ${observed.net}`);
    assert(observed.net.includes("ping-starry"), `missing echo output: ${observed.net}`);
    assert(healthHits === 1 && echoHits === 1, `unexpected hit counts: health=${healthHits} echo=${echoHits}`);
    assert(sawHeader && sawBody === "ping-starry", `header=${sawHeader} body=${sawBody}`);
    return `turns=${mock.getTurnCount()} health=${healthHits} echo=${echoHits}`;
  } finally {
    await mock.close();
    await new Promise((r) => targetServer.close(() => r()));
  }
}

async function main() {
  console.log(`=== Gemini CLI L2 Suite (${PLATFORM_TAG}) ===`);
  const results = [];
  results.push(await runScenario("D1_FS", testD1Fs));
  results.push(await runScenario("D2_SHELL", testD2Shell));
  results.push(await runScenario("D3_SEARCH", testD3Search));
  results.push(await runScenario("D4_GIT", testD4Git));
  results.push(await runScenario("D5_NET", testD5Net));

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`L2_SUMMARY: passed=${passed}/${results.length} failed=${failed} platform=${PLATFORM_TAG}`);
  if (failed > 0) {
    console.log("STARRY_GEMINI_CLI_L2_FAILED");
    process.exit(1);
  }
  console.log("STARRY_GEMINI_CLI_L2_PASSED");
}

main().catch((err) => {
  console.error("FATAL:", err);
  console.log("STARRY_GEMINI_CLI_L2_FAILED");
  process.exit(1);
});
