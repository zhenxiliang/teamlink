#!/usr/bin/env python3
"""Durability and isolation at the actual app boundary. Disposable data only."""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess as sp
import tempfile
import time
import unittest

from standalone import Fixture, Device

PROJECT = Path(__file__).resolve().parents[2]
APP = PROJECT/'bin/standalone/darwin-arm64/teamlink'
REPO = 'https://example.org/team/demo.git'


class NativeContract(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='tl-qa-')
        self.addCleanup(tmp.cleanup)
        self.f = Fixture(APP, Path(tmp.name))
        self.db = self.f.data/'teamlink.db'

    def pair(self):
        f = self.f
        one = f.admin('init','--repo',REPO)['invite']
        two = f.admin('invite')[0]
        server = f.server()
        server.__enter__()
        self.addCleanup(server.__exit__, None, None, None)
        a,b = Device(f,'alice'),Device(f,'bo')
        a.setup(one)
        b.setup(two)
        return a,b

    def test_unsupported_database_not_modified(self):
        self.f.data.mkdir()
        for version in (0, 77):
            with contextlib.closing(sqlite3.connect(self.db)) as db:
                db.executescript(f'CREATE TABLE unrelated(v); INSERT INTO unrelated VALUES (123); PRAGMA user_version={version};')
            before = hashlib.sha256(self.db.read_bytes()).digest()
            msg = self.f.run('server','init','--data',self.f.data,'--repo',REPO,code=1)
            self.assertIn('未迁移', msg)
            self.assertEqual(before,hashlib.sha256(self.db.read_bytes()).digest())
            self.db.unlink()

    def test_v2_snapshot_before_migration_and_no_replay(self):
        f=self.f
        f.data.mkdir()
        old=(PROJECT/'src/server/sql/schema.sql').read_text()
        old=old.replace(', via TEXT, basis TEXT','').replace(', expires_at TEXT, member_id TEXT','')
        old=old.replace('  acked_at TEXT, attempts INTEGER NOT NULL DEFAULT 0,','')
        old='\n'.join(line for line in old.splitlines() if 'recipients_unacked' not in line)
        self.assertNotIn('acked_at',old)
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            db.executescript(old+"""
                PRAGMA user_version=2;
                INSERT INTO invites(code,created_at) VALUES ('expired-fixture','2024');
                INSERT INTO recipients VALUES ('n1','m1','2025-01-01T00:00:00.000Z','session');
                INSERT INTO recipients VALUES ('n2','m1',NULL,NULL);
            """)
        self.assertIn('升级',f.run('server','check','--data',f.data,code=1))
        self.assertTrue(f.admin('add-repo','--repo',REPO)['created'])
        self.assertEqual(f.query('PRAGMA user_version'),[(3,)])
        self.assertEqual(f.query('SELECT acked_at,attempts FROM recipients ORDER BY notice_id'),
                         [('2025-01-01T00:00:00.000Z',1),(None,0)])
        self.assertEqual(f.query('SELECT expires_at IS NOT NULL FROM invites'),[(1,)])
        self.assertFalse(f.admin('add-repo','--repo',REPO)['created'])
        snapshots=list((f.data/'backups').glob('before-v2-*.db'))
        self.assertEqual(len(snapshots),1)
        with contextlib.closing(sqlite3.connect(snapshots[0].as_uri()+'?mode=ro',uri=True)) as copy:
            self.assertEqual(copy.execute('PRAGMA user_version').fetchone()[0],2)
            self.assertEqual(copy.execute('SELECT COUNT(*) FROM recipients').fetchone()[0],2)
            self.assertNotIn('acked_at',[row[1] for row in copy.execute('PRAGMA table_info(recipients)')])
            self.assertEqual(copy.execute('PRAGMA quick_check').fetchone()[0],'ok')

    def test_closed_consumer_does_not_confirm_or_burn_stop(self):
        a,b = self.pair()
        question = a.send('ask',b.name,'周一是否验收？')
        read_end,write_end = os.pipe()
        os.close(read_end)
        data = json.dumps({'cwd':str(b.path),'session_id':'bo-closed'})
        try:
            p = sp.run([APP,'hook','stop','--tool','codex'],cwd=b.path,env=b.env,input=data.encode(),
                       stdout=write_end,stderr=sp.PIPE,timeout=9)
        finally:
            os.close(write_end)
        self.assertEqual((p.returncode,p.stderr),(0,b''))
        state = b.path/'.git/teamlink'
        self.assertFalse(list((state/'acks').glob('*.json')))
        self.assertFalse(list((state/'sessions').glob('*/stop.json')))
        self.assertEqual(a.obj('thread',question)['recipients'][0]['state'],'handed')
        b.hook('session-end',session='closed')
        self.assertIn('周一是否验收',b.hook('session-start',session='retry'))
        b.hook('post-tool',session='retry')
        self.assertEqual(a.obj('thread',question)['recipients'][0]['state'],'acknowledged')

    def test_cjk_link_policy_follows_shared_rules(self):
        a,b=self.pair()
        before=self.f.query('SELECT COUNT(*) FROM notices')
        for msg in ('见https://docs.example.org/a','见 https://docs.example.org/a','（https://docs.example.org/a）'):
            with self.subTest(msg=msg):
                self.assertIn('域名',a.cli('notify','--to',b.name,'--summary',msg,code=1))
        self.assertEqual(before,self.f.query('SELECT COUNT(*) FROM notices'))
        self.f.admin('policy','--allow-domain','example.org')
        a.send('notify','--to',b.name,'--summary','见https://docs.example.org/a')

    def test_symlink_parent_with_missing_leaf(self):
        a,b=self.pair()
        other = self.f.root/'another'
        other.mkdir()
        (a.path/'docs').symlink_to(other,target_is_directory=True)
        self.assertIn('链接',a.cli('fact','规则','七天','--basis','checked',code=1))
        self.assertEqual(list(other.iterdir()),[])
        (b.path/'.team').symlink_to(other,target_is_directory=True)
        state = b.path/'.git/teamlink'
        state.mkdir(exist_ok=True)
        (state/'backoff.json').write_text(json.dumps({'until':int(time.time()*1000)+50000}))
        self.assertIn('链接',b.cli('notify','--to',a.name,'--summary','暂存',code=1))
        self.assertEqual(list(other.iterdir()),[])

    def test_hardlinked_instructions_are_not_split(self):
        a,_=self.pair()
        agents,claude=a.path/'AGENTS.md',a.path/'CLAUDE.md'
        agents.write_text('已有的项目约定\n')
        os.link(agents,claude)
        self.assertIn('硬链接',a.cli('install',code=1))
        self.assertTrue(agents.samefile(claude))
        self.assertEqual(agents.read_text(),'已有的项目约定\n')
        self.assertFalse((a.path/'.codex/hooks.json').exists())
        claude.unlink()
        claude.symlink_to('AGENTS.md')
        a.cli('install')
        self.assertTrue(claude.is_symlink())
        self.assertEqual(claude.read_text().count('teamlink:start'),1)

    def test_repository_binding_is_verified_before_replacing_config(self):
        a,_=self.pair()
        cfg=a.path/'.teamlink.json'
        cfg.write_text(json.dumps({**json.loads(cfg.read_text()),'other':{'keep':True}}))
        old=cfg.read_bytes()
        self.assertIn('未登记',a.cli('link','--repo-id','r_missing',code=1))
        self.assertEqual(cfg.read_bytes(),old)
        second=self.f.admin('add-repo','--repo','https://example.org/team/two.git')['repoId']
        a.cli('link')
        self.assertEqual(cfg.read_bytes(),old)
        a.cli('link','--repo-id',second)
        self.assertEqual(json.loads(cfg.read_text())['repoId'],second)
        self.assertEqual(json.loads(cfg.read_text())['other'],{'keep':True})
        cfg.unlink()
        self.assertIn('--repo-id',a.cli('link',code=1))
        self.assertFalse(cfg.exists())

    def test_status_links_to_decisions_and_never_marks_read(self):
        a,b=self.pair()
        q=a.send('ask',b.name,'结算日期？')
        ans=b.send('reply',q,'可能周一','--basis','推测')
        s=a.obj('status')
        self.assertEqual((s['waiting'],s['replies'],s['needsCheck']),(0,1,1))
        self.assertIn('teamlink replies --needs-check',a.cli('status'))
        self.assertEqual(self.f.query('SELECT delivered_at,acked_at FROM recipients WHERE notice_id=?',(ans,)),[(None,None)])
        b.send('reply',q,'周二','--basis','查证过')
        self.assertEqual(a.obj('status')['needsCheck'],0)

    def test_invalid_inputs_never_create_managed_files(self):
        a,_=self.pair()
        config=a.path/'.codex/hooks.json'
        config.parent.mkdir()
        original=b'{"hooks":{},"hooks":{"Stop":[]}}'
        config.write_bytes(original)
        self.assertIn('JSON',a.cli('install',code=1))
        self.assertEqual(config.read_bytes(),original)
        self.assertFalse((a.path/'AGENTS.md').exists())
        self.assertFalse((a.path/'.claude/settings.local.json').exists())

    def test_tracked_outbox_never_replayed(self):
        a,b=self.pair()
        folder=a.path/'.team/outbox'
        folder.mkdir(parents=True,exist_ok=True)
        pretend=folder/'local.json'
        pretend.write_text(json.dumps({'repoId':json.loads((a.path/'.teamlink.json').read_text())['repoId'],
                                     'type':'message','summary':'本地草稿','to':[b.name]}))
        sp.run(['/usr/bin/git','add','-f','--','.team/outbox/local.json'],cwd=a.path,env=a.env,check=True)
        self.assertIn('Git',a.cli('retry',code=1))
        a.hook('post-tool')
        self.assertTrue(pretend.is_file())
        self.assertNotIn('本地草稿',b.cli('inbox'))


if __name__=='__main__':
    unittest.main(verbosity=2)
