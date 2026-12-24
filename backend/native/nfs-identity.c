#define _GNU_SOURCE
#include <node_api.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <linux/magic.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <unistd.h>

// NFS only, only invoked by the isolated read subprocess. No opening by
// handle (or privilege); compare opaque handle/type from an existing fd.
#define HANDLE_LIMIT 128
struct nfs_handle { uint32_t handle_bytes; int32_t handle_type; unsigned char bytes[HANDLE_LIMIT]; };
static napi_value rejected(napi_env env) {
  napi_throw_error(env,"ENFSIDENTITY","NFS descriptor unavailable");return NULL;
}
static int number_fd(napi_env env,napi_value value){
  double n;
  if(napi_get_value_double(env,value,&n)!=napi_ok||!isfinite(n)||n<0||n>INT_MAX||(double)(int)n!=n)return -1;
  return (int)n;
}
static int set_string(napi_env env,napi_value obj,const char *name,const char *s){
  napi_value value;
  return napi_create_string_utf8(env,s,NAPI_AUTO_LENGTH,&value)==napi_ok && napi_set_named_property(env,obj,name,value)==napi_ok;
}
static int set_uint(napi_env env,napi_value obj,const char *name,uint64_t n){
  char s[32];snprintf(s,sizeof(s),"%" PRIu64,n);return set_string(env,obj,name,s);
}
static int set_time(napi_env env,napi_value obj,const char *name,struct statx_timestamp t){
  char s[48];snprintf(s,sizeof(s),"%" PRId64 ":%u",(int64_t)t.tv_sec,t.tv_nsec);return set_string(env,obj,name,s);
}
static int set_u32(napi_env env,napi_value obj,const char *name,uint32_t n){
  napi_value value;return napi_create_uint32(env,n,&value)==napi_ok&&napi_set_named_property(env,obj,name,value)==napi_ok;
}
static napi_value snapshot(napi_env env,napi_callback_info info){
  napi_value args[1],result,handle_value,handle_type;size_t argc=1;
  int fd;struct statfs fs;struct statvfs vfs;struct statx st={0};
  if(napi_get_cb_info(env,info,&argc,args,NULL,NULL)!=napi_ok||argc!=1||(fd=number_fd(env,args[0]))<0)return rejected(env);
  unsigned mask=STATX_TYPE|STATX_MODE|STATX_NLINK|STATX_SIZE|STATX_MTIME|STATX_CTIME|STATX_MNT_ID;
  if(fstatfs(fd,&fs)<0||fs.f_type!=NFS_SUPER_MAGIC||fstatvfs(fd,&vfs)<0||!(vfs.f_flag&ST_RDONLY)||
     statx(fd,"",AT_EMPTY_PATH|AT_STATX_FORCE_SYNC,mask|STATX_UID|STATX_GID,&st)<0||(st.stx_mask&mask)!=mask||!st.stx_mnt_id||
     !(S_ISDIR(st.stx_mode)||(S_ISREG(st.stx_mode)&&st.stx_nlink==1)))return rejected(env);
  struct nfs_handle h={.handle_bytes=HANDLE_LIMIT};int mount_id=0;
  // Use the kernel UAPI layout directly for both glibc and musl.
  if(syscall(SYS_name_to_handle_at,fd,"",&h,&mount_id,AT_EMPTY_PATH)<0||
     h.handle_bytes==0||h.handle_bytes>HANDLE_LIMIT||mount_id<=0||(uint64_t)mount_id!=st.stx_mnt_id)return rejected(env);
  if(napi_create_object(env,&result)!=napi_ok||
     !set_string(env,result,"type",S_ISDIR(st.stx_mode)?"directory":"file")||
     !set_uint(env,result,"mountId",st.stx_mnt_id)||!set_uint(env,result,"devMajor",st.stx_dev_major)||!set_uint(env,result,"devMinor",st.stx_dev_minor)||
     !set_uint(env,result,"size",st.stx_size)||!set_time(env,result,"mtime",st.stx_mtime)||!set_time(env,result,"ctime",st.stx_ctime)||
     !set_u32(env,result,"mode",st.stx_mode)||!set_u32(env,result,"nlink",st.stx_nlink)||
     napi_create_buffer_copy(env,h.handle_bytes,h.bytes,NULL,&handle_value)!=napi_ok||
     napi_create_int32(env,h.handle_type,&handle_type)!=napi_ok||
     napi_set_named_property(env,result,"handle",handle_value)!=napi_ok||napi_set_named_property(env,result,"handleType",handle_type)!=napi_ok)return rejected(env);
  // Keep the historical v2 required mask. V3 rejects missing optional
  // ownership evidence when qualifying its two controlled directories.
  if((st.stx_mask&(STATX_UID|STATX_GID))==(STATX_UID|STATX_GID) &&
     (!set_u32(env,result,"uid",st.stx_uid)||!set_u32(env,result,"gid",st.stx_gid)))return rejected(env);
  return result;
}
NAPI_MODULE_INIT(){
  const napi_property_descriptor method={.utf8name="snapshot",.method=snapshot};
  if(napi_define_properties(env,exports,1,&method)!=napi_ok)return rejected(env);
  return exports;
}
