#define _GNU_SOURCE
#include <node_api.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <math.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <unistd.h>

/* Internal, unregistered append-only worker primitive. No rename, truncate,
 * overwrite, final unlink, opening by file handle or capability elevation.
 * All path/FD authority and durability transitions are checked by worker core;
 * callers must enforce isolated process, signed enrollment, private staging
 * and one durable intent. Not part of existing v2 reader or installer. */
#define HANDLE_LIMIT 128
#define SERVICE_UID 1001
#define SERVICE_GID 65533
#define STAGING ".homecloud-nfs-staging"
#define MARKER ".homecloud-nfs-source"
struct nfs_handle { uint32_t handle_bytes; int32_t handle_type; unsigned char bytes[HANDLE_LIMIT]; };
struct snapshot { struct statx st; struct nfs_handle h; };
static napi_value reject(napi_env env) {
  napi_throw_error(env,"ENFSAPPEND","NFS append descriptor unavailable");
  return NULL;
}
static int fd_arg(napi_env env,napi_value value){
  double n;
  if(napi_get_value_double(env,value,&n)!=napi_ok||!isfinite(n)||n<0||n>INT_MAX||(double)(int)n!=n)return -1;
  return (int)n;
}
static int key_arg(napi_env env,napi_value value,char out[256]){
  size_t len,copied;
  if(napi_get_value_string_utf8(env,value,NULL,0,&len)!=napi_ok||len==0||len>255||
      napi_get_value_string_utf8(env,value,out,256,&copied)!=napi_ok||copied!=len||strlen(out)!=len)return -1;
  if(!strcmp(out,".")||!strcmp(out,"..")||strchr(out,'/')||strchr(out,'\\'))return -1;
  for(size_t i=0;i<len;i++){unsigned char c=(unsigned char)out[i];if(c<32||c==127)return -1;}
  return 0;
}
static int stage_name(const char *s){
  if(strlen(s)!=35||strncmp(s,"hc-",3)!=0)return 0;
  for(size_t i=3;i<35;i++)if(!((s[i]>='a'&&s[i]<='f')||(s[i]>='0'&&s[i]<='9')))return 0;
  return 1;
}
static int final_name(const char *s){return strcmp(s,STAGING)!=0&&strcmp(s,MARKER)!=0;}
static int root_arg(napi_env env,napi_value value,char out[PATH_MAX]){
  const char *prefix="/external-libraries-rw/";size_t len,copied,n=strlen(prefix);
  if(napi_get_value_string_utf8(env,value,NULL,0,&len)!=napi_ok||len>=PATH_MAX||
      napi_get_value_string_utf8(env,value,out,PATH_MAX,&copied)!=napi_ok||copied!=len||strlen(out)!=len||
      strncmp(out,prefix,n)!=0)return -1;
  const char *p=out+n,*end=strchr(p,'/');
  if(!end||end==p||(size_t)(end-p)>63||strcmp(end,"/export")!=0)return -1;
  for(const char *i=p;i<end;i++)
    if(!((*i>='a'&&*i<='z')||(*i>='0'&&*i<='9')||(i!=p&&*i=='-')))return -1;
  return 0;
}
static int inspect(int fd,struct snapshot *s){
  struct statfs fs;struct statvfs vfs;int mid=0;
  unsigned mask=STATX_TYPE|STATX_MODE|STATX_NLINK|STATX_UID|STATX_GID|STATX_SIZE|STATX_MTIME|STATX_CTIME|STATX_MNT_ID;
  memset(s,0,sizeof(*s));s->h.handle_bytes=HANDLE_LIMIT;
  if(fstatfs(fd,&fs)<0||fs.f_type!=NFS_SUPER_MAGIC||fstatvfs(fd,&vfs)<0||(vfs.f_flag&ST_RDONLY)||
     statx(fd,"",AT_EMPTY_PATH|AT_STATX_FORCE_SYNC,mask,&s->st)<0||(s->st.stx_mask&mask)!=mask||
     !s->st.stx_mnt_id||!(S_ISDIR(s->st.stx_mode)||(S_ISREG(s->st.stx_mode)&&s->st.stx_nlink>0))||
     syscall(SYS_name_to_handle_at,fd,"",&s->h,&mid,AT_EMPTY_PATH)<0||
     !s->h.handle_bytes||s->h.handle_bytes>HANDLE_LIMIT||mid<=0||(uint64_t)mid!=s->st.stx_mnt_id)return -1;
  return 0;
}
static int same_mount(const struct snapshot *a,const struct snapshot *b){
  return a->st.stx_mnt_id==b->st.stx_mnt_id&&a->st.stx_dev_major==b->st.stx_dev_major&&a->st.stx_dev_minor==b->st.stx_dev_minor;
}
static int same_object(const struct snapshot *a,const struct snapshot *b){
  return same_mount(a,b)&&a->h.handle_type==b->h.handle_type&&a->h.handle_bytes==b->h.handle_bytes&&
     memcmp(a->h.bytes,b->h.bytes,a->h.handle_bytes)==0;
}
static int same_snapshot(const struct snapshot *a,const struct snapshot *b){
  return same_object(a,b)&&a->st.stx_mode==b->st.stx_mode&&a->st.stx_nlink==b->st.stx_nlink&&
     a->st.stx_size==b->st.stx_size&&a->st.stx_uid==b->st.stx_uid&&a->st.stx_gid==b->st.stx_gid&&
     a->st.stx_mtime.tv_sec==b->st.stx_mtime.tv_sec&&a->st.stx_mtime.tv_nsec==b->st.stx_mtime.tv_nsec&&
     a->st.stx_ctime.tv_sec==b->st.stx_ctime.tv_sec&&a->st.stx_ctime.tv_nsec==b->st.stx_ctime.tv_nsec;
}
static int owner(const struct snapshot *s){return s->st.stx_uid==SERVICE_UID&&s->st.stx_gid==SERVICE_GID;}
static int stage_dir(const struct snapshot *s){return S_ISDIR(s->st.stx_mode)&&owner(s)&&(s->st.stx_mode&07777)==0700;}
static int target_dir(const struct snapshot *s){return S_ISDIR(s->st.stx_mode)&&owner(s)&&!(s->st.stx_mode&0022);}
static int service_file(const struct snapshot *s,int nlink){
  return S_ISREG(s->st.stx_mode)&&owner(s)&&(s->st.stx_mode&07777)==0600&&s->st.stx_nlink==(unsigned int)nlink;
}
static int anchored_at(int parent,const char *name,int flags,unsigned mode){
  struct open_how how={.flags=(uint64_t)flags,.mode=mode,
    .resolve=RESOLVE_BENEATH|RESOLVE_NO_XDEV|RESOLVE_NO_MAGICLINKS|RESOLVE_NO_SYMLINKS};
  return (int)syscall(SYS_openat2,parent,name,&how,sizeof(how));
}
static int proc_dir(void){
  struct statfs fs;int fd=open("/proc/self/fd",O_RDONLY|O_DIRECTORY|O_CLOEXEC);
  if(fd<0)return -1;
  if(fstatfs(fd,&fs)<0||fs.f_type!=PROC_SUPER_MAGIC){close(fd);return -1;}
  return fd;
}
static napi_value transfer(napi_env env,int fd) {
  napi_value result;
  if(napi_create_int32(env,fd,&result)==napi_ok)return result;
  close(fd);return reject(env);
}
static napi_value open_root(napi_env env,napi_callback_info info){
  napi_value args[1];size_t argc=1;char path[PATH_MAX];struct snapshot s;
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=1||root_arg(env,args[0],path)<0)return reject(env);
  struct open_how how={.flags=O_RDONLY|O_DIRECTORY|O_CLOEXEC,.resolve=RESOLVE_NO_MAGICLINKS|RESOLVE_NO_SYMLINKS};
  int fd=(int)syscall(SYS_openat2,AT_FDCWD,path,&how,sizeof(how));
  if(fd<0)return reject(env);
  if(inspect(fd,&s)<0||!S_ISDIR(s.st.stx_mode)){close(fd);return reject(env);}
  return transfer(env,fd);
}
static napi_value open_entry(napi_env env,napi_callback_info info){
  napi_value args[3],result;size_t argc=3;int parent,anchor=-1,proc=-1,fd=-1;bool directory;
  char name[256],fd_name[32];struct snapshot p,a,s;
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=3||
     (parent=fd_arg(env,args[0]))<0||key_arg(env,args[1],name)<0||
     napi_get_value_bool(env,args[2],&directory)!=napi_ok||inspect(parent,&p)<0||!S_ISDIR(p.st.stx_mode))return reject(env);
  anchor=anchored_at(parent,name,O_PATH|O_CLOEXEC,0);
  if(anchor<0){
    if(errno==ENOENT&&!directory&&napi_get_null(env,&result)==napi_ok)return result;
    return reject(env);
  }
  if(inspect(anchor,&a)<0||!same_mount(&p,&a)||(directory?!S_ISDIR(a.st.stx_mode):!S_ISREG(a.st.stx_mode)))goto fail;
  proc=proc_dir();
  if(proc<0)goto fail;
  snprintf(fd_name,sizeof(fd_name),"%d",anchor);
  fd=openat(proc,fd_name,O_RDONLY|O_CLOEXEC|O_NONBLOCK|(directory?O_DIRECTORY:0));
  if(fd<0||inspect(fd,&s)<0||!same_snapshot(&a,&s))goto fail;
  close(proc);close(anchor);return transfer(env,fd);
fail:
  if(fd>=0)close(fd);
  if(proc>=0)close(proc);
  close(anchor);return reject(env);
}
static napi_value create_stage(napi_env env,napi_callback_info info){
  napi_value args[2];size_t argc=2;char name[256];int parent;struct snapshot p,s;
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=2||
     (parent=fd_arg(env,args[0]))<0||key_arg(env,args[1],name)<0||!stage_name(name)||
     inspect(parent,&p)<0||!stage_dir(&p))return reject(env);
  int fd=anchored_at(parent,name,O_RDWR|O_CREAT|O_EXCL|O_CLOEXEC,0600);
  if(fd<0)return reject(env);
  /* A failed receipt remains unknown, never unlink or truncate this name. */
  if(inspect(fd,&s)<0||!same_mount(&p,&s)||!service_file(&s,1)||s.st.stx_size!=0){close(fd);return reject(env);}
  return transfer(env,fd);
}
static napi_value link_file(napi_env env,napi_callback_info info){
  napi_value args[3],result;size_t argc=3;int source,target;char name[256],fd_name[32];struct snapshot s,t;
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=3||
     (source=fd_arg(env,args[0]))<0||(target=fd_arg(env,args[1]))<0||key_arg(env,args[2],name)<0||
     !final_name(name)||inspect(source,&s)<0||!service_file(&s,1)||inspect(target,&t)<0||
     !target_dir(&t)||!same_mount(&s,&t))return reject(env);
  int proc=proc_dir();
  if(proc<0)return reject(env);
  snprintf(fd_name,sizeof(fd_name),"%d",source);
  int rc=linkat(proc,fd_name,target,name,AT_SYMLINK_FOLLOW),failure=errno;
  close(proc);
  if(rc<0&&failure!=EEXIST)return reject(env);
  if(napi_create_string_utf8(env,rc==0?"linked":"exists",NAPI_AUTO_LENGTH,&result)!=napi_ok)return reject(env);
  return result;
}
static napi_value unlink_stage(napi_env env,napi_callback_info info){
  napi_value args[4],result;size_t argc=4;int parent,source,final;char name[256];
  struct snapshot p,s,f,a;
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=4||
     (parent=fd_arg(env,args[0]))<0||key_arg(env,args[1],name)<0||!stage_name(name)||
     (source=fd_arg(env,args[2]))<0||(final=fd_arg(env,args[3]))<0||source==final||
     inspect(parent,&p)<0||!stage_dir(&p)||inspect(source,&s)<0||!service_file(&s,2)||
     inspect(final,&f)<0||!service_file(&f,2)||!same_mount(&s,&p)||!same_snapshot(&s,&f))return reject(env);
  int anchor=anchored_at(parent,name,O_PATH|O_CLOEXEC,0);
  if(anchor<0)return reject(env);
  int valid=inspect(anchor,&a)==0&&same_snapshot(&a,&s);
  if(!valid){close(anchor);return reject(env);}
  /* The private stage and one-intent writer contract forbids a concurrent
   * replacement of this stage name. No target/final path is accepted here. */
  int rc=unlinkat(parent,name,0);
  close(anchor);
  if(rc<0||napi_get_undefined(env,&result)!=napi_ok)return reject(env);
  return result;
}
/* Owner-confirmed conflict cleanup: independent named foreign object is
 * evidence only. The ONLY mutation is unlinkat of verified private stage. */
static napi_value unlink_conflict_stage(napi_env env,napi_callback_info info){
  napi_value args[6],result;size_t argc=6;int parent,source,target,foreign;
  int a=-1,b=-1;char stage[256],final[256];
  struct snapshot p,s,t,f,as,bs,again_s,again_f;
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=6||
     (parent=fd_arg(env,args[0]))<0||key_arg(env,args[1],stage)<0||!stage_name(stage)||
     (source=fd_arg(env,args[2]))<0||(target=fd_arg(env,args[3]))<0||
     key_arg(env,args[4],final)<0||!final_name(final)||(foreign=fd_arg(env,args[5]))<0||
     source==foreign||parent==target||
     inspect(parent,&p)<0||!stage_dir(&p)||inspect(source,&s)<0||!service_file(&s,1)||
     inspect(target,&t)<0||!target_dir(&t)||inspect(foreign,&f)<0||!S_ISREG(f.st.stx_mode)||
     !same_mount(&p,&s)||!same_mount(&p,&t)||!same_mount(&p,&f)||
     same_object(&p,&t)||same_object(&s,&f))return reject(env);
  a=anchored_at(parent,stage,O_PATH|O_CLOEXEC,0);
  if(a<0)return reject(env);
  b=anchored_at(target,final,O_PATH|O_CLOEXEC,0);
  if(b<0){close(a);return reject(env);}
  int valid=inspect(a,&as)==0&&same_snapshot(&as,&s)&&inspect(b,&bs)==0&&same_snapshot(&bs,&f)&&
    inspect(source,&again_s)==0&&same_snapshot(&again_s,&s)&&inspect(foreign,&again_f)==0&&same_snapshot(&again_f,&f);
  if(!valid){close(b);close(a);return reject(env);}
  int rc=unlinkat(parent,stage,0);
  close(b);close(a);
  if(rc<0||napi_get_undefined(env,&result)!=napi_ok)return reject(env);
  return result;
}
/* Resumable capture primitives. Only an exact private-stage name and open
 * descriptor may be mutated. The caller must enforce the durable capture
 * protocol, one exclusive worker, qualified mount/profile and journal claim;
 * these functions never authorize a public/legacy upload or publish by name. */
#define CAPTURE_PART (8ULL * 1024 * 1024)
#define CAPTURE_FREE_FLOOR (64ULL * 1024 * 1024)
#define CAPTURE_SAFE_INT 9007199254740991ULL
static int capture_number(napi_env env,napi_value value,uint64_t *out){
  double n;
  if(napi_get_value_double(env,value,&n)!=napi_ok||!isfinite(n)||n<0||n>CAPTURE_SAFE_INT||(double)(uint64_t)n!=n)return -1;
  *out=(uint64_t)n;return 0;
}
static int capture_bound(int parent,const char *name,int source,struct snapshot *s){
  struct snapshot p,a;
  if(!stage_name(name)||inspect(parent,&p)<0||!stage_dir(&p)||inspect(source,s)<0||
     !service_file(s,1)||!same_mount(&p,s))return -1;
  int flags=fcntl(source,F_GETFL);
  if(flags<0||(flags&O_ACCMODE)!=O_RDWR||(flags&O_APPEND))return -1;
  int anchor=anchored_at(parent,name,O_PATH|O_CLOEXEC,0);
  if(anchor<0)return -1;
  int valid=inspect(anchor,&a)==0&&same_snapshot(&a,s);
  close(anchor);return valid?0:-1;
}
static int capture_blocks(int fd,uint64_t size){
  struct statx st;
  unsigned mask=STATX_BLOCKS|STATX_SIZE;
  return statx(fd,"",AT_EMPTY_PATH|AT_STATX_FORCE_SYNC,mask,&st)==0&&
    (st.stx_mask&mask)==mask&&st.stx_size==size&&st.stx_blocks>=(size+511)/512;
}
static int capture_free(int fd,uint64_t size){
  struct statvfs vfs;
  if(fstatvfs(fd,&vfs)<0||!vfs.f_frsize||(vfs.f_flag&ST_RDONLY))return 0;
  /* Division avoids multiplication overflow from hostile/malformed statvfs.
   * size is bounded by the JS safe integer range; reserve is additional. */
  uint64_t need=size+CAPTURE_FREE_FLOOR, block=vfs.f_frsize;
  return vfs.f_bavail>=need/block+(need%block!=0);
}
static napi_value open_capture_stage(napi_env env,napi_callback_info info){
  napi_value args[4];size_t argc=4;int parent,anchor=-1,proc=-1,fd=-1;
  char name[256],fd_name[32];struct snapshot p,a,s;double handle_type;bool is_buffer;
  void *expected;size_t expected_len;
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=4||
     (parent=fd_arg(env,args[0]))<0||key_arg(env,args[1],name)<0||!stage_name(name)||
     napi_get_value_double(env,args[2],&handle_type)!=napi_ok||!isfinite(handle_type)||
     handle_type<INT32_MIN||handle_type>INT32_MAX||(double)(int32_t)handle_type!=handle_type||
     napi_is_buffer(env,args[3],&is_buffer)!=napi_ok||!is_buffer||
     napi_get_buffer_info(env,args[3],&expected,&expected_len)!=napi_ok||!expected_len||expected_len>HANDLE_LIMIT||
     inspect(parent,&p)<0||!stage_dir(&p))return reject(env);
  anchor=anchored_at(parent,name,O_PATH|O_CLOEXEC,0);
  if(anchor<0)return reject(env);
  if(inspect(anchor,&a)<0||!service_file(&a,1)||!same_mount(&p,&a)||
     a.h.handle_type!=(int32_t)handle_type||a.h.handle_bytes!=expected_len||memcmp(a.h.bytes,expected,expected_len))goto fail;
  proc=proc_dir();if(proc<0)goto fail;
  snprintf(fd_name,sizeof(fd_name),"%d",anchor);
  fd=openat(proc,fd_name,O_RDWR|O_CLOEXEC|O_NONBLOCK);
  if(fd<0||capture_bound(parent,name,fd,&s)<0||!same_snapshot(&a,&s))goto fail;
  close(proc);close(anchor);return transfer(env,fd);
fail:
  if(fd>=0)close(fd);
  if(proc>=0)close(proc);
  close(anchor);return reject(env);
}
static napi_value allocate_capture(napi_env env,napi_callback_info info){
  napi_value args[4],result;size_t argc=4;int parent,source;char name[256];uint64_t size;struct snapshot before,after;
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=4||
     (parent=fd_arg(env,args[0]))<0||key_arg(env,args[1],name)<0||(source=fd_arg(env,args[2]))<0||
     capture_number(env,args[3],&size)<0||!size||capture_bound(parent,name,source,&before)<0)return reject(env);
  if(before.st.stx_size==0){
    if(!capture_free(source,size)||fallocate(source,0,0,(off_t)size)<0)return reject(env);
  }else if(before.st.stx_size!=size||!capture_blocks(source,size))return reject(env);
  /* No posix_fallocate emulation, sparse truncate, resize or uncertain ACK.
   * Repeated exact fully allocated stage is allowed after lost allocation ACK. */
  if(fsync(source)<0||capture_bound(parent,name,source,&after)<0||!same_object(&before,&after)||
     after.st.stx_size!=size||!capture_blocks(source,size)||napi_get_undefined(env,&result)!=napi_ok)return reject(env);
  return result;
}
static napi_value write_capture_part(napi_env env,napi_callback_info info){
  napi_value args[6],result;size_t argc=6;int parent,source;char name[256];uint64_t size,offset;struct snapshot before,after;
  bool is_buffer;void *bytes;size_t length;
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=6||
     (parent=fd_arg(env,args[0]))<0||key_arg(env,args[1],name)<0||(source=fd_arg(env,args[2]))<0||
     capture_number(env,args[3],&size)<0||capture_number(env,args[4],&offset)<0||
     !size||offset>=size||offset%CAPTURE_PART||napi_is_buffer(env,args[5],&is_buffer)!=napi_ok||!is_buffer||
     napi_get_buffer_info(env,args[5],&bytes,&length)!=napi_ok||length!=(size-offset<CAPTURE_PART?size-offset:CAPTURE_PART)||
     capture_bound(parent,name,source,&before)<0||before.st.stx_size!=size||!capture_blocks(source,size))return reject(env);
  size_t written=0;
  while(written<length){
    ssize_t n=pwrite(source,(const unsigned char *)bytes+written,length-written,(off_t)(offset+written));
    if(n<0&&errno==EINTR)continue;
    if(n<=0)return reject(env);
    written+=(size_t)n;
  }
  if(fsync(source)<0||capture_bound(parent,name,source,&after)<0||!same_object(&before,&after)||
     after.st.stx_size!=size||!capture_blocks(source,size)||napi_get_undefined(env,&result)!=napi_ok)return reject(env);
  return result;
}
static napi_value cancel_capture_stage(napi_env env,napi_callback_info info){
  napi_value args[3],result;size_t argc=3;int parent,source,anchor;char name[256];struct snapshot s;
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=3||
     (parent=fd_arg(env,args[0]))<0||key_arg(env,args[1],name)<0||(source=fd_arg(env,args[2]))<0||
     capture_bound(parent,name,source,&s)<0||unlinkat(parent,name,0)<0)return reject(env);
  anchor=anchored_at(parent,name,O_PATH|O_CLOEXEC,0);
  if(anchor>=0){close(anchor);return reject(env);}
  if(errno!=ENOENT||napi_get_undefined(env,&result)!=napi_ok)return reject(env);
  return result;
}
static int set_string(napi_env env,napi_value obj,const char *name,const char *text){
  napi_value value;
  return napi_create_string_utf8(env,text,NAPI_AUTO_LENGTH,&value)==napi_ok&&napi_set_named_property(env,obj,name,value)==napi_ok;
}
static int set_uint(napi_env env,napi_value obj,const char *name,uint64_t n){
  char buf[32];snprintf(buf,sizeof(buf),"%" PRIu64,n);return set_string(env,obj,name,buf);
}
static int set_time(napi_env env,napi_value obj,const char *name,struct statx_timestamp t){
  char buf[48];snprintf(buf,sizeof(buf),"%" PRId64 ":%u",(int64_t)t.tv_sec,t.tv_nsec);return set_string(env,obj,name,buf);
}
static int set_u32(napi_env env,napi_value obj,const char *name,uint32_t n){
  napi_value v;return napi_create_uint32(env,n,&v)==napi_ok&&napi_set_named_property(env,obj,name,v)==napi_ok;
}
static napi_value snapshot_fd(napi_env env,napi_callback_info info){
  napi_value args[1],result,h,type;size_t argc=1;int fd;struct snapshot s;
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=1||
     (fd=fd_arg(env,args[0]))<0||inspect(fd,&s)<0)return reject(env);
  if(napi_create_object(env,&result)!=napi_ok||
     !set_string(env,result,"type",S_ISDIR(s.st.stx_mode)?"directory":"file")||
     !set_uint(env,result,"mountId",s.st.stx_mnt_id)||!set_uint(env,result,"devMajor",s.st.stx_dev_major)||
     !set_uint(env,result,"devMinor",s.st.stx_dev_minor)||!set_uint(env,result,"size",s.st.stx_size)||
     !set_time(env,result,"mtime",s.st.stx_mtime)||!set_time(env,result,"ctime",s.st.stx_ctime)||
     !set_u32(env,result,"mode",s.st.stx_mode)||!set_u32(env,result,"nlink",s.st.stx_nlink)||
     !set_u32(env,result,"uid",s.st.stx_uid)||!set_u32(env,result,"gid",s.st.stx_gid)||
     napi_create_buffer_copy(env,s.h.handle_bytes,s.h.bytes,NULL,&h)!=napi_ok||
     napi_create_int32(env,s.h.handle_type,&type)!=napi_ok||
     napi_set_named_property(env,result,"handle",h)!=napi_ok||napi_set_named_property(env,result,"handleType",type)!=napi_ok)return reject(env);
  return result;
}
NAPI_MODULE_INIT(){
  const napi_property_descriptor methods[]={
    {.utf8name="openRoot",.method=open_root},{.utf8name="openEntry",.method=open_entry},
    {.utf8name="snapshot",.method=snapshot_fd},{.utf8name="createStage",.method=create_stage},
    {.utf8name="linkFile",.method=link_file},{.utf8name="unlinkOwnStage",.method=unlink_stage},
    {.utf8name="unlinkConflictStage",.method=unlink_conflict_stage},
    {.utf8name="openCaptureStage",.method=open_capture_stage},
    {.utf8name="allocateCapture",.method=allocate_capture},
    {.utf8name="writeCapturePart",.method=write_capture_part},
    {.utf8name="cancelCaptureStage",.method=cancel_capture_stage},
  };
  if(napi_define_properties(env,exports,sizeof(methods)/sizeof(methods[0]),methods)!=napi_ok)return reject(env);
  return exports;
}
