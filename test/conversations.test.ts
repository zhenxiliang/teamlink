// 指向同一份记录的三种视角：投递、待答、历史。读历史不能代替 hook 确认。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { as, delivered, devs, engine, fails, fresh, latestNotice, memberId, postTool, repoId, signed } from './helpers.ts';

test('已交给 hook 的问题不会从待答消失；回答后移出待办，更正按写入顺序且只读', async () => {
  fresh();
  const { alice, bob } = devs;
  const result = await as(alice, 'ask', 'bob', '接口用哪个版本？', '--track');
  const q = latestNotice().id;
  assert.ok(result.includes(q) && result.includes('teamlink thread'));
  assert.equal(latestNotice().summary, '接口用哪个版本？');
  const pending = async () => JSON.parse(await as(bob, 'pending', '--json'));
  const mine = JSON.parse(await as(alice, 'pending', '--waiting', '--json'));
  assert.equal(mine.waiting, 1);
  assert.equal(mine.items[0].peer, 'bob');
  assert.equal(mine.items[0].state, 'queued');
  assert.equal((await pending()).toMe, 1);
  assert.match(await as(bob, 'pending'), /待我回答 1/);
  assert.ok(!delivered(q, 'bob'));
  assert.match(await postTool(bob, 'b1'), /接口用哪个版本/);
  assert.equal((await pending()).items[0].state, 'handed');
  assert.equal(await postTool(bob, 'b1'), '');
  assert.equal((await pending()).items[0].state, 'acknowledged');
  assert.equal((await pending()).toMe, 1);
  await as(bob, 'reply', q, '第一版', '--basis', '推测');
  const a = latestNotice().id;
  await as(bob, 'reply', q, '第二版', '--basis', '查证过', '--track');
  const b = latestNotice().id;
  engine.store.run("UPDATE notices SET created_at='2026-12-01T00:00:00Z' WHERE id IN (?,?)", a, b);
  assert.equal((await pending()).toMe, 0);
  assert.equal(JSON.parse(await as(alice, 'pending', '--json')).waiting, 0);
  for (const id of [q,a,b]) {
    const t = JSON.parse(await as(alice, 'thread', id, '--json'));
    assert.equal(t.root.id, q);
    assert.equal(t.answerCount, 2);
    assert.deepEqual(t.answers.map((v:{id:string})=>v.id), [a,b]);
    assert.equal(t.answers[1].basis, 'checked');
    assert.equal(t.answers[1].summary, '第二版');
  }
  assert.match(await as(bob, 'thread', q), /最新.*查证过.*第二版/);
  assert.ok(!delivered(a, 'alice') && !delivered(b, 'alice'));
  assert.match(await postTool(alice, 'a1'), /第二版/);
});

test('查询只限本仓库的当事人，普通消息不向收件人透露其他成员，错误不可枚举', async () => {
  fresh();
  const { alice, bob, carol, dave } = devs;
  const other = engine.addRepo('test://other-team').id;
  const ack = await as(alice, 'notify', '--to', 'bob', '--to', 'carol', '--summary', '请改用新版本', '--track');
  const id = latestNotice().id;
  assert.ok(ack.includes(id));
  assert.deepEqual(JSON.parse(await as(alice, 'thread', id, '--json')).recipients.map((p:{name:string})=>p.name).sort(), ['bob','carol']);
  const view = await as(bob, 'thread', id, '--json');
  assert.doesNotMatch(view, /carol|client_id|clientId|member_id|session|device/i);
  assert.equal(JSON.parse(view).recipients.length, 1);
  const denied = (await signed(dave, 'GET', `/api/v2/thread?repoId=${repoId}&id=${id}`));
  const missing = (await signed(dave, 'GET', `/api/v2/thread?repoId=${repoId}&id=n_ffffffff12`));
  assert.equal(denied.status,404);
  assert.deepEqual(denied.body,missing.body);
  assert.equal((await signed(alice,'GET',`/api/v2/thread?repoId=${other}&id=${id}`)).status,404);
  assert.equal((await signed(bob,'GET',`/api/v2/pending?repoId=${other}`)).body.items.length,0);
  assert.equal(JSON.parse(await as(carol,'pending','--json')).toMe,0);
  await as(alice,'ask','bob','只有我们两个人能看到的问题');
  const q=latestNotice().id;
  await as(bob,'reply',q,'这是我的回答','--basis','确认');
  const a=latestNotice().id;
  for(const seed of [q,a]) assert.equal((await signed(dave,'GET',`/api/v2/thread?repoId=${repoId}&id=${seed}`)).status,404);
  assert.equal((await signed(alice,'GET',`/api/v2/thread?repoId=${other}&id=${a}`)).status,404);
});

test('待答按方向过滤、分页有稳定顺序；收件人与发件人只看当前身份、当前项目', async () => {
  fresh();
  const {alice,bob,carol}=devs;
  const ids:string[]=[];
  for (let i=0;i<4;i++) {
    await as(alice,'ask','bob',`问题 ${i}`);
    ids.push(latestNotice().id);
  }
  await as(bob,'ask','carol','我发出的问题');
  engine.store.run('UPDATE notices SET created_at=?',engine.store.now());
  const get=async (...opts:string[])=>JSON.parse(await as(bob,'pending','--json',...opts));
  const first=await get('--limit=2');
  const second=await get('--to-me','--page','2','--limit','2');
  assert.deepEqual([first.toMe,first.waiting,first.more],[4,1,true]);
  assert.deepEqual([...first.items,...second.items].map(x=>x.id),ids);
  assert.equal(second.more,false);
  assert.equal((await get('--waiting')).items[0].peer,'carol');
  assert.equal((await get('--to-me','--page','5')).items.length,0);
  assert.equal((await get('--page=9')).toMe,4);
  assert.equal(JSON.parse(await as(carol,'pending','--json')).toMe,1);
  for(const flag of ['--limit=0','--limit=51','--page=0','--page=1.5','--extra']) assert.match(await fails(bob,'pending',flag), /用法|参数|范围/);
  for(const param of ['limit=-1','page=0','limit=10000','direction=everyone']){
    const bad=await signed(alice,'GET',`/api/v2/pending?repoId=${repoId}&${param}`);
    assert.equal(bad.status,400,param);
  }
  assert.match(await fails(bob,'pending','--waiting','--to-me'), /用法|方向/);
  assert.match(await fails(bob,'thread','../other'), /用法|通知号/);
  assert.ok(memberId('alice'));
});

test('回答页只列我提问收到的最新版本，区分仍需核实、可作为来源，不改变投递状态',async()=>{
  fresh();
  // fresh 只结清送达，不删除历史；本例用还没有提过问的 dave。
  const {dave,bob,carol}=devs;
  await as(dave,'ask','bob','数据库是哪版？');
  const q=latestNotice().id;
  await as(bob,'reply',q,'可能是十三','--basis','推测');
  const guess=latestNotice().id;
  const view=async(...args:string[])=>JSON.parse(await as(dave,'replies','--json',...args));
  engine.store.run("UPDATE notices SET via='person' WHERE id=?",guess);
  assert.match(await as(dave,'thread',guess),/最新.*推测/);
  const first=await view('--needs-check');
  assert.deepEqual([first.total,first.needsCheck,first.items.length],[1,1,1]);
  assert.equal(first.items[0].answerId,guess);
  assert.equal(first.items[0].canRecord,false);
  assert.equal(JSON.parse(await as(carol,'replies','--json')).total,0);
  assert.equal(JSON.parse(await as(bob,'replies','--json')).total,0);
  await as(bob,'reply',q,'十五','--basis','查证过');
  const latest=latestNotice().id;
  engine.store.run('UPDATE notices SET created_at=? WHERE id IN (?,?)',engine.store.now(),guess,latest);
  const corrected=await view();
  assert.equal(corrected.items[0].questionId,q);
  assert.equal(corrected.items[0].answerId,latest);
  assert.equal(corrected.items[0].answerCount,2);
  assert.equal(corrected.items[0].canRecord,true);
  assert.deepEqual([corrected.total,corrected.needsCheck,corrected.more],[1,0,false]);
  assert.deepEqual((await view('--needs-check')).items,[]);
  assert.match(await as(dave,'replies'),/查证过.*十五/);
  assert.ok(!delivered(latest,'dave')&&!delivered(guess,'dave'));
  await as(dave,'ask','carol','第二区的时区？');
  const other=latestNotice().id;
  await as(carol,'reply',other,'也许东八区','--basis','推测');
  assert.ok((await view('--limit=1')).more);
  const another=engine.addRepo('test://another-inbox').id;
  assert.equal((await signed(dave,'GET',`/api/v2/replies?repoId=${another}`)).body.total,0);
  assert.equal((await signed(dave,'GET',`/api/v2/replies?repoId=${repoId}&direction=to-me`)).status,400);
  assert.equal((await view('--needs-check')).items[0].questionId,other);
  assert.equal((await view('--limit','1','--page','2')).items[0].questionId,q);
  assert.match(await fails(dave,'replies','--to-me'),/用法/);
  assert.match(await fails(dave,'replies','--limit=51'),/用法/);
});

test('超过二十条更正时保留真实总数，按实际写入顺序截取最后二十条',async()=>{
  fresh();
  const {alice,bob}=devs;
  await as(alice,'ask','bob','提交问题');
  const q=latestNotice().id;
  const member=engine.store.member(memberId('bob'))!;
  for(let i=0;i<24;i++){
    engine.send(member,{repoId,type:'answer',to:[],replyTo:q,summary:'第'+i+'版',claims:[],sessionKey:null,clientId:null,basis:'checked'});
  }
  const history=JSON.parse(await as(alice,'thread',q,'--json'));
  assert.equal(history.answerCount,24);
  assert.equal(history.answers.length,20);
  assert.deepEqual(history.answers.map((a:{summary:string})=>a.summary),Array.from({length:20},(_,i)=>'第'+(i+4)+'版'));
});
