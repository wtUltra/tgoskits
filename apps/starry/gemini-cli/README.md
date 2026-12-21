# StarryOS Gemini CLI App（L1–L3 离线/非交互/交互式 PTY TUI 验证套件）

本目录在 StarryOS `x86_64` QEMU（无 KVM）上适配 `@google/gemini-cli`（锁定 `0.73.0` 纯 JS 打包版，SHA-256 校验），实现 **Level 1 离线启动**、**Level 2 五大功能维度非交互工具调用** 与 **Level 3 真实 `/dev/ptmx` PTY 交互式 TUI 多轮对话**，且全部测试脚本支持在 Linux 宿主机与 StarryOS 客机上同源运行对比。

## 1. 实现组成

1. **资产与运行时注入（[prebuild.sh](prebuild.sh)）**：
   - 下载并校验 `@google/gemini-cli@0.73.0` tarball，缓存至 `target/gemini-cli/assets/0.73.0/`，展开至 `/usr/local/lib/gemini-cli/package/` 并提供 `/usr/local/bin/gemini` 包装入口。
   - 基于 Alpine `v3.23` 离线缓存安装 `nodejs`（Node 24 LTS）、`icu-data-full`、`bash`、`ripgrep`、`curl` 及其共享库闭包与 ICU 数据表。
   - 使用 `x86_64-linux-musl-gcc -static` 将 [tests/pty-bridge.c](tests/pty-bridge.c) 编译为静态无依赖的 `/usr/local/bin/gemini-pty-bridge`，提供真实 `/dev/ptmx` + `TIOCSCTTY` + `TIOCSWINSZ` 驱动。
2. **Level 1 离线运行（`gemini-cli-offline-smoke.sh`）**：
   - 核验 `node`（v24.24.0）、`bash`、`rg`、`curl`、`git`、`gcc` 以及 `gemini --version`（`0.73.0`）与 `gemini --help`（含 `--prompt`/`--yolo`/`--skip-trust`），输出 `STARRY_GEMINI_CLI_L1_PASSED`。
3. **Level 2 非交互五维功能套件（[tests/gemini-l2-suite.mjs](tests/gemini-l2-suite.mjs)）**：
   - 进程内启动 loopback HTTP/1.1 + SSE Mock Gemini API 服务，通过 `GOOGLE_GEMINI_BASE_URL` 驱动 `gemini -m gemini-2.5-flash --yolo --skip-trust -p ...`，每项均校验真实磁盘/进程/Git/HTTP 副作用：
     - `D1_FS`：`write_file` → `read_file` → `replace` → `read_file` + 磁盘逐字节校验；
     - `D2_SHELL`：`write_file` `hello.c` → `run_shell_command`（`gcc -Wall -Wextra -Werror` 编译运行）+ 失败退出码 `7` 与 stderr 回传恢复 + 独立执行产物校验；
     - `D3_SEARCH`：`list_directory`、`glob`、`grep_search` 与 `rg -n` 交叉验证命中集及 `.gitignore` 过滤；
     - `D4_GIT`：`git init/add/commit` → `replace` → `git diff/commit/log/status` + 独立核验双提交与洁净状态；
     - `D5_NET`：独立本地 HTTP 服务（`GET /health` + `POST /echo` 自定义请求头）与服务端实测命中计数校验。
4. **Level 3 交互式 PTY TUI 多轮对话（[tests/gemini-l3-suite.mjs](tests/gemini-l3-suite.mjs) + [tests/pty-bridge.c](tests/pty-bridge.c)）**：
   - 在真实 `120x40` PTY 上启动交互式 `gemini`，自动应答终端能力查询（`CPR`、`DA1`、`Kitty keyboard`、`OSC 11`）；
   - Turn 1 发送提示词并触发 `write_file` 落盘 `l3_note.txt` 与 TUI 渲染校验；
   - 通过控制通道触发真实内核 `ioctl(TIOCSWINSZ)` 缩放为 `100x30`，验证 `SIGWINCH` 重绘输出与存活；
   - Turn 2 发送第二轮提示词，校验 Mock 服务端收到的 `contents` 完整保留 Turn 1 历史上下文；
   - 发送草稿文本后触发单次 `Ctrl-C`（`0x03`）验证 TUI 保活，最后发送 `/quit` 验证退出码 `0`。

## 2. Linux vs StarryOS 实测对比

| 阶段 / 维度 | 覆盖行为与断言 | Linux 宿主机耗时 | StarryOS `x86_64` QEMU (TCG) 耗时 | 结果 |
| --- | --- | --- | --- | --- |
| L1 离线 | `node` / `bash` / `rg` / `curl` / `git` / `gcc` / `gemini --version --help` | < 1s | ~74s（含启动） | PASS |
| L2 `D1_FS` | `write_file` → `read_file` → `replace` → `read_file` + 磁盘校验 | 788 ms | 34.7 s | PASS |
| L2 `D2_SHELL` | `write_file` + `gcc` 编译运行 + 退出码 `7` 错误恢复 | 1122 ms | 59.8 s | PASS |
| L2 `D3_SEARCH` | `list_directory` + `glob` + `grep_search` + `rg -n` + `.gitignore` | 1082 ms | 49.4 s | PASS |
| L2 `D4_GIT` | `git init/commit` + `replace` + `git diff/commit/log/status` | 1048 ms | 60.5 s | PASS |
| L2 `D5_NET` | Loopback HTTP `GET /health` + `POST /echo` 自定义头与命中计数 | 1021 ms | 55.3 s | PASS |
| L3 `D6_TUI` | 4 类终端查询 + Turn 1 落盘 + `TIOCSWINSZ` 重绘 + Turn 2 历史 + `Ctrl-C` + `/quit` | 13.7 s（重绘 2748 B） | 72.2 s（重绘 4626 B） | PASS |

## 3. 运行方式

```bash
# 完整 L1 + L2 + L3 端到端验证
cargo xtask starry app qemu -t gemini-cli --arch x86_64

# 快速 L1 + L3 交互式 PTY TUI 专项验证
cargo xtask starry app qemu -t gemini-cli --arch x86_64 --qemu-config qemu-x86_64-l3.toml
```

## 4. 实测暴露的 StarryOS 内核问题

在 L3 退出大帧输出阶段，StarryOS 内核日志捕获到 8 次 `starry_kernel::pseudofs::dev::tty::pty:279 Discarding N bytes written to pty`（累计静默丢弃 5,612 字节输出）。该问题已拆分至独立内核修复分支进行根因修复与通用回归测试。
