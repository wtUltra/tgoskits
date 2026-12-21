#!/usr/bin/env node
// Deterministic L3 interactive PTY TUI suite for Gemini CLI (@google/gemini-cli 0.73.0).
// Drives interactive `gemini` over a real /dev/ptmx PTY (via pty-bridge):
//   1. Answers terminal capability queries (CPR, DA1, DA2, Kitty keyboard, OSC 10/11).
//   2. Turn 1: sends prompt -> mock triggers write_file + returns L3_TURN1_ACK -> verifies TUI output & disk artifact.
//   3. Triggers kernel TIOCSWINSZ resize (120x40 -> 100x30) -> verifies SIGWINCH survival & redraw.
//   4. Turn 2: sends second prompt -> verifies multi-turn conversation history includes Turn 1 -> returns L3_TURN2_ACK.
//   5. Ctrl-C draft clear: types draft text -> sends 0x03 -> verifies process stays alive.
//   6. Clean exit: sends /quit -> verifies exit code 0.

import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const GEMINI_BIN = process.env.GEMINI_BIN || "/usr/local/bin/gemini";
const PTY_BRIDGE = process.env.PTY_BRIDGE || "/usr/local/bin/gemini-pty-bridge";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const PLATFORM_TAG = process.env.GEMINI_SUITE_PLATFORM || `${os.platform()}-${os.release()}`;
const WAIT_TIMEOUT_MS = Number(process.env.GEMINI_L3_WAIT_MS || "45000");

const PROMPT_1 = "L3_PROMPT_ONE";
const PROMPT_2 = "L3_PROMPT_TWO";
const TURN1_ACK = "L3_TURN1_ACK_STARRY";
const TURN2_ACK = "L3_TURN2_ACK_STARRY";
const DRAFT_TEXT = "L3_DRAFT_ABORT_ME";

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function stripAnsi(s) {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?<>!=]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r/g, "");
}

function makeResponse(parts) {
  return {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 20, totalTokenCount: 40 },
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
        ui: {
          hideBanner: false,
          hideTips: true,
        },
        telemetry: { enabled: false },
        privacy: { usageStatisticsEnabled: false },
      },
      null,
      2
    )
  );
}

function flattenContentsText(body) {
  const contents = body?.contents || [];
  const pieces = [];
  for (const c of contents) {
    const role = c?.role || "";
    for (const p of c?.parts || []) {
      if (typeof p?.text === "string") pieces.push(`${role}:${p.text}`);
      if (p?.functionResponse) pieces.push(`${role}:fnresp:${JSON.stringify(p.functionResponse)}`);
    }
  }
  return pieces.join("\n");
}

function startL3MockServer() {
  const state = {
    requests: 0,
    turn1ToolSent: false,
    turn1AckSent: false,
    turn2AckSent: false,
    turn2HistoryVerified: false,
    lastBodies: [],
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      state.requests += 1;
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed = {};
      try {
        parsed = JSON.parse(raw);
      } catch {}

      const allText = flattenContentsText(parsed);
      state.lastBodies.push({ url: req.url, snippet: allText.slice(-300) });
      console.log(`[L3-MOCK] req #${state.requests}: ${req.method} ${req.url}`);

      let payload;
      // Ignore auxiliary/non-chat requests (like model check / title generation) safely
      if ((req.url || "").includes("countTokens")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ totalTokens: 32 }));
        return;
      }

      const hasP1 = allText.includes(PROMPT_1);
      const hasP2 = allText.includes(PROMPT_2);
      const hasWriteResp = allText.includes("l3_note.txt") && allText.includes("fnresp:");
      const hasAck1 = allText.includes(TURN1_ACK);

      if (hasP2) {
        if (hasP1 && hasAck1) {
          state.turn2HistoryVerified = true;
        }
        state.turn2AckSent = true;
        payload = makeResponse([{ text: TURN2_ACK }]);
      } else if (hasP1 && hasWriteResp) {
        state.turn1AckSent = true;
        payload = makeResponse([{ text: TURN1_ACK }]);
      } else if (hasP1 && !state.turn1ToolSent) {
        state.turn1ToolSent = true;
        payload = makeResponse([
          {
            functionCall: {
              name: "write_file",
              args: {
                file_path: "l3_note.txt",
                content: "CREATED_BY_GEMINI_L3_TUI\n",
              },
            },
          },
        ]);
      } else {
        payload = makeResponse([{ text: "AUX_OK" }]);
      }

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
      resolve({
        port: server.address().port,
        state,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function answerTerminalQueries(rawChunk, writeFn, stats) {
  // Handle common CSI/OSC terminal queries emitted by Ink/xterm TUIs
  const patterns = [
    { re: /\x1b\[6n/g, reply: "\x1b[1;1R", kind: "cpr" },
    { re: /\x1b\[0?c/g, reply: "\x1b[?62;22c", kind: "da1" },
    { re: /\x1b\[>0?c/g, reply: "\x1b[>0;276;0c", kind: "da2" },
    { re: /\x1b\[\?u/g, reply: "\x1b[?0u", kind: "kitty" },
    { re: /\x1b\]10;\?(?:\x07|\x1b\\)/g, reply: "\x1b]10;rgb:ffff/ffff/ffff\x07", kind: "osc10" },
    { re: /\x1b\]11;\?(?:\x07|\x1b\\)/g, reply: "\x1b]11;rgb:0000/0000/0000\x07", kind: "osc11" },
  ];
  for (const p of patterns) {
    const matches = rawChunk.match(p.re);
    if (matches) {
      for (let i = 0; i < matches.length; i += 1) {
        writeFn(p.reply);
        stats.total += 1;
        stats.kinds.add(p.kind);
      }
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate, desc, timeoutMs = WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for: ${desc} (after ${timeoutMs}ms)`);
}

async function runL3Tui() {
  const t0 = Date.now();
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-l3-tui-"));
  const homeDir = path.join(baseDir, "home");
  const projDir = path.join(baseDir, "proj");
  const ctrlFifo = path.join(baseDir, "ctrl.fifo");
  console.log("[L3] creating workdirs & ctrl fifo...");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  writeGeminiSettings(homeDir);
  execFileSync("mkfifo", [ctrlFifo]);
  console.log("[L3] ctrl fifo created, starting mock server...");

  const mock = await startL3MockServer();
  console.log(`[L3] mock server listening on 127.0.0.1:${mock.port}, spawning pty-bridge...`);
  let rawOut = "";
  let cleanOut = "";
  let bridgeErr = "";
  const queryStats = { total: 0, kinds: new Set() };
  let childExited = false;
  let exitCode = null;
  let exitSignal = null;

  const isJs = GEMINI_BIN.endsWith(".js");
  const bridgeArgs = isJs
    ? ["40", "120", ctrlFifo, process.execPath, GEMINI_BIN, "-m", GEMINI_MODEL, "--yolo", "--skip-trust"]
    : ["40", "120", ctrlFifo, GEMINI_BIN, "-m", GEMINI_MODEL, "--yolo", "--skip-trust"];

  const child = spawn(PTY_BRIDGE, bridgeArgs, {
    cwd: projDir,
    env: {
      ...process.env,
      HOME: homeDir,
      GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${mock.port}`,
      GEMINI_API_KEY: "starry-mock-key",
      GEMINI_CLI_NO_RELAUNCH: "true",
      GEMINI_TELEMETRY_ENABLED: "false",
      NO_BROWSER: "true",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      http_proxy: "",
      https_proxy: "",
      ALL_PROXY: "",
      all_proxy: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  // Open ctrl fifo writer after pty-bridge starts (or non-blocking retry)
  let ctrlWriter = null;
  const openCtrl = async () => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      try {
        ctrlWriter = fs.openSync(ctrlFifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
        return;
      } catch {
        await sleep(50);
      }
    }
    throw new Error("Failed to open ctrl fifo writer");
  };

  child.stdout.on("data", (chunk) => {
    const s = chunk.toString("utf8");
    rawOut += s;
    cleanOut += stripAnsi(s);
    answerTerminalQueries(s, (reply) => {
      if (!childExited && child.stdin.writable) child.stdin.write(reply);
    }, queryStats);
  });
  child.stderr.on("data", (chunk) => {
    bridgeErr += chunk.toString("utf8");
  });
  child.on("close", (code, sig) => {
    childExited = true;
    exitCode = code;
    exitSignal = sig;
  });

  try {
    console.log("[L3] opening ctrl fifo writer...");
    await openCtrl();
    console.log("[L3] ctrl fifo writer opened, waiting for TUI prompt...");

    // 1. Wait for interactive TUI input box to actually mount ("Type your message")
    await waitFor(
      () => !childExited && cleanOut.includes("Type your message"),
      "interactive TUI prompt readiness (Type your message)"
    );
    console.log(`[L3] TUI prompt ready (rawLen=${rawOut.length}, queries=${queryStats.total})`);
    await sleep(1500);

    // 2. Turn 1: send prompt, wait for TUI input box to echo it, then press Enter
    console.log("[L3] sending Turn 1 prompt...");
    child.stdin.write(PROMPT_1);
    await waitFor(() => cleanOut.includes(PROMPT_1), "Turn 1 prompt echoed in TUI input");
    await sleep(800);
    console.log("[L3] Turn 1 prompt echoed on screen, pressing Enter...");
    child.stdin.write("\r");

    await waitFor(
      () => mock.state.turn1AckSent && cleanOut.includes(TURN1_ACK),
      "Turn 1 ACK rendered on TUI",
      90000
    );
    console.log("[L3] Turn 1 ACK observed, checking l3_note.txt...");
    const notePath = path.join(projDir, "l3_note.txt");
    assert(fs.existsSync(notePath), "l3_note.txt was not created by Turn 1 write_file");
    const noteBody = fs.readFileSync(notePath, "utf8");
    assert(noteBody === "CREATED_BY_GEMINI_L3_TUI\n", `unexpected l3_note.txt content: ${noteBody}`);

    // 3. Resize PTY from 120x40 -> 100x30 via real TIOCSWINSZ
    console.log("[L3] sending RESIZE 30 100...");
    const lenBeforeResize = rawOut.length;
    fs.writeSync(ctrlWriter, "RESIZE 30 100\n");
    await waitFor(() => bridgeErr.includes("resized to 30x100"), "pty-bridge TIOCSWINSZ resize");
    await waitFor(() => rawOut.length > lenBeforeResize, "TUI redraw bytes after TIOCSWINSZ SIGWINCH", 30000);
    await sleep(1000);
    assert(!childExited, `gemini exited unexpectedly after TIOCSWINSZ resize (code=${exitCode})`);
    const resizedBytes = rawOut.length - lenBeforeResize;
    assert(resizedBytes > 0, "expected non-zero TUI redraw output after TIOCSWINSZ");
    assert(queryStats.total > 0, "expected at least one terminal capability query answered");
    console.log(`[L3] resize verified (resizedBytes=${resizedBytes}), sending Turn 2...`);

    // 4. Turn 2: send second prompt, wait for echo, then Enter; verify multi-turn history & ACK
    child.stdin.write(PROMPT_2);
    await waitFor(() => cleanOut.includes(PROMPT_2), "Turn 2 prompt echoed in TUI input");
    await sleep(800);
    console.log("[L3] Turn 2 prompt echoed, pressing Enter...");
    child.stdin.write("\r");
    await waitFor(
      () => mock.state.turn2AckSent && cleanOut.includes(TURN2_ACK),
      "Turn 2 ACK rendered on TUI",
      90000
    );
    assert(mock.state.turn2HistoryVerified, "Turn 2 request did not carry Turn 1 multi-turn history");
    console.log("[L3] Turn 2 verified, testing Ctrl-C draft clear...");

    // 5. Ctrl-C draft clear & keep-alive
    await sleep(600);
    child.stdin.write(DRAFT_TEXT);
    await waitFor(() => cleanOut.includes(DRAFT_TEXT), "draft text echoed in TUI input");
    await sleep(600);
    child.stdin.write("\x03");
    await sleep(1500);
    assert(!childExited, `gemini exited on single Ctrl-C draft clear (code=${exitCode})`);
    console.log("[L3] Ctrl-C keep-alive verified, sending /quit...");

    // 6. Clean exit via /quit
    child.stdin.write("/quit");
    await waitFor(() => cleanOut.includes("/quit"), "/quit echoed in TUI input");
    await sleep(800);
    child.stdin.write("\r");

    await waitFor(() => childExited, "clean exit after /quit", 60000);
    assert(exitCode === 0, `expected exit code 0 after /quit, got code=${exitCode} sig=${exitSignal}`);

    const ms = Date.now() - t0;
    const kinds = Array.from(queryStats.kinds).sort().join(",") || "none";
    console.log(
      `L3_MATRIX_ROW: D6_TUI|PASS|${ms}ms|queries=${queryStats.total}(${kinds}) resized_bytes=${resizedBytes} turns=2 history=ok ctrlc=alive quit=0`
    );
    console.log(`L3_SUMMARY: passed=1/1 failed=0 platform=${PLATFORM_TAG}`);
    console.log("STARRY_GEMINI_CLI_L3_PASSED");
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = (err?.message || String(err)).replace(/\s+/g, " ").slice(0, 260);
    console.log("L3_DIAG_ERROR:", msg);
    console.log("L3_DIAG_BRIDGE_STDERR:", bridgeErr.replace(/\n/g, " | "));
    console.log("L3_DIAG_MOCK_STATE:", JSON.stringify(mock.state));
    console.log("L3_DIAG_HAS_PROMPT1_ON_SCREEN:", cleanOut.includes(PROMPT_1));
    console.log("L3_DIAG_CLEAN_TAIL_BEGIN");
    console.log(cleanOut.slice(-1800));
    console.log("L3_DIAG_CLEAN_TAIL_END");
    await sleep(500);
    console.log(`L3_MATRIX_ROW: D6_TUI|FAIL|${ms}ms|${msg}`);
    console.log("STARRY_GEMINI_CLI_L3_FAILED");
    if (!childExited) child.kill("SIGKILL");
    process.exitCode = 1;
  } finally {
    if (ctrlWriter !== null) {
      try { fs.closeSync(ctrlWriter); } catch {}
    }
    await mock.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

runL3Tui();
