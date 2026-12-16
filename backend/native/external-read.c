#define _GNU_SOURCE
#include <node_api.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <limits.h>
#include <math.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <unistd.h>

static napi_value error(napi_env env, int code) {
  napi_throw_error(env, code == EROFS ? "EROFS" : "EEXTERNALREAD",
                   "External library descriptor rejected");
  return NULL;
}

static int read_key(napi_env env, napi_value value, char path[PATH_MAX]) {
  size_t len, copied;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &len) != napi_ok ||
      len == 0 || len >= PATH_MAX ||
      napi_get_value_string_utf8(env, value, path, PATH_MAX, &copied) != napi_ok ||
      copied != len || strlen(path) != len)
    return -1;
  return 0;
}

static bool relative_key(const char *path) {
  for (const char *start = path;;) {
    const char *separator = strchr(start, '/');
    size_t len = separator ? (size_t)(separator - start) : strlen(start);
    if (!len || (len == 1 && start[0] == '.') ||
        (len == 2 && start[0] == '.' && start[1] == '.')) return false;
    if (!separator) return true;
    start = separator + 1;
  }
}

static int descriptor_arg(napi_env env, napi_value value) {
  double n;
  if (napi_get_value_double(env, value, &n) != napi_ok ||
      !isfinite(n) || n < 0 || n > INT_MAX || (double)(int)n != n) return -1;
  return (int)n;
}

static int ro_directory(int fd) {
  struct stat st;
  struct statvfs filesystem;
  if (fstat(fd, &st) < 0 || fstatvfs(fd, &filesystem) < 0) return -1;
  if (!S_ISDIR(st.st_mode)) { errno = ENOTDIR; return -1; }
  if (!(filesystem.f_flag & ST_RDONLY)) { errno = EROFS; return -1; }
  return 0;
}

static napi_value transfer_fd(napi_env env, int fd) {
  napi_value result;
  if (napi_create_int32(env, fd, &result) == napi_ok) return result;
  close(fd);
  return error(env, ENOMEM);
}

static napi_value open_root(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t argc = 1;
  char path[PATH_MAX];
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok ||
      argc != 1 || read_key(env, args[0], path) < 0 ||
      path[0] != '/' || !relative_key(path + 1)) return error(env, EINVAL);

  int base = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
  if (base < 0) return error(env, errno);
  struct open_how how = {
    .flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC,
    .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS,
  };
  int fd = (int)syscall(SYS_openat2, base, path + 1, &how, sizeof(how));
  int failure = errno;
  close(base);
  if (fd < 0) return error(env, failure);
  if (ro_directory(fd) < 0) {
    failure = errno;
    close(fd);
    return error(env, failure);
  }
  return transfer_fd(env, fd);
}

static napi_value mount_id(napi_env env, napi_callback_info info) {
  napi_value args[1], result;
  size_t argc = 1;
  int fd;
  struct statx metadata;
  char id[32];
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok ||
      argc != 1 || (fd = descriptor_arg(env, args[0])) < 0) return error(env, EINVAL);
  if (ro_directory(fd) < 0) return error(env, errno);
  if (statx(fd, "", AT_EMPTY_PATH, STATX_MNT_ID, &metadata) < 0 ||
      !(metadata.stx_mask & STATX_MNT_ID) || !metadata.stx_mnt_id)
    return error(env, ENOTSUP);
  snprintf(id, sizeof(id), "%llu", (unsigned long long)metadata.stx_mnt_id);
  if (napi_create_string_utf8(env, id, NAPI_AUTO_LENGTH, &result) != napi_ok)
    return error(env, ENOMEM);
  return result;
}

static napi_value open_entry(napi_env env, napi_callback_info info) {
  napi_value args[3];
  size_t argc = 3;
  char key[PATH_MAX], fd_name[32];
  int root;
  bool directory;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok ||
      argc != 3 || (root = descriptor_arg(env, args[0])) < 0 ||
      read_key(env, args[1], key) < 0 ||
      napi_get_value_bool(env, args[2], &directory) != napi_ok ||
      (!relative_key(key) && !(directory && strcmp(key, ".") == 0)))
    return error(env, EINVAL);
  if (ro_directory(root) < 0) return error(env, errno);

  struct open_how how = {
    .flags = O_PATH | O_CLOEXEC,
    .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS |
               RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
  };
  int anchor = (int)syscall(SYS_openat2, root, key, &how, sizeof(how));
  if (anchor < 0) return error(env, errno);
  int proc = -1, fd = -1, failure = EPERM;
  struct stat anchored, opened;
  struct statfs proc_fs;
  struct statvfs filesystem;
  if (fstat(anchor, &anchored) < 0 ||
      (directory ? !S_ISDIR(anchored.st_mode) : !S_ISREG(anchored.st_mode)) ||
      (!directory && anchored.st_nlink != 1)) goto done;

  // Reopen only the pinned, already classified object, never its original name.
  proc = open("/proc/self/fd", O_DIRECTORY | O_RDONLY | O_CLOEXEC);
  if (proc < 0 || fstatfs(proc, &proc_fs) < 0 || proc_fs.f_type != PROC_SUPER_MAGIC)
    goto done;
  snprintf(fd_name, sizeof(fd_name), "%d", anchor);
  fd = openat(proc, fd_name, O_RDONLY | O_CLOEXEC | O_NONBLOCK |
                          (directory ? O_DIRECTORY : 0));
  if (fd < 0 || fstat(fd, &opened) < 0 || fstatvfs(fd, &filesystem) < 0 ||
      !(filesystem.f_flag & ST_RDONLY) ||
      opened.st_dev != anchored.st_dev || opened.st_ino != anchored.st_ino ||
      (directory ? !S_ISDIR(opened.st_mode) : (!S_ISREG(opened.st_mode) || opened.st_nlink != 1)))
    goto done;
  failure = 0;
done:
  if (proc >= 0) close(proc);
  close(anchor);
  if (!failure) return transfer_fd(env, fd);
  if (fd >= 0) close(fd);
  return error(env, failure);
}

NAPI_MODULE_INIT() {
  const napi_property_descriptor methods[] = {
    { .utf8name = "openRoot", .method = open_root },
    { .utf8name = "mountId", .method = mount_id },
    { .utf8name = "openEntry", .method = open_entry },
  };
  if (napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]),
                             methods) != napi_ok)
    return error(env, EINVAL);
  return exports;
}
