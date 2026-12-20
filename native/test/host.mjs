// Optional Mac adapter for the existing compatibility matrix. Only the test
// harness uses Node; the actual client and server inherit the system PATH.
import { strict as assert } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../../bin/standalone/darwin-arm64/teamlink',import.meta.url));
const env = root => ({
  PATH:'/usr/bin:/bin', HOME:root, TMPDIR:root, AI_AGENT:'1', LANG:'en_US.UTF-8',
  TEAMLINK_HOME: process.env.TEAMLINK_HOME || join(root,'app-home'),
});

export async function standaloneServer(data) {
  const app = spawn(bin,['server','start','--data',data,'--port','0'],{
    cwd:dirname(data),env:env(dirname(data)),stdio:['ignore','pipe','inherit'],
  });
  const closed=once(app,'close');
  const timeout=setTimeout(()=>app.kill(),15000);
  const event=await Promise.race([once(app.stdout,'data'),closed]);
  clearTimeout(timeout);
  const url=String(event[0]).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  if(!url){app.kill(); throw new Error('Missing native listener URL');}
  return {url,close:async()=>{app.kill('SIGTERM'); assert.deepEqual(await closed,[0,null]);}};
}

function invoke(argv, cwd, input='') {
  return new Promise((resolve,reject)=>{
    const p = spawn(bin,argv,{cwd,env:env(dirname(cwd)),timeout:15000});
    let out='',err='';
    p.stdout.setEncoding('utf8').on('data',s=>out+=s);
    p.stderr.setEncoding('utf8').on('data',s=>err+=s);
    p.once('error',reject);
    p.once('close',code=>code===0 ? resolve(out) : reject(new Error(`${argv[0]} (${code}): ${err}`)));
    p.stdin.on('error',()=>{}); p.stdin.end(input);
  });
}

export const client = {
  label:'Mac-native',
  async runCli(argv,cwd,print) { print(await invoke(argv,cwd)); return 0; },
  runHook(event,tool,input,cwd) { return invoke(['hook',event,'--tool',tool],cwd,input); },
};

export function checkUpgrade(data,label,target) {
  mkdirSync(target);
  const file=join(target,'teamlink.db');
  copyFileSync(join(data,'teamlink.db'),file);
  const options={cwd:target,env:env(target),encoding:'utf8',stdio:['ignore','pipe','pipe']};
  execFileSync(bin,['server','add-repo','--data',target,'--repo','https://example.invalid/teamlink'],options);
  const status=JSON.parse(execFileSync(bin,['server','check','--data',target,'--json'],options));
  assert.equal(status.integrity,'ok');
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,3);
    assert.equal(db.prepare('SELECT count(*) AS n FROM members').get().n,2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM notices').get().n,4);
    assert.equal(db.prepare('SELECT count(*) AS n FROM recipients WHERE acked_at IS NOT NULL').get().n,3);
    const row=db.prepare('SELECT summary FROM notices n JOIN recipients r ON r.notice_id=n.id WHERE r.acked_at IS NULL').all();
    assert.deepEqual(row.map(x=>x.summary),['升级后仍需送达']);
  } finally {db.close();}
  console.log(`PASS database upgrade ${label} → Mac-native: integrity, 2 members, 3 delivered, 1 pending`);
}
