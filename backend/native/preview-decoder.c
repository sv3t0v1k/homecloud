#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/sched.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#ifdef OFFICE_DECODER
#include <sys/resource.h>
#endif
#include <sys/syscall.h>
#include <unistd.h>

/* Fail closed: Linux 6.2+ Landlock ABI3 (TRUNCATE), native 64-bit ABI only. */
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
#ifndef LANDLOCK_ACCESS_FS_IOCTL_DEV
#define LANDLOCK_ACCESS_FS_IOCTL_DEV (1ULL << 15)
#endif
#ifndef LANDLOCK_ACCESS_FS_RESOLVE_UNIX
#define LANDLOCK_ACCESS_FS_RESOLVE_UNIX (1ULL << 16)
#endif
#ifndef CLOSE_RANGE_CLOEXEC
#define CLOSE_RANGE_CLOEXEC (1U << 2)
#endif
#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error Unsupported preview decoder byte order
#endif
#if defined(__x86_64__)
#define NATIVE_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define NATIVE_ARCH AUDIT_ARCH_AARCH64
#else
#error Unsupported preview decoder architecture
#endif

static void refuse(void) {
    fputs("Preview decoder confinement unavailable\n", stderr);
    exit(125);
}
static void require(int ok) { if (!ok) refuse(); }

static uint64_t handled_fs(int abi) {
    /* Include every known filesystem right supported by this kernel. Newer
     * unknown rights cannot weaken the mandatory ABI3 read/write boundary. */
    uint64_t rights = (1ULL << 15) - 1;
    if (abi >= 5) rights |= LANDLOCK_ACCESS_FS_IOCTL_DEV;
    if (abi >= 9) rights |= LANDLOCK_ACCESS_FS_RESOLVE_UNIX;
    return rights;
}

static void allow_path(int ruleset, const char *path, uint64_t rights, int optional) {
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0 && optional && errno == ENOENT) return;
    require(fd >= 0);
    struct landlock_path_beneath_attr rule = { .allowed_access = rights, .parent_fd = fd };
    require(syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0) == 0);
    require(close(fd) == 0);
}

static void assert_unprivileged(void) {
    uid_t r, e, s; gid_t gr, ge, gs;
    require(getresuid(&r, &e, &s) == 0 && r != 0 && r == e && r == s);
    require(getresgid(&gr, &ge, &gs) == 0 && gr == ge && gr == gs);
    struct __user_cap_header_struct h = { .version = _LINUX_CAPABILITY_VERSION_3, .pid = 0 };
    struct __user_cap_data_struct caps[2] = {{0}, {0}};
    require(syscall(SYS_capget, &h, caps) == 0);
    require(!(caps[0].effective | caps[0].permitted | caps[0].inheritable |
              caps[1].effective | caps[1].permitted | caps[1].inheritable));
    require(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0);
    require(prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) == 0);
}

#define STMT(code, value) ((struct sock_filter)BPF_STMT(code, value))
#define JUMP(code, value, yes, no) ((struct sock_filter)BPF_JUMP(code, value, yes, no))
#define DENY(n) do { append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, (n), 0, 1)); append(STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)); } while (0)
static struct sock_filter filter[384];
static size_t used;
static void append(struct sock_filter entry) { require(used < sizeof(filter) / sizeof(filter[0])); filter[used++] = entry; }

static void restrict_syscalls(void) {
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH, 1, 0));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS));
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)));
#if defined(__x86_64__)
    /* Reject x32, which shares AUDIT_ARCH_X86_64 but has different syscall IDs. */
    append(JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000U, 0, 1));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS));
#endif
    DENY(SYS_socket); DENY(SYS_socketpair); DENY(SYS_connect); DENY(SYS_bind);
    DENY(SYS_listen); DENY(SYS_accept); DENY(SYS_accept4); DENY(SYS_sendto);
    DENY(SYS_recvfrom); DENY(SYS_sendmsg); DENY(SYS_recvmsg); DENY(SYS_sendmmsg);
    DENY(SYS_recvmmsg); DENY(SYS_shutdown); DENY(SYS_setsockopt); DENY(SYS_getsockopt);
    DENY(SYS_getsockname); DENY(SYS_getpeername);
    DENY(SYS_ptrace); DENY(SYS_process_vm_readv); DENY(SYS_process_vm_writev);
    DENY(SYS_pidfd_open); DENY(SYS_pidfd_getfd); DENY(SYS_pidfd_send_signal);
    DENY(SYS_kill); DENY(SYS_tkill); DENY(SYS_rt_sigqueueinfo); DENY(SYS_rt_tgsigqueueinfo);
    DENY(SYS_unshare); DENY(SYS_setns); DENY(SYS_setsid); DENY(SYS_setpgid);
#ifdef SYS_fork
    DENY(SYS_fork);
#endif
#ifdef SYS_vfork
    DENY(SYS_vfork);
#endif
    /* io_uring can issue socket operations without their direct syscalls. */
    DENY(SYS_io_uring_setup); DENY(SYS_io_uring_enter); DENY(SYS_io_uring_register);
    DENY(SYS_bpf); DENY(SYS_perf_event_open); DENY(SYS_userfaultfd); DENY(SYS_kcmp);
    DENY(SYS_process_madvise); DENY(SYS_open_by_handle_at); DENY(SYS_name_to_handle_at);
    DENY(SYS_mount); DENY(SYS_umount2); DENY(SYS_pivot_root); DENY(SYS_chroot);
    DENY(SYS_fsopen); DENY(SYS_fsconfig); DENY(SYS_fsmount); DENY(SYS_move_mount);
    DENY(SYS_open_tree); DENY(SYS_mount_setattr);
    DENY(SYS_add_key); DENY(SYS_request_key); DENY(SYS_keyctl);
    /* The two decoder processes also share an IPC namespace: no ambient
     * SysV/POSIX message or shared-memory channel may connect their jobs. */
    DENY(SYS_shmget); DENY(SYS_shmat); DENY(SYS_shmdt); DENY(SYS_shmctl);
    DENY(SYS_semget); DENY(SYS_semop); DENY(SYS_semtimedop); DENY(SYS_semctl);
    DENY(SYS_msgget); DENY(SYS_msgsnd); DENY(SYS_msgrcv); DENY(SYS_msgctl);
    DENY(SYS_mq_open); DENY(SYS_mq_unlink); DENY(SYS_mq_timedsend); DENY(SYS_mq_timedreceive);
    DENY(SYS_mq_notify); DENY(SYS_mq_getsetattr);
    DENY(SYS_memfd_create); DENY(SYS_execveat);
    DENY(SYS_setpriority); DENY(SYS_sched_setparam); DENY(SYS_sched_setscheduler);
    DENY(SYS_sched_setaffinity); DENY(SYS_ioprio_set);
    DENY(SYS_sched_setattr);
    /* prlimit64(pid=0) is used by libc. Fixed self PID also cannot touch peers. */
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_prlimit64, 0, 7));
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0]) + 4));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 4));
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, (uint32_t)getpid(), 0, 1));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM));
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)));
    DENY(SYS_inotify_init1); DENY(SYS_inotify_add_watch); DENY(SYS_fanotify_init);
    /* Landlock does not mediate chmod/chown/utimes/xattrs on older ABIs. */
#ifdef SYS_chmod
    DENY(SYS_chmod);
#endif
    DENY(SYS_fchmod); DENY(SYS_fchmodat);
#ifdef SYS_fchmodat2
    DENY(SYS_fchmodat2);
#endif
#ifdef SYS_chown
    DENY(SYS_chown); DENY(SYS_lchown);
#endif
    DENY(SYS_fchown); DENY(SYS_fchownat); DENY(SYS_utimensat);
#ifdef SYS_utime
    DENY(SYS_utime); DENY(SYS_utimes);
#endif
#ifdef SYS_futimesat
    DENY(SYS_futimesat);
#endif
    DENY(SYS_setxattr); DENY(SYS_lsetxattr); DENY(SYS_fsetxattr);
    DENY(SYS_removexattr); DENY(SYS_lremovexattr); DENY(SYS_fremovexattr);
    /* Signal-driven I/O can target another process via F_SETOWN. Decoder needs
     * only fd flags/status and advisory record locks, no ownership commands. */
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_fcntl, 0, 8));
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, F_SETOWN, 5, 0));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, F_SETSIG, 4, 0));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, F_SETOWN_EX, 3, 0));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, F_SETLEASE, 2, 0));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, F_NOTIFY, 1, 0));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM));
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)));

    /* clone3's pointer arguments cannot be inspected by classic BPF. libc's
     * pthread implementation falls back to the inspectable clone syscall. */
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone3, 0, 1));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS));
    const uint32_t needed = CLONE_VM | CLONE_SIGHAND | CLONE_THREAD;
    const uint32_t permitted = needed | CLONE_FS | CLONE_FILES | CLONE_SYSVSEM |
        CLONE_SETTLS | CLONE_PARENT_SETTID | CLONE_CHILD_CLEARTID | CLONE_CHILD_SETTID | CLONE_DETACHED;
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 10));
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0]) + 4));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 7));
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])));
    append(STMT(BPF_ALU | BPF_AND | BPF_K, ~permitted));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 4));
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])));
    append(STMT(BPF_ALU | BPF_AND | BPF_K, needed));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, needed, 0, 1));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM));
    /* abort() may tgkill a thread in its own fixed thread group only. */
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_tgkill, 0, 6));
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0]) + 4));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 3));
    append(STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])));
    append(JUMP(BPF_JMP | BPF_JEQ | BPF_K, (uint32_t)getpid(), 0, 1));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM));
    append(STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));
    struct sock_fprog program = { .len = (unsigned short)used, .filter = filter };
    require(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) == 0);
}

static int job_fd(const char *path) {
    static const char prefix[] = "/tmp/hc-preview-";
    require(strncmp(path, prefix, sizeof(prefix) - 1) == 0 && path[sizeof(prefix) - 1]);
    for (const char *p = path + sizeof(prefix) - 1; *p; p++)
        require((*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') ||
                (*p >= '0' && *p <= '9') || *p == '-' || *p == '_');
    int fd = open(path, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    require(fd >= 0);
    struct stat s;
    require(fstat(fd, &s) == 0 && S_ISDIR(s.st_mode) && s.st_uid == getuid() && (s.st_mode & 0777) == 0700);
    return fd;
}

int main(int argc, char **argv) {
    int check = argc == 2 && strcmp(argv[1], "--check") == 0;
#ifdef OFFICE_DECODER
    require(check || (argc >= 3 &&
        (strcmp(argv[2], "/usr/bin/python3") == 0 ||
         strcmp(argv[2], "/usr/lib/libreoffice/program/soffice.bin") == 0 ||
         strcmp(argv[2], "/usr/bin/pdfinfo") == 0 ||
         strcmp(argv[2], "/usr/bin/pdftoppm") == 0)));
    /* The cgroup and parent deadline are independent of these per-process
     * hard limits. No oversized intermediate or crash dump can fill scratch. */
    const struct rlimit filesize = { 8 * 1024 * 1024, 8 * 1024 * 1024 };
    const struct rlimit cpu = { 22, 22 };
    const struct rlimit core = { 0, 0 };
    require(setrlimit(RLIMIT_FSIZE, &filesize) == 0);
    require(setrlimit(RLIMIT_CPU, &cpu) == 0);
    require(setrlimit(RLIMIT_CORE, &core) == 0);
#else
    require(check || (argc >= 3 &&
        (strcmp(argv[2], "/usr/bin/ffmpeg") == 0 || strcmp(argv[2], "/usr/bin/ffprobe") == 0)));
#endif
    assert_unprivileged();
    int abi = (int)syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    require(abi >= 3);
    struct landlock_ruleset_attr attr = { .handled_access_fs = handled_fs(abi) };
    int ruleset = (int)syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
    require(ruleset >= 0);
    if (!check) {
        int directory = job_fd(argv[1]);
        const uint64_t read = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
        struct landlock_path_beneath_attr job = {
            .allowed_access = read | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR |
                LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
                LANDLOCK_ACCESS_FS_REFER | LANDLOCK_ACCESS_FS_TRUNCATE,
            .parent_fd = directory,
        };
#ifdef OFFICE_DECODER
        /* The archive validator and raster consumers may not change inputs. */
        if (strcmp(argv[2], "/usr/lib/libreoffice/program/soffice.bin") != 0)
            job.allowed_access = read;
#endif
        require(syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &job, 0) == 0);
        require(fchdir(directory) == 0 && close(directory) == 0);
        allow_path(ruleset, argv[2], LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_EXECUTE, 0);
        allow_path(ruleset, "/lib", read, 0);
        allow_path(ruleset, "/usr/lib", read, 0);
        /* Exact dynamic loaders, never grant executable access to a directory. */
        const char *loaders[] = { "/lib/ld-musl-x86_64.so.1", "/lib/ld-musl-aarch64.so.1",
            "/lib64/ld-linux-x86-64.so.2", "/lib/ld-linux-aarch64.so.1" };
        for (size_t i = 0; i < sizeof(loaders) / sizeof(loaders[0]); i++)
            allow_path(ruleset, loaders[i], LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_EXECUTE, 1);
        allow_path(ruleset, "/dev/null", LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE, 0);
        allow_path(ruleset, "/dev/urandom", LANDLOCK_ACCESS_FS_READ_FILE, 0);
        /* glibc cache is public; musl needs no /etc access. */
        allow_path(ruleset, "/etc/ld.so.cache", LANDLOCK_ACCESS_FS_READ_FILE, 1);
#ifdef OFFICE_DECODER
        /* No office executable or additional readable resource enters the
         * pre-existing FFmpeg Landlock profile. All file writes remain in the
         * unique job directory and /dev/null, not the shared IPC directory. */
        const char *resources[] = { "/usr/share/fonts", "/usr/share/fontconfig",
            "/etc/fonts", "/var/cache/fontconfig", "/usr/share/libreoffice",
            "/usr/share/icu", "/usr/share/locale", "/usr/share/zoneinfo" };
        for (size_t i = 0; i < sizeof(resources) / sizeof(resources[0]); i++)
            allow_path(ruleset, resources[i], read, 1);
        allow_path(ruleset, "/app/docker/office-package.py", LANDLOCK_ACCESS_FS_READ_FILE, 0);
#endif
    }
    require(syscall(SYS_landlock_restrict_self, ruleset, 0) == 0);
    require(close(ruleset) == 0);
    require(syscall(SYS_close_range, 3U, UINT_MAX, CLOSE_RANGE_CLOEXEC) == 0);
    restrict_syscalls();
    if (check) {
        printf("preview-decoder confinement ABI%d ready\n", abi);
        return 0;
    }
    char home[PATH_MAX + 6], temporary[PATH_MAX + 8];
    require(snprintf(home, sizeof(home), "HOME=%s", argv[1]) > 0);
    require(snprintf(temporary, sizeof(temporary), "TMPDIR=%s", argv[1]) > 0);
#ifdef OFFICE_DECODER
    char config[PATH_MAX + 20], cache[PATH_MAX + 20];
    require(snprintf(config, sizeof(config), "XDG_CONFIG_HOME=%s", argv[1]) > 0);
    require(snprintf(cache, sizeof(cache), "XDG_CACHE_HOME=%s", argv[1]) > 0);
    char *environment[] = { "PATH=/usr/bin:/bin", "LANG=C.UTF-8", home, temporary,
        config, cache, "SAL_USE_VCLPLUGIN=svp", "OMP_NUM_THREADS=1", "MAX_CONCURRENCY=1",
        "SAL_DISABLE_OPENCL=1", "SC_NO_THREADED_CALCULATION=1", NULL };
#else
    char *environment[] = { "PATH=/usr/bin:/bin", "LANG=C", home, temporary, NULL };
#endif
    execve(argv[2], &argv[2], environment);
    refuse();
}
