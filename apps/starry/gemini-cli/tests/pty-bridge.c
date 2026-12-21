// Minimal real-PTY bridge for interactive Gemini CLI L3 verification.
// Uses Linux /dev/ptmx + TIOCSCTTY + TIOCSWINSZ with zero external dependencies.
//
// Usage: pty-bridge <rows> <cols> <ctrl_fifo_path> <cmd> [args...]
//   - stdin  -> written raw to PTY master
//   - PTY master -> written raw to stdout
//   - control pipe (path passed in argv[3], opened O_RDONLY|O_NONBLOCK) accepts lines:
//       RESIZE <rows> <cols>\n   -> ioctl(master_fd, TIOCSWINSZ, &ws)
//       SIGNAL <sig_num>\n       -> kill(-child_pid, sig_num)
//   - exits with child's exit code (or 128 + signal).

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

static int set_nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static void write_all(int fd, const unsigned char *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n > 0) {
            off += (size_t)n;
        } else if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) {
            struct pollfd pfd = { .fd = fd, .events = POLLOUT, .revents = 0 };
            (void)poll(&pfd, 1, 50);
        } else {
            break;
        }
    }
}

static void handle_ctrl_line(int master_fd, pid_t child_pid, const char *line) {
    int a = 0, b = 0;
    if (sscanf(line, "RESIZE %d %d", &a, &b) == 2 && a > 0 && b > 0) {
        struct winsize ws;
        memset(&ws, 0, sizeof(ws));
        ws.ws_row = (unsigned short)a;
        ws.ws_col = (unsigned short)b;
        if (ioctl(master_fd, TIOCSWINSZ, &ws) < 0) {
            fprintf(stderr, "pty-bridge: TIOCSWINSZ(%dx%d) failed: %s\n", a, b, strerror(errno));
        } else {
            fprintf(stderr, "pty-bridge: resized to %dx%d\n", a, b);
        }
    } else if (sscanf(line, "SIGNAL %d", &a) == 1 && a > 0) {
        if (kill(-child_pid, a) < 0) {
            fprintf(stderr, "pty-bridge: kill(-%d, %d) failed: %s\n", (int)child_pid, a, strerror(errno));
        }
    }
}

int main(int argc, char **argv) {
    if (argc < 5) {
        fprintf(stderr, "usage: %s <rows> <cols> <ctrl_fifo> <cmd> [args...]\n", argv[0]);
        return 2;
    }

    int rows = atoi(argv[1]);
    int cols = atoi(argv[2]);
    const char *ctrl_path = argv[3];
    if (rows <= 0 || cols <= 0) {
        fprintf(stderr, "pty-bridge: invalid geometry %dx%d\n", rows, cols);
        return 2;
    }

    int master_fd = posix_openpt(O_RDWR | O_NOCTTY);
    if (master_fd < 0) {
        perror("pty-bridge: posix_openpt");
        return 1;
    }
    if (grantpt(master_fd) < 0) {
        perror("pty-bridge: grantpt");
        return 1;
    }
    if (unlockpt(master_fd) < 0) {
        perror("pty-bridge: unlockpt");
        return 1;
    }
    char slave_name[256];
    if (ptsname_r(master_fd, slave_name, sizeof(slave_name)) != 0) {
        perror("pty-bridge: ptsname_r");
        return 1;
    }

    struct winsize ws;
    memset(&ws, 0, sizeof(ws));
    ws.ws_row = (unsigned short)rows;
    ws.ws_col = (unsigned short)cols;
    if (ioctl(master_fd, TIOCSWINSZ, &ws) < 0) {
        perror("pty-bridge: initial TIOCSWINSZ");
        return 1;
    }

    pid_t pid = fork();
    if (pid < 0) {
        perror("pty-bridge: fork");
        return 1;
    }

    if (pid == 0) {
        close(master_fd);
        if (setsid() < 0) {
            perror("pty-bridge child: setsid");
            _exit(126);
        }
        int slave_fd = open(slave_name, O_RDWR);
        if (slave_fd < 0) {
            perror("pty-bridge child: open slave");
            _exit(126);
        }
        if (ioctl(slave_fd, TIOCSCTTY, 0) < 0) {
            perror("pty-bridge child: TIOCSCTTY");
            _exit(126);
        }
        (void)ioctl(slave_fd, TIOCSWINSZ, &ws);
        if (dup2(slave_fd, STDIN_FILENO) < 0 ||
            dup2(slave_fd, STDOUT_FILENO) < 0 ||
            dup2(slave_fd, STDERR_FILENO) < 0) {
            perror("pty-bridge child: dup2");
            _exit(126);
        }
        if (slave_fd > STDERR_FILENO) {
            close(slave_fd);
        }
        execvp(argv[4], &argv[4]);
        perror("pty-bridge child: execvp");
        _exit(127);
    }

    int ctrl_fd = open(ctrl_path, O_RDONLY | O_NONBLOCK);
    if (ctrl_fd < 0) {
        fprintf(stderr, "pty-bridge: open ctrl %s failed: %s\n", ctrl_path, strerror(errno));
    }

    set_nonblock(master_fd);
    set_nonblock(STDIN_FILENO);

    char ctrl_buf[512];
    size_t ctrl_len = 0;
    int stdin_open = 1;
    int child_exited = 0;
    int status = 0;

    for (;;) {
        if (!child_exited) {
            pid_t w = waitpid(pid, &status, WNOHANG);
            if (w == pid) {
                child_exited = 1;
            }
        }

        struct pollfd pfds[3];
        int nfds = 0;
        pfds[nfds].fd = master_fd;
        pfds[nfds].events = POLLIN | POLLHUP;
        pfds[nfds].revents = 0;
        int idx_master = nfds++;

        int idx_stdin = -1;
        if (stdin_open && !child_exited) {
            pfds[nfds].fd = STDIN_FILENO;
            pfds[nfds].events = POLLIN;
            pfds[nfds].revents = 0;
            idx_stdin = nfds++;
        }

        int idx_ctrl = -1;
        if (ctrl_fd >= 0 && !child_exited) {
            pfds[nfds].fd = ctrl_fd;
            pfds[nfds].events = POLLIN;
            pfds[nfds].revents = 0;
            idx_ctrl = nfds++;
        }

        int rc = poll(pfds, (nfds_t)nfds, child_exited ? 50 : 100);
        if (rc < 0) {
            if (errno == EINTR) continue;
            break;
        }

        int got_master_data = 0;
        if (pfds[idx_master].revents & (POLLIN | POLLHUP)) {
            unsigned char buf[4096];
            for (;;) {
                ssize_t n = read(master_fd, buf, sizeof(buf));
                if (n > 0) {
                    got_master_data = 1;
                    write_all(STDOUT_FILENO, buf, (size_t)n);
                } else if (n < 0 && errno == EINTR) {
                    continue;
                } else {
                    break;
                }
            }
        }

        if (idx_stdin >= 0 && (pfds[idx_stdin].revents & (POLLIN | POLLHUP))) {
            unsigned char buf[1024];
            ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
            if (n > 0) {
                fprintf(stderr, "pty-bridge: stdin->master %zd bytes\n", n);
                write_all(master_fd, buf, (size_t)n);
            } else if (n == 0) {
                fprintf(stderr, "pty-bridge: stdin EOF\n");
                stdin_open = 0;
            }
        }

        if (idx_ctrl >= 0 && (pfds[idx_ctrl].revents & POLLIN)) {
            char tmp[256];
            ssize_t n = read(ctrl_fd, tmp, sizeof(tmp));
            if (n > 0) {
                for (ssize_t i = 0; i < n; i++) {
                    if (tmp[i] == '\n' || ctrl_len + 1 >= sizeof(ctrl_buf)) {
                        ctrl_buf[ctrl_len] = '\0';
                        if (ctrl_len > 0) {
                            handle_ctrl_line(master_fd, pid, ctrl_buf);
                        }
                        ctrl_len = 0;
                    } else {
                        ctrl_buf[ctrl_len++] = tmp[i];
                    }
                }
            }
        }

        if (child_exited && !got_master_data) {
            break;
        }
    }

    if (!child_exited) {
        (void)waitpid(pid, &status, 0);
    }
    if (ctrl_fd >= 0) close(ctrl_fd);
    close(master_fd);

    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return 1;
}
