#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/sched.h>
#include <pthread.h>
#include <stdint.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/ipc.h>
#include <sys/shm.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <unistd.h>

/* QA only: this executable replaces ffprobe inside an ephemeral test container.
 * The production helper has no probe mode or alternative executable hook. */
static void check(int ok, const char *name) {
    if (!ok) { fprintf(stderr, "FAIL %s errno=%d\n", name, errno); exit(1); }
    printf("PASS %s\n", name);
}
/* ABI of Linux sched_attr, including utilization clamps.
 * Kept local to avoid conflicting Linux and libc sched_param definitions.
 */
struct qa_sched_attr {
    uint32_t size;
    uint32_t policy;
    uint64_t flags;
    int32_t nice;
    uint32_t priority;
    uint64_t runtime;
    uint64_t deadline;
    uint64_t period;
    uint32_t util_min;
    uint32_t util_max;
};

_Static_assert(sizeof(struct qa_sched_attr) == 56,
               "Unexpected sched_attr ABI");

static void check_scheduler(pid_t target, int unconfined) {
    struct qa_sched_attr before = {0};
    struct qa_sched_attr after = {0};
    struct qa_sched_attr request = {0};

    check(target > 1 && target != getpid(),
          "scheduler target is another QA process");

    check(syscall(SYS_sched_getattr, target, &before,
                  sizeof(before), 0) == 0,
          "peer scheduler attributes readable");

    check(before.policy == SCHED_OTHER &&
          before.nice < 19,
          "peer scheduler supports controlled nice change");

    request.size = sizeof(request);
    request.policy = SCHED_OTHER;
    request.nice = before.nice + 1;

    errno = 0;
    long result = syscall(SYS_sched_setattr,
                          target, &request, 0);
    int observed_errno = errno;

    if (unconfined) {
        check(result == 0,
              "unconfined sched_setattr allowed");
    } else {
        check(result == -1 && observed_errno == EPERM,
              "foreign sched_setattr denied");
    }

    check(syscall(SYS_sched_getattr, target, &after,
                  sizeof(after), 0) == 0,
          "peer scheduler attributes rechecked");

    if (unconfined) {
        check(after.nice == request.nice &&
              after.policy == before.policy,
              "unconfined scheduler change observed");
    } else {
        check(after.policy == before.policy &&
              after.nice == before.nice &&
              after.priority == before.priority &&
              after.flags == before.flags &&
              after.runtime == before.runtime &&
              after.deadline == before.deadline &&
              after.period == before.period &&
              after.util_min == before.util_min &&
              after.util_max == before.util_max,
              "peer scheduler attributes unchanged");
    }
}

static void denied_read(const char *path, const char *name) {
    errno = 0;
    int fd = open(path, O_RDONLY);
    check(fd == -1 && errno == EACCES, name);
}
static void *thread(void *peer) {
    denied_read(peer, "thread cannot read peer");
    errno = 0;
    check(socket(AF_UNIX, SOCK_STREAM, 0) == -1 && errno == EPERM, "thread socket denied");
    return NULL;
}
int main(int argc, char **argv) {
    if (argc == 3 && strcmp(argv[1], "--sched-control") == 0) {
        check_scheduler((pid_t)strtol(argv[2], NULL, 10), 1);
        puts("PREVIEW_SCHEDULER_CONTROL_PASS");
        return 0;
    }

    check(argc == 4, "probe arguments");
    int descriptors_closed = 1;
    for (int i = 3; i < 256; i++) {
        errno = 0;
        if (fcntl(i, F_GETFD) != -1 || errno != EBADF) descriptors_closed = 0;
    }
    check(descriptors_closed, "all inherited descriptors closed");
    int fd = open(argv[1], O_RDONLY);
    char data[8] = {0};
    check(fd >= 0 && read(fd, data, sizeof(data)) == 3 && memcmp(data, "own", 3) == 0, "own input readable");
    close(fd);
    fd = open("output", O_CREAT | O_EXCL | O_WRONLY, 0600);
    check(fd >= 0 && write(fd, "ok", 2) == 2, "own output writable");
    close(fd);
    check(unlink("output") == 0, "own output removable");
    denied_read(argv[2], "peer input denied");
    errno = 0;
    check(link(argv[2], "peer-hardlink") == -1 && (errno == EXDEV || errno == EACCES), "peer hardlink denied");
    errno = 0;
    check(symlink(argv[2], "peer-symlink") == -1 && errno == EACCES, "peer symlink creation denied");
    char parent[96];
    pid_t parent_pid = (pid_t)strtol(argv[3], NULL, 10);
    snprintf(parent, sizeof(parent), "/proc/%ld/environ", (long)parent_pid);
    denied_read(parent, "parent environ denied");
    denied_read("/app/node_modules/typescript/package.json", "application code denied");
    denied_read("/run/homecloud-preview/qa-secret", "IPC directory denied");
    errno = 0;
    check(socket(AF_UNIX, SOCK_STREAM, 0) == -1 && errno == EPERM, "UDS socket denied");
    int pair[2]; errno = 0;
    check(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == -1 && errno == EPERM, "socketpair denied");
    errno = 0;
    check(connect(-1, NULL, 0) == -1 && errno == EPERM, "connect denied before fd lookup");
    errno = 0;
    check(kill(parent_pid, 0) == -1 && errno == EPERM, "parent kill denied");
    check_scheduler(parent_pid, 0);
    errno = 0;
    check(syscall(SYS_tgkill, parent_pid, parent_pid, 0) == -1 && errno == EPERM, "foreign tgkill denied");
    check(syscall(SYS_tgkill, getpid(), getpid(), 0) == 0, "self tgkill allowed");
    errno = 0;
    check(syscall(SYS_ptrace, 0, 0, 0, 0) == -1 && errno == EPERM, "ptrace denied");
    errno = 0;
    check(syscall(SYS_process_vm_readv, parent_pid, NULL, 0, NULL, 0, 0) == -1 && errno == EPERM, "process_vm_readv denied");
    errno = 0;
    check(syscall(SYS_pidfd_getfd, -1, 0, 0) == -1 && errno == EPERM, "pidfd_getfd denied");
    errno = 0;
    check(fork() == -1 && errno == EPERM, "fork denied");
    errno = 0;
    check(syscall(SYS_clone, SIGCHLD, 0, 0, 0, 0) == -1 && errno == EPERM, "nonthread clone denied");
    errno = 0;
    check(syscall(SYS_clone3, NULL, 0) == -1 && errno == ENOSYS, "clone3 fallback");
    errno = 0;
    check(setsid() == -1 && errno == EPERM, "setsid denied");
    errno = 0;
    check(setpgid(0, 0) == -1 && errno == EPERM, "setpgid denied");
    errno = 0;
    check(chmod(argv[2], 0777) == -1 && errno == EPERM, "foreign chmod denied");
    errno = 0;
    check(fcntl(STDOUT_FILENO, F_SETOWN, parent_pid) == -1 && errno == EPERM, "signal-driven IO ownership denied");
    errno = 0;
    check(syscall(SYS_io_uring_setup, 1, NULL) == -1 && errno == EPERM, "io_uring denied");
    errno = 0;
    check(shmget(IPC_PRIVATE, 4096, IPC_CREAT | 0600) == -1 && errno == EPERM, "SysV shared memory denied");
    errno = 0;
    check(syscall(SYS_msgget, IPC_PRIVATE, IPC_CREAT | 0600) == -1 && errno == EPERM, "SysV message queue denied");
    errno = 0;
    check(syscall(SYS_mq_open, "preview-cross-job", O_CREAT | O_RDWR, 0600, NULL) == -1 && errno == EPERM, "POSIX message queue denied");
    errno = 0;
    check(syscall(SYS_memfd_create, "preview", 0) == -1 && errno == EPERM, "memfd denied");
    errno = 0;
    check(syscall(SYS_execveat, -1, "", NULL, NULL, 0) == -1 && errno == EPERM, "fd exec denied");
    struct rlimit limits;
    check(prlimit(0, RLIMIT_NOFILE, NULL, &limits) == 0, "own limits readable");
    errno = 0;
    check(prlimit(parent_pid, RLIMIT_NOFILE, NULL, &limits) == -1 && errno == EPERM, "foreign limits denied");
    pthread_t tid;
    check(pthread_create(&tid, NULL, thread, argv[2]) == 0, "pthread allowed");
    check(pthread_join(tid, NULL) == 0, "pthread joined");
    char *args[] = { "/bin/sh", "-c", "exit 97", NULL };
    errno = 0;
    check(execve(args[0], args, (char *[]){ NULL }) == -1 && errno == EACCES, "shell exec denied");
    puts("PREVIEW_DECODER_NATIVE_PASS");
    return 0;
}
