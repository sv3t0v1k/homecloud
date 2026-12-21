#!/usr/bin/env python3
"""Offline regression for fixed PR identities, actual ordered parents and phase admission."""
import importlib.util
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT=Path(__file__).resolve().parent
def mod(name,file):
    spec=importlib.util.spec_from_file_location(name,ROOT/file)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
e=mod("merge_for_test","merge-evidence.py")
A="1"*40;B="2"*40
def evidence(role="A",actual=A):
    number,branch,head=e.PULLS[role]
    return {"number":number,"state":"closed","merged":True,"merged_at":"2026-12-21T11:00:00Z",
            "draft":False,"merge_commit_sha":actual,"base":{"ref":"test","repo":{"full_name":e.REPO}},
            "head":{"ref":branch,"sha":head,"repo":{"full_name":e.REPO}}}

class Canonical(unittest.TestCase):
    def test_exact_merge_both(self):
        self.assertEqual(e.parse_pull("A",evidence()),A)
        # Positive transport fixture only; the checked-in B PR remains unassigned.
        branch,head=e.PULLS["B"][1:]
        with patch.dict(e.PULLS,{"B":(9001,branch,head)}):
            value=evidence("B",B)
            self.assertEqual(e.parse_pull("B",value),B)
            for other in (dict(value,number=181),dict(value,head=dict(value["head"],sha=e.REVIEW))):
                with self.assertRaises(ValueError):e.parse_pull("B",other)
    def test_open_never_uses_synthetic_merge(self):
        x=evidence();x.update(state="open",merged=False,merged_at=None,draft=True)
        self.assertIsNone(e.parse_pull("A",x))
        with patch.object(e,"pull",return_value=None),self.assertRaises(e.Pending):
            e.admit(Path("/synthetic"),"A")
    def test_closed_unmerged_and_wrong_proof(self):
        for k,bad in (("number",181),("state","open"),("merged",False),("merged_at",None),("draft",True),
                      ("merge_commit_sha",e.A_HEAD),("merge_commit_sha",e.PRE_TEST),("merge_commit_sha",[])):
            x=dict(evidence(),**{k:bad})
            with self.subTest(k=k,bad=bad),self.assertRaises(ValueError):e.parse_pull("A",x)
        for side,k,bad in (("base","ref","main"),("head","sha",e.B_HEAD),("head","ref","anything"),
                           ("head","repo",{"full_name":"other/homecloud"}),("base","repo",None)):
            x=evidence();x[side][k]=bad
            with self.subTest(side=side,k=k),self.assertRaises(ValueError):e.parse_pull("A",x)
    def test_b_cannot_alias_a(self):
        with patch.object(e,"pull",return_value=A),self.assertRaises(ValueError):
            e.admit(Path("/synthetic"),"B",source=A)
    def test_wrong_reported_sha_does_not_fetch(self):
        with patch.object(e,"pull",return_value=A),patch.object(e,"verify_current") as verify:
            with self.assertRaises(ValueError):e.admit(Path("/synthetic"),"A",exact=B)
            verify.assert_not_called()
    def test_test_tip_checked_before_and_after(self):
        rp=Path("/synthetic")
        with patch.object(e,"test_tip",return_value=B),patch.object(e,"fetch_tree") as f,self.assertRaises(ValueError):
            e.verify_current(rp,"A",A)
        f.assert_not_called()
        raw=f"tree {e.A_TREE}\nparent {e.PRE_TEST}\nparent {e.A_HEAD}\n\nmerge\n".encode()
        with patch.object(e,"test_tip",side_effect=[A,B]),patch.object(e,"fetch_tree"),patch.object(e,"git",return_value=raw),self.assertRaises(ValueError):
            e.verify_current(rp,"A",A)
    def test_exact_b_requires_immediate_first_parent_a(self):
        rp=Path("/synthetic")
        for first,second,expected in [(A,e.B_HEAD,True),(e.PRE_TEST,e.B_HEAD,False),(e.B_HEAD,A,False),(A,e.A_HEAD,False)]:
            raw=f"tree {e.B_TREE}\nparent {first}\nparent {second}\n\nmerge\n".encode()
            with patch.object(e,"test_tip",return_value=B),patch.object(e,"fetch_tree"),patch.object(e,"git",return_value=raw):
                if expected:self.assertEqual(e.verify_current(rp,"B",B,source=A),B)
                else:
                    with self.assertRaises(ValueError):e.verify_current(rp,"B",B,source=A)
    def test_squash_rebase_stale_wrong_tree_and_extra_parents(self):
        def raw(tree,*parents):
            return ("tree "+tree+"\n"+"".join("parent "+v+"\n" for v in parents)+"\nmerge\n").encode()
        tree=e.B_TREE;good=(A,e.B_HEAD)
        e.merge_parents(raw(tree,*good),tree,good)
        cases=(raw(tree,A),raw(tree,e.B_HEAD,A),raw(tree,A,A),raw(e.A_TREE,*good),
               raw(tree,A,e.B_HEAD,e.PRE_TEST),raw(tree,A,e.REVIEW),raw(tree,e.PRE_TEST,e.B_HEAD))
        for x in cases:
            with self.subTest(x=x),self.assertRaises(ValueError):e.merge_parents(x,tree,good)
    def test_transport_no_secrets_or_foreign_sources(self):
        self.assertEqual(e.REPO,"sv3t0v1k/homecloud")
        self.assertEqual(e.PULLS["A"][0],175)
        branch,head=e.PULLS["B"][1:]
        for obsolete in (None,181,True,"9001"):
            with patch.dict(e.PULLS,{"B":(obsolete,branch,head)}),self.assertRaises(ValueError):e.approved_pull("B")
        self.assertNotIn("GH_TOKEN",e.SAFE_ENV);self.assertEqual(e.SAFE_ENV["GIT_ALLOW_PROTOCOL"],"https")
        with self.assertRaises(ValueError):e.no_duplicates([("merge_commit_sha",A),("merge_commit_sha",B)])
if __name__=="__main__":unittest.main(verbosity=2)
