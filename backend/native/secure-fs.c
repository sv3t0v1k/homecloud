#define _GNU_SOURCE
#include <node_api.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/syscall.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <sys/vfs.h>
#include <sys/xattr.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <dirent.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

typedef struct { int fd; int cleanup_registered; } root_cap;
static napi_value fail(napi_env e) {
  int err=errno; napi_value msg,code,obj;
  const char *name=err==ENOENT?"ENOENT":err==ENOTDIR?"ENOTDIR":err==EXDEV?"EXDEV":err==EEXIST?"EEXIST":err==ELOOP?"ELOOP":err==ENOSYS?"ENOSYS":err==EPERM?"EPERM":err==EWOULDBLOCK?"EWOULDBLOCK":"ESECUREFS";
  napi_create_string_utf8(e,strerror(err),NAPI_AUTO_LENGTH,&msg);
  napi_create_string_utf8(e,name,NAPI_AUTO_LENGTH,&code);
  napi_create_error(e,code,msg,&obj); napi_throw(e,obj); return NULL;
}
static int text_arg(napi_env e,napi_value v,char *s,size_t cap) {
  size_t len=0,written=0; napi_valuetype t;
  if(napi_typeof(e,v,&t)!=napi_ok || t!=napi_string || napi_get_value_string_utf8(e,v,NULL,0,&len)!=napi_ok || len==0 || len>=cap) { errno=EINVAL; return -1; }
  napi_get_value_string_utf8(e,v,s,cap,&written);
  if(written!=len || strlen(s)!=len) {errno=EINVAL;return -1;} return 0;
}
static int key_ok(const char *s) {
  if(s[0]=='/') return 0;
  const char *p=s;
  while(*p) { const char *q=strchr(p,'/'); size_t n=q?(size_t)(q-p):strlen(p);
    if(n==0 || (n==1 && *p=='.') || (n==2 && p[0]=='.' && p[1]=='.')) return 0;
    if(!q) return 1; p=q+1; if(!*p) return 0;
  } return 0;
}
static int safe_open(int fd,const char *s,int flags) {
  struct open_how how={.flags=(unsigned long long)(flags|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK),.mode=(flags&O_CREAT)?0600:0,.resolve=RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS|RESOLVE_NO_XDEV};
  return (int)syscall(SYS_openat2,fd,s,&how,sizeof(how));
}
static int owned(int fd,int directory) { struct stat st; if(fstat(fd,&st)<0)return -1;
  if((directory?!S_ISDIR(st.st_mode):!S_ISREG(st.st_mode)) || st.st_uid!=geteuid() || (!directory && st.st_nlink!=1)) {errno=EPERM;return -1;} return 0; }
static void cleanup_cap(void *data) {
  root_cap *c=data;
  c->cleanup_registered=0;
  if(c->fd>=0) {
    int fd=c->fd;
    c->fd=-1;
    close(fd);
  }
}
static void finalize(napi_env e,void *data,void *hint) {
  (void)hint;
  root_cap *c=data;
  if(c->cleanup_registered)
    napi_remove_env_cleanup_hook(e,cleanup_cap,c);
  cleanup_cap(c);
  free(c);
}
static napi_value managed_cap(napi_env e,int fd) {
  root_cap *c=calloc(1,sizeof(*c));
  if(!c) {
    close(fd);
    errno=ENOMEM;
    return fail(e);
  }
  c->fd=fd;
  if(napi_add_env_cleanup_hook(e,cleanup_cap,c)!=napi_ok) {
    close(fd);
    free(c);
    errno=ENOMEM;
    return fail(e);
  }
  c->cleanup_registered=1;
  napi_value value;
  if(napi_create_external(e,c,finalize,NULL,&value)!=napi_ok) {
    napi_remove_env_cleanup_hook(e,cleanup_cap,c);
    cleanup_cap(c);
    free(c);
    errno=ENOMEM;
    return fail(e);
  }
  return value;
}
static napi_value number(napi_env e,int n) {napi_value v;napi_create_int32(e,n,&v);return v;}
static napi_value nothing(napi_env e) {napi_value v;napi_get_undefined(e,&v);return v;}
static root_cap *args(napi_env e,napi_callback_info info,napi_value *v,size_t n) { size_t count=n;root_cap *c=NULL;
  if(napi_get_cb_info(e,info,&count,v,NULL,NULL)!=napi_ok || count!=n || napi_get_value_external(e,v[0],(void**)&c)!=napi_ok || !c || c->fd<0) {errno=EBADF;return NULL;}return c;}
static napi_value root(napi_env e,napi_callback_info info) {
  napi_value v;size_t n=1;char s[4096];napi_get_cb_info(e,info,&n,&v,NULL,NULL);
  if(n!=1 || text_arg(e,v,s,sizeof(s))<0 || s[0]!='/' || !key_ok(s+1)) {errno=EINVAL;return fail(e);}
  int ancestor=open("/",O_RDONLY|O_DIRECTORY|O_CLOEXEC);if(ancestor<0)return fail(e);
  struct open_how how={.flags=O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW,.resolve=RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS};
  int fd=(int)syscall(SYS_openat2,ancestor,s+1,&how,sizeof(how));int err=errno;close(ancestor);errno=err;
  if(fd<0)return fail(e);if(owned(fd,1)<0){err=errno;close(fd);errno=err;return fail(e);}
  int probe=safe_open(fd,".",O_RDONLY|O_DIRECTORY);if(probe<0){err=errno;close(fd);errno=err;return fail(e);}close(probe);
  root_cap *c=calloc(1,sizeof(*c));if(!c){close(fd);errno=ENOMEM;return fail(e);}c->fd=fd;
  if(napi_create_external(e,c,finalize,NULL,&v)!=napi_ok){close(fd);free(c);errno=ENOMEM;return fail(e);}return v;
}
/* Adopt an existing directory capability within the same process.
 * Never reopen the root pathname when transferring preview authority. */
static napi_value root_from_fd(napi_env e,napi_callback_info info) {
  napi_value v;
  size_t n=1;
  int32_t source;

  if(napi_get_cb_info(e,info,&n,&v,NULL,NULL)!=napi_ok ||
     n!=1 ||
     napi_get_value_int32(e,v,&source)!=napi_ok ||
     source<0) {
    errno=EINVAL;
    return fail(e);
  }

  int fd=fcntl(source,F_DUPFD_CLOEXEC,3);
  if(fd<0)return fail(e);

  if(owned(fd,1)<0) {
    int err=errno;
    close(fd);
    errno=err;
    return fail(e);
  }

  int probe=safe_open(fd,".",O_RDONLY|O_DIRECTORY);

  if(probe<0) {
    int err=errno;
    close(fd);
    errno=err;
    return fail(e);
  }

  close(probe);

  return managed_cap(e,fd);
}

/* Borrowed descriptor number. Ownership remains with root_cap. */
static napi_value root_descriptor(napi_env e,napi_callback_info info) {
  napi_value v[1];
  root_cap *c=args(e,info,v,1);
  if(!c)return fail(e);
  return number(e,c->fd);
}

static int parent(int rootfd,char *s,char **leaf) {
  char *slash=strrchr(s,'/');if(!slash){*leaf=s;return safe_open(rootfd,".",O_RDONLY|O_DIRECTORY);}
  *slash=0;*leaf=slash+1;return safe_open(rootfd,s,O_RDONLY|O_DIRECTORY);
}
static napi_value open_file(napi_env e,napi_callback_info info) {
  napi_value v[3];root_cap *c=args(e,info,v,3);char s[4096],mode[16];if(!c)return fail(e);
  if(text_arg(e,v[1],s,sizeof(s))<0 || !key_ok(s) || text_arg(e,v[2],mode,sizeof(mode))<0){errno=EINVAL;return fail(e);}
  int flags=!strcmp(mode,"r")?O_RDONLY:!strcmp(mode,"rw")?O_RDWR:!strcmp(mode,"wx")?(O_WRONLY|O_CREAT|O_EXCL):-1;
  if(flags<0){errno=EINVAL;return fail(e);}int fd=safe_open(c->fd,s,flags);if(fd<0)return fail(e);
  if(owned(fd,0)<0){int err=errno;close(fd);errno=err;return fail(e);}return number(e,fd);
}
/* Empty finalization objects are created anonymously, sealed via their FD and
 * linked without replacement. Privileged AT_EMPTY_PATH is deliberately not
 * used: an ordinary runtime can link its own live /proc/self/fd descriptor. */
static const char ssd_seal_xattr[] = "user.homecloud.ssd-empty-temporary-v1";

static int same_inode(const struct stat *a,const struct stat *b) {
  return a->st_dev==b->st_dev && a->st_ino==b->st_ino;
}

static int ssd_seal_hex(const char *seal) {
  if(strlen(seal)!=64) return 0;
  for(size_t i=0;i<64;i++)
    if(!((seal[i]>='0' && seal[i]<='9') || (seal[i]>='a' && seal[i]<='f'))) return 0;
  return 1;
}

static int exact_descriptor(napi_env e,napi_value v,int32_t *fd) {
  double number;
  if(napi_get_value_double(e,v,&number)!=napi_ok
     || napi_get_value_int32(e,v,fd)!=napi_ok || number!=(double)*fd || *fd<3) {
    errno=EINVAL;
    return -1;
  }
  return 0;
}

static int ssd_temporary_parent(int rootfd,char *key,char **leaf,int anchor) {
  int dir=parent(rootfd,key,leaf);
  if(dir<0) return -1;
  struct stat expected,actual;
  struct statfs disk;
  if(fstat(anchor,&expected)<0 || fstat(dir,&actual)<0 || fstatfs(dir,&disk)<0) {
    int err=errno;close(dir);errno=err;return -1;
  }
  if(!same_inode(&expected,&actual) || !S_ISDIR(actual.st_mode)
     || actual.st_uid!=geteuid() || (actual.st_mode&0022)
     || (disk.f_type!=EXT4_SUPER_MAGIC && disk.f_type!=XFS_SUPER_MAGIC)) {
    close(dir);errno=EPERM;return -1;
  }
  const char *name=*leaf;
  if(strlen(name)!=48 || name[0]!='.' || strcmp(name+37,".assembling")) {
    close(dir);errno=EINVAL;return -1;
  }
  for(size_t i=1;i<=36;i++) {
    char x=name[i];
    int ok=(i==9 || i==14 || i==19 || i==24) ? x=='-'
      : ((x>='0' && x<='9') || (x>='a' && x<='f'));
    if(!ok){close(dir);errno=EINVAL;return -1;}
  }
  return dir;
}

static int ssd_temporary_inode(int dir,int fd,nlink_t links,int empty,struct stat *result) {
  struct stat parent_stat;
  if(fstat(dir,&parent_stat)<0 || fstat(fd,result)<0) return -1;
  if(!S_ISREG(result->st_mode) || result->st_uid!=geteuid()
     || (result->st_mode&07777)!=0600 || result->st_nlink!=links
     || (empty && result->st_size!=0) || result->st_dev!=parent_stat.st_dev) {
    errno=EPERM;return -1;
  }
  return 0;
}

static napi_value open_anonymous_ssd_temporary(napi_env e,napi_callback_info info) {
  napi_value v[3];
  root_cap *c=args(e,info,v,3);
  char key[4096],*leaf;
  int32_t anchor;
  if(!c) return fail(e);
  if(text_arg(e,v[1],key,sizeof(key))<0 || !key_ok(key)
     || exact_descriptor(e,v[2],&anchor)<0){errno=EINVAL;return fail(e);}
  int dir=ssd_temporary_parent(c->fd,key,&leaf,anchor);
  if(dir<0) return fail(e);
  int fd=openat(dir,".",O_TMPFILE|O_RDWR|O_CLOEXEC,0600);
  struct stat object;
  if(fd<0 || fchmod(fd,0600)<0 || ssd_temporary_inode(dir,fd,0,1,&object)<0) {
    int err=errno;if(fd>=0)close(fd);close(dir);errno=err;return fail(e);
  }
  close(dir);
  return number(e,fd);
}

static napi_value seal_ssd_temporary(napi_env e,napi_callback_info info) {
  napi_value v[5];
  root_cap *c=args(e,info,v,5);
  char key[4096],*leaf,seal[65];
  int32_t anchor,fd;
  if(!c) return fail(e);
  if(text_arg(e,v[1],key,sizeof(key))<0 || !key_ok(key)
     || exact_descriptor(e,v[2],&anchor)<0 || exact_descriptor(e,v[3],&fd)<0
     || text_arg(e,v[4],seal,sizeof(seal))<0 || !ssd_seal_hex(seal)) {
    errno=EINVAL;return fail(e);
  }
  int dir=ssd_temporary_parent(c->fd,key,&leaf,anchor);
  if(dir<0) return fail(e);
  struct stat object;
  int flags=fcntl(fd,F_GETFL),rc=-1;
  if(flags>=0) {
    if((flags&O_TMPFILE)!=O_TMPFILE || (flags&O_ACCMODE)!=O_RDWR) errno=EPERM;
    else if(ssd_temporary_inode(dir,fd,0,1,&object)==0
            && fsetxattr(fd,ssd_seal_xattr,seal,64,XATTR_CREATE)==0)
      rc=fsync(fd);
  }
  int err=errno;close(dir);errno=err;
  return rc<0?fail(e):nothing(e);
}

static napi_value link_ssd_temporary(napi_env e,napi_callback_info info) {
  napi_value v[5];
  root_cap *c=args(e,info,v,5);
  char key[4096],*leaf,seal[65],actual[64],proc_name[32];
  int32_t anchor,fd;
  if(!c) return fail(e);
  if(text_arg(e,v[1],key,sizeof(key))<0 || !key_ok(key)
     || exact_descriptor(e,v[2],&anchor)<0 || exact_descriptor(e,v[3],&fd)<0
     || text_arg(e,v[4],seal,sizeof(seal))<0 || !ssd_seal_hex(seal)) {
    errno=EINVAL;return fail(e);
  }
  int dir=ssd_temporary_parent(c->fd,key,&leaf,anchor);
  if(dir<0) return fail(e);
  int rc=-1,procfd=-1;
  struct stat object,descriptor,linked;
  struct statfs proc;
  int flags=fcntl(fd,F_GETFL);
  if(flags<0) goto done;
  if((flags&O_TMPFILE)!=O_TMPFILE || (flags&O_ACCMODE)!=O_RDWR){errno=EPERM;goto done;}
  if(ssd_temporary_inode(dir,fd,0,1,&object)<0) goto done;
  ssize_t size=fgetxattr(fd,ssd_seal_xattr,actual,sizeof(actual));
  if(size<0) goto done;
  if(size!=64 || memcmp(seal,actual,64)){errno=EPERM;goto done;}
  procfd=open("/proc/self/fd",O_RDONLY|O_DIRECTORY|O_CLOEXEC);
  if(procfd<0 || fstatfs(procfd,&proc)<0) goto done;
  if(proc.f_type!=PROC_SUPER_MAGIC){errno=EPERM;goto done;}
  int length=snprintf(proc_name,sizeof(proc_name),"%d",fd);
  if(length<=0 || length>=(int)sizeof(proc_name)){errno=EINVAL;goto done;}
  if(fstatat(procfd,proc_name,&descriptor,0)<0) goto done;
  if(!same_inode(&object,&descriptor)){errno=EPERM;goto done;}
  if(linkat(procfd,proc_name,dir,leaf,AT_SYMLINK_FOLLOW)<0
     || ssd_temporary_inode(dir,fd,1,1,&descriptor)<0
     || fstatat(dir,leaf,&linked,AT_SYMLINK_NOFOLLOW)<0) goto done;
  if(!same_inode(&object,&descriptor) || !same_inode(&descriptor,&linked)
     || linked.st_nlink!=1){errno=EPERM;goto done;}
  if(fsync(fd)<0 || fsync(dir)<0) goto done;
  rc=0;
done:;
  int err=errno;
  if(procfd>=0) close(procfd);
  close(dir);
  errno=err;
  return rc<0?fail(e):nothing(e);
}

/* Do not use a libc/runtime fallback to mtime or ctime: linking and writing
 * xattrs change ctime, and mere positivity does not prove a birth time. */
static napi_value ssd_temporary_birth(napi_env e,napi_callback_info info) {
  napi_value v[2],value;
  root_cap *c=args(e,info,v,2);
  int32_t fd;
  struct stat observed;
  struct statx identity={0};
  char token[64];
  if(!c) return fail(e);
  if(exact_descriptor(e,v[1],&fd)<0 || fstat(fd,&observed)<0) return fail(e);
  if(observed.st_nlink>1){errno=EPERM;return fail(e);}
  if(ssd_temporary_inode(c->fd,fd,observed.st_nlink,0,&observed)<0) return fail(e);
  if(syscall(SYS_statx,fd,"",AT_EMPTY_PATH|AT_STATX_SYNC_AS_STAT,STATX_BTIME,&identity)<0)
    return fail(e);
  if(!(identity.stx_mask&STATX_BTIME) || identity.stx_btime.tv_sec<=0
     || identity.stx_btime.tv_nsec>=1000000000U){errno=EPERM;return fail(e);}
  int count=snprintf(token,sizeof(token),"%lld:%u",
                     (long long)identity.stx_btime.tv_sec,identity.stx_btime.tv_nsec);
  if(count<=0 || count>=(int)sizeof(token)
     || napi_create_string_utf8(e,token,(size_t)count,&value)!=napi_ok) {
    errno=EINVAL;return fail(e);
  }
  return value;
}

static napi_value read_ssd_temporary_seal(napi_env e,napi_callback_info info) {
  napi_value v[2],value;
  root_cap *c=args(e,info,v,2);
  int32_t fd;
  struct stat object;
  char seal[65];
  if(!c) return fail(e);
  if(exact_descriptor(e,v[1],&fd)<0 || ssd_temporary_inode(c->fd,fd,1,0,&object)<0)
    return fail(e);
  ssize_t size=fgetxattr(fd,ssd_seal_xattr,seal,64);
  if(size<0 && errno==ENODATA) return nothing(e);
  if(size<0) return fail(e);
  seal[size]=0;
  if(size!=64 || !ssd_seal_hex(seal)){errno=EPERM;return fail(e);}
  if(napi_create_string_utf8(e,seal,64,&value)!=napi_ok){errno=EINVAL;return fail(e);}
  return value;
}

/* Read-only native lease. JS borrows its descriptor, never closes it. */
static napi_value open_read_lease(napi_env e,napi_callback_info info) {
  napi_value v[2];
  root_cap *c=args(e,info,v,2);
  char key[4096];
  if(!c)return fail(e);
  if(text_arg(e,v[1],key,sizeof(key))<0 || !key_ok(key)) {
    errno=EINVAL;
    return fail(e);
  }
  int fd=safe_open(c->fd,key,O_RDONLY);
  if(fd<0)return fail(e);
  if(owned(fd,0)<0) {
    int err=errno;
    close(fd);
    errno=err;
    return fail(e);
  }
  return managed_cap(e,fd);
}
static napi_value dir(napi_env e,napi_callback_info info) {
 napi_value v[2];root_cap *c=args(e,info,v,2);char s[4096];if(!c)return fail(e);
 if(text_arg(e,v[1],s,sizeof(s))<0 || (strcmp(s,".") && !key_ok(s))){errno=EINVAL;return fail(e);}
 int fd=safe_open(c->fd,s,O_RDONLY|O_DIRECTORY);if(fd<0)return fail(e);if(owned(fd,1)<0){int err=errno;close(fd);errno=err;return fail(e);}return number(e,fd);
}
static napi_value mkdir_key(napi_env e,napi_callback_info info) {
 napi_value v[2];root_cap *c=args(e,info,v,2);char s[4096],*leaf;if(!c)return fail(e);
 if(text_arg(e,v[1],s,sizeof(s))<0 || !key_ok(s)){errno=EINVAL;return fail(e);}int fd=parent(c->fd,s,&leaf);if(fd<0)return fail(e);
 int rc=mkdirat(fd,leaf,0700);if(rc<0 && errno!=EEXIST){int err=errno;close(fd);errno=err;return fail(e);}
 int child=safe_open(fd,leaf,O_RDONLY|O_DIRECTORY);if(child<0){int err=errno;close(fd);errno=err;return fail(e);}
 rc=owned(child,1);int err=errno;close(child);if(rc==0)rc=fsync(fd);if(rc<0)err=errno;close(fd);errno=err;return rc<0?fail(e):nothing(e);
}
static napi_value rename_key(napi_env e,napi_callback_info info) {
 napi_value v[3];root_cap *c=args(e,info,v,3);char a[4096],b[4096],*al,*bl;if(!c)return fail(e);
 if(text_arg(e,v[1],a,sizeof(a))<0 || !key_ok(a) || text_arg(e,v[2],b,sizeof(b))<0 || !key_ok(b)){errno=EINVAL;return fail(e);}
 int af=parent(c->fd,a,&al);if(af<0)return fail(e);int bf=parent(c->fd,b,&bl);if(bf<0){int err=errno;close(af);errno=err;return fail(e);}
 int rc=(int)syscall(SYS_renameat2,af,al,bf,bl,1 /* RENAME_NOREPLACE */);int err=errno;
 if(rc==0){rc=fsync(af);if(rc==0)rc=fsync(bf);err=errno;}close(af);close(bf);errno=err;return rc<0?fail(e):nothing(e);
}
static int remove_at(int p,const char *name,int recursive,unsigned depth) {
 if(depth>64){errno=ELOOP;return -1;}
 if(!recursive)return unlinkat(p,name,0);
 int fd=safe_open(p,name,O_RDONLY|O_DIRECTORY);
 if(fd<0){if(errno==ENOTDIR || errno==ELOOP)return unlinkat(p,name,0);return -1;}
 if(owned(fd,1)<0){int err=errno;close(fd);errno=err;return -1;}
 DIR *d=fdopendir(fd);if(!d){int err=errno;close(fd);errno=err;return -1;}
 int rc=0;struct dirent *ent;errno=0;
 while((ent=readdir(d))){if(!strcmp(ent->d_name,".") || !strcmp(ent->d_name,".."))continue;
   if(remove_at(fd,ent->d_name,1,depth+1)<0 && errno!=ENOENT){rc=-1;break;}errno=0;}
 if(!ent && errno)rc=-1;int err=errno;if(rc==0 && fsync(fd)<0){rc=-1;err=errno;}closedir(d);errno=err;
 if(rc==0)rc=unlinkat(p,name,AT_REMOVEDIR);return rc;
}
static napi_value remove_key(napi_env e,napi_callback_info info) {
 napi_value v[3];root_cap *c=args(e,info,v,3);char s[4096],*leaf;bool recursive=false;if(!c)return fail(e);
 if(text_arg(e,v[1],s,sizeof(s))<0 || !key_ok(s) || napi_get_value_bool(e,v[2],&recursive)!=napi_ok){errno=EINVAL;return fail(e);}
 int fd=parent(c->fd,s,&leaf);if(fd<0)return fail(e);int rc=remove_at(fd,leaf,recursive,0),err=errno;
 if(rc==0){rc=fsync(fd);err=errno;}close(fd);errno=err;return rc<0?fail(e):nothing(e);
}
static napi_value list(napi_env e,napi_callback_info info) {
 napi_value v[2];root_cap *c=args(e,info,v,2);char s[4096];if(!c)return fail(e);
 if(text_arg(e,v[1],s,sizeof(s))<0 || (strcmp(s,".") && !key_ok(s))){errno=EINVAL;return fail(e);}
 int fd=safe_open(c->fd,s,O_RDONLY|O_DIRECTORY);if(fd<0)return fail(e);if(owned(fd,1)<0){int err=errno;close(fd);errno=err;return fail(e);}
 DIR *d=fdopendir(fd);if(!d){int err=errno;close(fd);errno=err;return fail(e);}napi_value result;napi_create_array(e,&result);unsigned i=0;struct dirent *ent;errno=0;
 while((ent=readdir(d))){if(!strcmp(ent->d_name,".") || !strcmp(ent->d_name,".."))continue;napi_value name;napi_create_string_utf8(e,ent->d_name,NAPI_AUTO_LENGTH,&name);napi_set_element(e,result,i++,name);errno=0;}
 int err=errno;closedir(d);errno=err;return err?fail(e):result;
}
static napi_value close_root(napi_env e,napi_callback_info info) {
  napi_value v[1];
  root_cap *c=args(e,info,v,1);
  if(!c)return fail(e);
  int managed=c->cleanup_registered;
  if(managed) {
    napi_remove_env_cleanup_hook(e,cleanup_cap,c);
    c->cleanup_registered=0;
  }
  int fd=c->fd;
  c->fd=-1;
  int rc=close(fd);
  if(managed && rc<0)return fail(e);
  return nothing(e);
}
/* Keep the existing exclusive host/workspace fence. Ordinary writers take
 * LOCK_SH on this exact same inode, then LOCK_EX on their own pinned session. */
static int lock_same_dir(int fd,int anchor,int mode) {
 struct stat a,b;
 if(owned(fd,1)<0 || fstat(fd,&a)<0 || fstat(anchor,&b)<0)return -1;
 if(a.st_dev!=b.st_dev || a.st_ino!=b.st_ino || (a.st_mode&0022)){errno=EPERM;return -1;}
 return flock(fd,mode|LOCK_NB);
}
static napi_value root_lock_mode(napi_env e,napi_callback_info info,int mode) {
 napi_value v[2];root_cap *c=args(e,info,v,2);int fd;if(!c)return fail(e);
 if(napi_get_value_int32(e,v[1],&fd)!=napi_ok){errno=EINVAL;return fail(e);}
 return lock_same_dir(fd,c->fd,mode)<0?fail(e):nothing(e);
}
static napi_value lock_root(napi_env e,napi_callback_info i){return root_lock_mode(e,i,LOCK_EX);}
static napi_value lock_shared(napi_env e,napi_callback_info i){return root_lock_mode(e,i,LOCK_SH);}
static napi_value lock_directory(napi_env e,napi_callback_info info) {
 napi_value v[3];root_cap *c=args(e,info,v,3);char key[4096];int fd;if(!c)return fail(e);
 if(text_arg(e,v[1],key,sizeof(key))<0 || !key_ok(key) || napi_get_value_int32(e,v[2],&fd)!=napi_ok){errno=EINVAL;return fail(e);}
 int anchor=safe_open(c->fd,key,O_RDONLY|O_DIRECTORY);if(anchor<0)return fail(e);
 int rc=lock_same_dir(fd,anchor,LOCK_EX),err=errno;close(anchor);errno=err;
 return rc<0?fail(e):nothing(e);
}
/* A read-side probe cannot acquire a retained grant or convert a shared
 * observer lock into authority. Only the root fixture/issuer may take it. */
static napi_value ssd_startup_lease(napi_env e,napi_callback_info info) {
 napi_value v[2],result; size_t argc=2; int fd,flags; double descriptor;
 bool acquire=false,held=false; struct stat st;
 if(napi_get_cb_info(e,info,&argc,v,NULL,NULL)!=napi_ok || argc!=2
    || napi_get_value_double(e,v[0],&descriptor)!=napi_ok
    || napi_get_value_int32(e,v[0],&fd)!=napi_ok || fd<3 || descriptor!=(double)fd
    || napi_get_value_bool(e,v[1],&acquire)!=napi_ok){errno=EINVAL;return fail(e);}
 flags=fcntl(fd,F_GETFL);if(flags<0)return fail(e);
 if((flags&O_ACCMODE)!=(acquire?O_RDWR:O_RDONLY)){errno=EPERM;return fail(e);}
 if(fstat(fd,&st)<0)return fail(e);
 if(!S_ISREG(st.st_mode) || st.st_nlink!=1 || (st.st_mode&0022)
    || (acquire && (geteuid()!=0 || st.st_uid!=0 || st.st_gid!=0
                    || (st.st_mode&07777)!=0644 || st.st_size!=0))){errno=EPERM;return fail(e);}
 if(acquire){
   if(flock(fd,LOCK_EX|LOCK_NB)<0)return fail(e);
   return nothing(e);
 }
 if(flock(fd,LOCK_SH|LOCK_NB)<0){
   if(errno!=EAGAIN && errno!=EWOULDBLOCK)return fail(e);
   held=true;
 }else if(flock(fd,LOCK_UN)<0)return fail(e);
 napi_get_boolean(e,held,&result);return result;
}
static napi_value remove_owned(napi_env e,napi_callback_info info) {
 napi_value v[3];root_cap *c=args(e,info,v,3);char s[4096],*leaf;int anchor;struct stat a,b;if(!c)return fail(e);
 if(text_arg(e,v[1],s,sizeof(s))<0 || !key_ok(s) || napi_get_value_int32(e,v[2],&anchor)!=napi_ok){errno=EINVAL;return fail(e);}
 if(owned(anchor,0)<0 || fstat(anchor,&a)<0)return fail(e);
 if(a.st_mode&0077){errno=EPERM;return fail(e);}
 int p=parent(c->fd,s,&leaf);if(p<0)return fail(e);
 int current=safe_open(p,leaf,O_RDONLY);if(current<0){int err=errno;close(p);errno=err;return fail(e);}
 int rc=owned(current,0);if(rc==0)rc=fstat(current,&b);
 if(rc==0 && (a.st_dev!=b.st_dev || a.st_ino!=b.st_ino || (b.st_mode&0077))){errno=EPERM;rc=-1;}
 /* All stage-2 workers retain the root flock; external hostile mutation is out of scope. */
 if(rc==0)rc=unlinkat(p,leaf,0);int err=errno;close(current);
 if(rc==0){rc=fsync(p);err=errno;}close(p);errno=err;return rc<0?fail(e):nothing(e);
}
/* Historical legacy content may have been created with mode 0644. The
 * version-only primitive permits non-owner READ bits, never write, execute
 * or special bits; the original strict SSD/copy removeOwned is unchanged. */
static int version_owned_stat(int fd,struct stat *st) {
 if(fstat(fd,st)<0)return -1;
 if(!S_ISREG(st->st_mode) || st->st_uid!=geteuid() || st->st_nlink!=1 || (st->st_mode&07033)){
   errno=EPERM;return -1;
 }
 return 0;
}
static napi_value remove_version_owned(napi_env e,napi_callback_info info) {
 napi_value v[3];root_cap *c=args(e,info,v,3);char s[4096],*leaf;int32_t anchor;struct stat a,b;if(!c)return fail(e);
 if(text_arg(e,v[1],s,sizeof(s))<0 || !key_ok(s) || exact_descriptor(e,v[2],&anchor)<0){errno=EINVAL;return fail(e);}
 if(version_owned_stat(anchor,&a)<0)return fail(e);
 int p=parent(c->fd,s,&leaf);if(p<0)return fail(e);
 int current=safe_open(p,leaf,O_RDONLY);if(current<0){int err=errno;close(p);errno=err;return fail(e);}
 int rc=version_owned_stat(current,&b);
 if(rc==0 && (a.st_dev!=b.st_dev || a.st_ino!=b.st_ino)){errno=EPERM;rc=-1;}
 if(rc==0)rc=unlinkat(p,leaf,0);int err=errno;close(current);
 if(rc==0){rc=fsync(p);err=errno;}close(p);errno=err;return rc<0?fail(e):nothing(e);
}
/* Optional Linux writeback scheduling only. Never a durability primitive:
 * the original writer retains its full fsync and all journal/identity checks.
 * The syscall may block, so run on a worker with an owned duplicate FD. */
#define WRITEBACK_RANGE (8LL*1024*1024)
typedef struct {
  int fd, error;
  off_t offset;
  napi_deferred deferred;
  napi_async_work work;
} writeback_hint;
static void execute_writeback(napi_env e,void *data) {
  (void)e;
  writeback_hint *hint=data;
  if(sync_file_range(hint->fd,hint->offset,WRITEBACK_RANGE,SYNC_FILE_RANGE_WRITE)<0)
    hint->error=errno;
}
static void complete_writeback(napi_env e,napi_status status,void *data) {
  writeback_hint *hint=data;
  int err=status==napi_ok ? hint->error : EIO;
  napi_value value,code,message;
  close(hint->fd);
  if(!err || err==ENOSYS || err==EOPNOTSUPP || err==EINVAL) {
    napi_get_boolean(e,!err,&value);
    napi_resolve_deferred(e,hint->deferred,value);
  } else {
    /* In particular, never consume a reported writeback EIO or ENOSPC. */
    napi_create_string_utf8(e,"EWRITEBACK",NAPI_AUTO_LENGTH,&code);
    napi_create_string_utf8(e,strerror(err),NAPI_AUTO_LENGTH,&message);
    napi_create_error(e,code,message,&value);
    napi_reject_deferred(e,hint->deferred,value);
  }
  napi_delete_async_work(e,hint->work);
  free(hint);
}
static napi_value hint_writeback(napi_env e,napi_callback_info info) {
  napi_value v[4],promise,label;
  root_cap *c=args(e,info,v,4);
  char key[4096]; int32_t fd; double raw;
  struct stat expected,actual;
  if(!c)return fail(e);
  if(text_arg(e,v[1],key,sizeof(key))<0 || !key_ok(key)
     || exact_descriptor(e,v[2],&fd)<0 || napi_get_value_double(e,v[3],&raw)!=napi_ok
     || !(raw>=0 && raw<=9007199254740991.0-WRITEBACK_RANGE)) {
    errno=EINVAL;return fail(e);
  }
  off_t offset=(off_t)raw;
  if((double)offset!=raw || offset%WRITEBACK_RANGE) {errno=EINVAL;return fail(e);}
  int flags=fcntl(fd,F_GETFL);
  if(flags<0)return fail(e);
  if((flags&O_ACCMODE)==O_RDONLY) {errno=EPERM;return fail(e);}
  if(ssd_temporary_inode(c->fd,fd,1,0,&expected)<0)return fail(e);
  if(expected.st_size<offset+WRITEBACK_RANGE) {errno=EINVAL;return fail(e);}
  int current=safe_open(c->fd,key,O_RDONLY);
  if(current<0)return fail(e);
  int rc=ssd_temporary_inode(c->fd,current,1,0,&actual),err=errno;
  close(current);
  if(rc<0){errno=err;return fail(e);}
  if(!same_inode(&expected,&actual)){errno=EPERM;return fail(e);}
  int duplicate=fcntl(fd,F_DUPFD_CLOEXEC,3);
  if(duplicate<0)return fail(e);
  writeback_hint *hint=calloc(1,sizeof(*hint));
  if(!hint){close(duplicate);errno=ENOMEM;return fail(e);}
  hint->fd=duplicate;hint->offset=offset;
  if(napi_create_promise(e,&hint->deferred,&promise)!=napi_ok
     || napi_create_string_utf8(e,"ssdWriteback",NAPI_AUTO_LENGTH,&label)!=napi_ok
     || napi_create_async_work(e,NULL,label,execute_writeback,complete_writeback,hint,&hint->work)!=napi_ok) {
    close(duplicate);free(hint);errno=ENOMEM;return fail(e);
  }
  if(napi_queue_async_work(e,hint->work)!=napi_ok) {
    napi_delete_async_work(e,hint->work);close(duplicate);free(hint);errno=EIO;return fail(e);
  }
  return promise;
}
static napi_value init(napi_env e,napi_value exports) {
 napi_property_descriptor props[]={
 {"root",0,root,0,0,0,napi_default,0},{"rootFromFd",0,root_from_fd,0,0,0,napi_default,0},{"rootDescriptor",0,root_descriptor,0,0,0,napi_default,0},{"openReadLease",0,open_read_lease,0,0,0,napi_default,0},{"open",0,open_file,0,0,0,napi_default,0},{"openAnonymousSsdTemporary",0,open_anonymous_ssd_temporary,0,0,0,napi_default,0},{"sealSsdTemporary",0,seal_ssd_temporary,0,0,0,napi_default,0},{"linkSsdTemporary",0,link_ssd_temporary,0,0,0,napi_default,0},{"readSsdTemporarySeal",0,read_ssd_temporary_seal,0,0,0,napi_default,0},{"ssdTemporaryBirth",0,ssd_temporary_birth,0,0,0,napi_default,0},{"directory",0,dir,0,0,0,napi_default,0},{"mkdir",0,mkdir_key,0,0,0,napi_default,0},{"rename",0,rename_key,0,0,0,napi_default,0},{"remove",0,remove_key,0,0,0,napi_default,0},{"list",0,list,0,0,0,napi_default,0},{"lock",0,lock_root,0,0,0,napi_default,0},{"lockShared",0,lock_shared,0,0,0,napi_default,0},{"lockDirectory",0,lock_directory,0,0,0,napi_default,0},{"ssdStartupLease",0,ssd_startup_lease,0,0,0,napi_default,0},{"removeOwned",0,remove_owned,0,0,0,napi_default,0},{"removeVersionOwned",0,remove_version_owned,0,0,0,napi_default,0},{"hintWriteback",0,hint_writeback,0,0,0,napi_default,0},{"close",0,close_root,0,0,0,napi_default,0}};
 napi_define_properties(e,exports,sizeof(props)/sizeof(props[0]),props);return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME,init)
