#define _GNU_SOURCE
#include <node_api.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <math.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <unistd.h>

/* This port has no unlink, rename, or open-existing-for-write operation. */
static napi_value failure(napi_env env, int code) {
  const char *tag = code == EEXIST ? "EEXIST" : code == EROFS ? "EROFS" :
                    code == ENOSPC ? "ENOSPC" : "EEXTERNALPUBLISH";
  napi_throw_error(env, tag, "External library publication refused");
  return NULL;
}
static bool inputs(napi_env env, napi_callback_info info, napi_value *args, size_t count) {
  size_t argc = count;
  return napi_get_cb_info(env, info, &argc, args, NULL, NULL) == napi_ok && argc == count;
}
static int fd_arg(napi_env env, napi_value value) {
  double n;
  return napi_get_value_double(env,value,&n) == napi_ok && isfinite(n) &&
         n >= 0 && n <= INT_MAX && (double)(int)n == n ? (int)n : -1;
}
static bool text_arg(napi_env env, napi_value value, char *out, size_t cap) {
  size_t size, n;
  return napi_get_value_string_utf8(env, value, NULL, 0, &size) == napi_ok &&
         size > 0 && size < cap && napi_get_value_string_utf8(env,value,out,cap,&n) == napi_ok &&
         n == size && strlen(out) == size;
}
static bool relative(const char *text) {
  for (;;) {
    const char *end = strchr(text,'/');
    size_t n = end ? (size_t)(end-text) : strlen(text);
    if (!n || (n == 1 && text[0] == '.') ||
        (n == 2 && text[0] == '.' && text[1] == '.')) return false;
    if (!end) return true;
    text = end + 1;
  }
}
static int writable(int fd, struct stat *st) {
  struct statvfs vfs;
  if (fstat(fd,st) < 0 || fstatvfs(fd,&vfs) < 0) return -1;
  if (!S_ISDIR(st->st_mode)) { errno=ENOTDIR; return -1; }
  if (vfs.f_flag & ST_RDONLY) { errno=EROFS; return -1; }
  return 0;
}
static napi_value take_fd(napi_env env, int fd) {
  napi_value result;
  if (napi_create_int32(env,fd,&result) == napi_ok) return result;
  close(fd);
  return failure(env,ENOMEM);
}
static int open_dir(int base, const char *path, bool relative_root) {
  struct open_how how={
    .flags=O_RDONLY|O_DIRECTORY|O_CLOEXEC,
    .resolve=RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS|
             (relative_root ? RESOLVE_NO_XDEV : 0),
  };
  return (int)syscall(SYS_openat2,base,path,&how,sizeof(how));
}
static napi_value root(napi_env env,napi_callback_info info) {
  napi_value arg;
  char path[PATH_MAX];
  if (!inputs(env,info,&arg,1) || !text_arg(env,arg,path,sizeof(path)) ||
      path[0]!='/' || !relative(path+1)) return failure(env,EINVAL);
  int base=open("/",O_PATH|O_DIRECTORY|O_CLOEXEC);
  if (base<0) return failure(env,errno);
  int fd=open_dir(base,path+1,false), problem=errno;
  close(base);
  if (fd<0) return failure(env,problem);
  struct stat st;
  if (writable(fd,&st)<0) { problem=errno; close(fd); return failure(env,problem); }
  return take_fd(env,fd);
}
static napi_value directory(napi_env env,napi_callback_info info) {
  napi_value args[2];
  char key[PATH_MAX];
  int base;
  if (!inputs(env,info,args,2) || (base=fd_arg(env,args[0]))<0 ||
      !text_arg(env,args[1],key,sizeof(key)) ||
      (!relative(key) && strcmp(key,"."))) return failure(env,EINVAL);
  struct stat st;
  if (writable(base,&st)<0) return failure(env,errno);
  int fd=open_dir(base,key,true);
  if (fd<0) return failure(env,errno);
  if (writable(fd,&st)<0) { int problem=errno; close(fd); return failure(env,problem); }
  return take_fd(env,fd);
}
static napi_value mount_id(napi_env env,napi_callback_info info) {
  napi_value arg,result;
  int fd;
  struct stat st;
  struct statx sx;
  char id[32];
  if (!inputs(env,info,&arg,1) || (fd=fd_arg(env,arg))<0) return failure(env,EINVAL);
  if (writable(fd,&st)<0) return failure(env,errno);
  if (statx(fd,"",AT_EMPTY_PATH,STATX_MNT_ID,&sx)<0 ||
      !(sx.stx_mask & STATX_MNT_ID) || !sx.stx_mnt_id) return failure(env,ENOTSUP);
  snprintf(id,sizeof(id),"%llu",(unsigned long long)sx.stx_mnt_id);
  if (napi_create_string_utf8(env,id,NAPI_AUTO_LENGTH,&result)!=napi_ok) return failure(env,ENOMEM);
  return result;
}
static napi_value stage(napi_env env,napi_callback_info info) {
  napi_value arg;
  int dir;
  struct stat st;
  if (!inputs(env,info,&arg,1) || (dir=fd_arg(env,arg))<0) return failure(env,EINVAL);
  if (writable(dir,&st)<0) return failure(env,errno);
  int fd=openat(dir,".",O_TMPFILE|O_WRONLY|O_CLOEXEC,0600);
  if (fd<0) return failure(env,errno);
  return take_fd(env,fd);
}
/* Keep a private descriptor for libuv fsync, including after a timeout. */
static napi_value duplicate(napi_env env,napi_callback_info info) {
  napi_value arg;
  int fd;
  struct stat st;
  if (!inputs(env,info,&arg,1) || (fd=fd_arg(env,arg))<0) return failure(env,EINVAL);
  if (fstat(fd,&st)<0) return failure(env,errno);
  if (!S_ISDIR(st.st_mode) &&
      (!S_ISREG(st.st_mode) || st.st_uid!=geteuid() || st.st_nlink!=0))
    return failure(env,EPERM);
  int copy=fcntl(fd,F_DUPFD_CLOEXEC,0);
  return copy<0 ? failure(env,errno) : take_fd(env,copy);
}
static napi_value link_file(napi_env env,napi_callback_info info) {
  napi_value args[3],result;
  int dir, fd;
  char leaf[NAME_MAX + 1], name[32];
  struct stat parent, file;
  if (!inputs(env,info,args,3) || (dir=fd_arg(env,args[0]))<0 || (fd=fd_arg(env,args[1]))<0 ||
      !text_arg(env,args[2],leaf,sizeof(leaf)) || !relative(leaf) || strchr(leaf,'/')) return failure(env,EINVAL);
  if (writable(dir,&parent)<0) return failure(env,errno);
  if (fstat(fd,&file)<0 || !S_ISREG(file.st_mode) || file.st_uid!=geteuid() ||
      file.st_dev!=parent.st_dev || file.st_nlink!=0) return failure(env,EPERM);
  if (napi_get_undefined(env,&result)!=napi_ok) return failure(env,ENOMEM);
  int proc=open("/proc/self/fd",O_RDONLY|O_DIRECTORY|O_CLOEXEC);
  if (proc<0) return failure(env,errno);
  struct statfs procfs;
  if (fstatfs(proc,&procfs)<0 || procfs.f_type!=PROC_SUPER_MAGIC) { close(proc); return failure(env,EPERM); }
  snprintf(name,sizeof(name),"%d",fd);
  // linkat without a replacement operation is the publication boundary.
  int rc=linkat(proc,name,dir,leaf,AT_SYMLINK_FOLLOW), problem=errno;
  close(proc);
  if (rc<0) return failure(env,problem);
  return result;
}
NAPI_MODULE_INIT() {
  const napi_property_descriptor methods[]={
    {.utf8name="root",.method=root},{.utf8name="directory",.method=directory},
    {.utf8name="mountId",.method=mount_id},{.utf8name="stage",.method=stage},{.utf8name="link",.method=link_file},
    {.utf8name="duplicateForSync",.method=duplicate},
  };
  if (napi_define_properties(env,exports,sizeof(methods)/sizeof(methods[0]),methods)!=napi_ok)
    return failure(env,EINVAL);
  return exports;
}
