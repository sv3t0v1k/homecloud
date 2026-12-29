#!/usr/bin/env python3
"""Pure v3 rendered authority tests; no Docker, NAS or live host writes."""
import copy, hashlib, importlib.util, json, pathlib, unittest

def load(path):
    s=importlib.util.spec_from_file_location(path.stem,path);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);return m
root=pathlib.Path(__file__).parent
c=load(root/'update-compatibility.py')
source={'version':3,'kind':'nfs4-appendonly','key':'nas','server':'10.77.0.1','exportPath':'/','filesystemRoot':'/','minor':2,'security':'sys','rootHandleSha256':'1'*64,'markerHandleSha256':'2'*64,'markerSha256':'3'*64,'stagingHandleSha256':'4'*64,'uploadDirectory':'inbox','uploadHandleSha256':'5'*64}
raw=json.dumps([source],sort_keys=True,separators=(',',':'))
reader_env='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES';writer_env='HOMECLOUD_NFS_APPEND_WRITER_SOURCES';role='nfs-append-writer'
image='ghcr.io/acme/backend@sha256:'+'1'*64

def bind(src,target,ro):return {'type':'bind','source':src,'target':target,'read_only':ro,'bind':{'create_host_path':False}}
read_mounts=[bind('/mnt/homecloud-external-append-read/nas','/external-libraries-append/nas',True),bind('/run/homecloud-nfs-append/transport','/run/homecloud-nfs-append',True)]
write_mounts=[bind('/mnt/homecloud-external-rw/nas','/external-libraries-rw/nas',False),bind('/run/homecloud-nfs-append/transport','/run/homecloud-nfs-append',False)]
writer={'image':'${RELEASE_BACKEND_IMAGE}','entrypoint':['/usr/local/bin/node','/app/dist/external-libraries/nfs-append/nfs-append-writer-entry.js'], 'command':[],'user':'1001:65533','network_mode':'none','read_only':True,'cap_drop':['ALL'],'security_opt':['no-new-privileges:true'],'restart':'unless-stopped','platform':'linux/amd64','init':True,'cpus':1.0,'mem_limit':'256m','memswap_limit':'256m','pids_limit':32, 'healthcheck':{'test':['CMD','/usr/local/bin/node','/app/dist/external-libraries/nfs-append/nfs-append-writer-health.js'],'interval':'5s','timeout':'3s','retries':5},'environment':{writer_env:raw},'volumes':write_mounts}
backend={'environment':{'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':'[]','HOMECLOUD_EXTERNAL_LIBRARY_WRITERS':'',reader_env:raw,'HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_UPLOAD_ENABLED':'1'},'volumes':read_mounts}
base={'name':'homecloud','services':{'backend':{'image':image,'environment':{'JWT_SECRET':'fixture'},'volumes':[bind('/store','/storage',False)]},'db':{'environment':{}}}}

def rendered():
    result=copy.deepcopy(base);b=result['services']['backend'];b['environment'].update(backend['environment']);b['volumes']+=copy.deepcopy(read_mounts)
    w=copy.deepcopy(writer);w.update(image=image,mem_limit='268435456',memswap_limit='268435456');result['services'][role]=w
    for m in w['volumes']:m.pop('read_only')
    return result

class AppendComposeTests(unittest.TestCase):
    def test_exact_v3_only_projection_normalizes_to_original(self):
        self.assertEqual(c.without_qualified_append_external(rendered(),backend,writer),base)
    def test_capture_requires_exact_paired_descriptor_and_rejects_all_unqualified_env(self):
        reader_capture='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES'
        writer_capture='HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES'
        fields=('rootHandleSha256','markerHandleSha256','markerSha256','stagingHandleSha256','uploadHandleSha256')
        payload=['nfs-append-v1']+[source[k] for k in ('version','kind','key','server','exportPath','filesystemRoot','minor','security','rootHandleSha256','markerHandleSha256','markerSha256','stagingHandleSha256','uploadDirectory','uploadHandleSha256')]+['.homecloud-nfs-staging',1001,65533]
        identity='nfs-append-v1:'+hashlib.sha256(json.dumps(payload,separators=(',',':'),ensure_ascii=False).encode()).hexdigest()
        descriptor={'protocol':'append-resumable-v1','sourceIdentity':identity,**{k:source[k] for k in fields}}
        encoded=json.dumps([descriptor],sort_keys=True,separators=(',',':'))
        b,w=copy.deepcopy(backend),copy.deepcopy(writer)
        b['environment'][reader_capture]=encoded;w['environment'][writer_capture]=encoded
        p=rendered();p['services']['backend']['environment'][reader_capture]=encoded;p['services'][role]['environment'][writer_capture]=encoded
        self.assertEqual(c.without_qualified_append_external(p,b,w),base)
        for env_key in (reader_capture,writer_capture):
            foreign=copy.deepcopy(base);foreign['services']['db']['environment'][env_key]=encoded
            with self.assertRaises(c.Incompatible):c.without_qualified_external(foreign,None)
            foreign=copy.deepcopy(p);foreign['services']['db']['environment'][env_key]=encoded
            with self.assertRaises(c.Incompatible):c.without_qualified_append_external(foreign,b,w)
        for wrong in ('[]',json.dumps([{**descriptor,'rootHandleSha256':'0'*64}],sort_keys=True,separators=(',',':')),json.dumps([descriptor,descriptor]),json.dumps([descriptor])):
            bf,wf,pf=copy.deepcopy(b),copy.deepcopy(w),copy.deepcopy(p)
            bf['environment'][reader_capture]=wrong;wf['environment'][writer_capture]=wrong;pf['services']['backend']['environment'][reader_capture]=wrong;pf['services'][role]['environment'][writer_capture]=wrong
            with self.assertRaises(c.Incompatible):c.without_qualified_append_external(pf,bf,wf)
        for side in ('reader','writer'):
            bf,wf,pf=copy.deepcopy(b),copy.deepcopy(w),copy.deepcopy(p)
            if side=='reader':bf['environment'].pop(reader_capture);pf['services']['backend']['environment'].pop(reader_capture)
            else:wf['environment'].pop(writer_capture);pf['services'][role]['environment'].pop(writer_capture)
            with self.assertRaises(c.Incompatible):c.without_qualified_append_external(pf,bf,wf)
    def test_writer_cannot_inherit_network_or_rw_root_or_capabilities(self):
        for field,value in [('image','wrong'),('network_mode','bridge'),('cap_drop',[]),('read_only',False),('mem_limit','1g'),('entrypoint',['/bin/sh']),('healthcheck',{'test':['CMD','false']}),('privileged',True),('environment',{'JWT_SECRET':'leak'}),('volumes',[bind('/store','/storage',False)])]:
            with self.subTest(field=field),self.assertRaises(c.Incompatible):
                project=rendered();project['services'][role][field]=value;c.without_qualified_append_external(project,backend,writer)
    def test_protects_writer_and_read_projection_from_unqualified_mounts(self):
        for src,target in [('/mnt/homecloud-external-rw/nas','/other'),('/run/homecloud-nfs-append/transport','/other'),('/other','/external-libraries-append'),('/other','/run/homecloud-nfs-append')]:
            with self.subTest(src=src,target=target),self.assertRaises(c.Incompatible):
                project=rendered();project['services']['db']['volumes']=[bind(src,target,True)];c.without_qualified_append_external(project,backend,writer)
            with self.subTest(src=src,target=target),self.assertRaises(c.Incompatible):
                project=copy.deepcopy(base);project['services']['db']['volumes']=[bind(src,target,True)];c.without_qualified_external(project,None)
    def test_ro_backend_cannot_gain_writer_mount_or_env_or_mismatched_source(self):
        cases=[('volumes',write_mounts),('environment',{writer_env:raw}),('environment',{reader_env:'[]'})]
        for field,value in cases:
            with self.subTest(field=field),self.assertRaises(c.Incompatible):
                project=rendered();project['services']['backend'][field]=value;c.without_qualified_append_external(project,backend,writer)
    def test_old_local_projection_and_independent_v2_normalized_together(self):
        b=copy.deepcopy(backend); b['environment']['HOMECLOUD_EXTERNAL_LIBRARY_SOURCES']='[{"key":"disk","root":"/external-libraries/disk"}]';b['environment']['HOMECLOUD_EXTERNAL_LIBRARY_WRITERS']='disk'
        mounts=[bind('/mnt/homecloud-external/disk','/external-libraries/disk',True),bind('/mnt/homecloud-external/disk','/external-deposits/disk',False)]
        b['volumes']+=mounts
        p=rendered();p['services']['backend']['environment'].update(b['environment']);p['services']['backend']['volumes']+=mounts
        self.assertEqual(c.without_qualified_append_external(p,b,writer),base)

if __name__=='__main__':unittest.main()
