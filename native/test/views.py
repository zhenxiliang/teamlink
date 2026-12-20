#!/usr/bin/env python3
"""Compare SQL against an independent, member-by-member in-memory model."""
import argparse
import json
from pathlib import Path
import random
import sqlite3
import statistics
import time
from collections import defaultdict

DIR=Path(__file__).resolve().parents[2]/'src/server/sql'


def sql(name):
    return (DIR/(name+'.sql')).read_text()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--questions',type=int,default=6000)
    parser.add_argument('--explain',action='store_true')
    args=parser.parse_args()
    if args.questions < 1000: parser.error('choose at least 1000 questions')
    rng=random.Random(4801)
    db=sqlite3.connect(':memory:')
    db.row_factory=sqlite3.Row
    db.executescript(sql('schema'))
    members=['m'+str(i) for i in range(30)]
    repos=['r'+str(i) for i in range(4)]
    me,repo=members[0],repos[0]
    stamp='2026-02-23T10:22:33.100Z'
    db.executemany('INSERT INTO members (id,name,created_at) VALUES (?,?,?)',[(m,m,stamp) for m in members])
    mine,waiting=[],[]
    all_answers=defaultdict(list)
    counter=0

    def send(name,src,dest,repo_id,kind='question',parent=None,basis=None,via=None):
        nonlocal counter
        counter+=1
        db.execute("""INSERT INTO notices(id,repo_id,sender_member_id,type,summary,reply_to,created_at,via,basis)
                      VALUES(?,?,?,?,?,?,?,?,?)""",(name,repo_id,src,kind,'示例'*30,parent,stamp,via,basis))
        for peer in dest:
            db.execute('INSERT INTO recipients(notice_id,member_id) VALUES (?,?)',(name,peer))
        return counter

    for i in range(args.questions):
        owner=me if i%7==0 else rng.choice(members)
        respondents=rng.sample([m for m in members if m!=owner],2 if i%11==0 else 1)
        group=rng.choice(repos)
        q='n_q'+str(i)
        seq=send(q,owner,respondents,group)
        for peer in respondents:
            versions=rng.choice([0,0,1,1,1,2,3])
            if not versions and group==repo:
                if owner==me:
                    waiting.append((seq,peer,q))
                if peer==me:
                    mine.append((seq,owner,q))
            for ver in range(versions):
                via=rng.choice([None,'ai','person'])
                basis=rng.choice([None,'guess','confirmed','checked'])
                ans='n_a'+str(counter)
                order=send(ans,peer,[owner],group,'answer',q,basis,via)
                if group==repo and owner==me:
                    needs=not (basis!='guess' and (basis in ('confirmed','checked') or via=='person'))
                    all_answers[(q,peer)].append((order,ans,needs))

    pending=sorted(mine)+sorted(waiting)
    replies=sorted([(rows[-1][0],rows[-1][1],rows[-1][2],len(rows)) for rows in all_answers.values()],reverse=True)
    target=list(all_answers.items())[:50]
    sample=[row[0][1] for _,row in target]
    bounds={
        'pending':[repo,me,-1,-1,50,0],
        'replies':[repo,me,0,50,0],
        'sources':[repo,me,json.dumps(sample)],
        'thread':[repo,me,sample[0]]
    }
    def run(key,params):
        return list(db.execute(sql(key),params))
    for only in [-1,0,1]:
        expected={-1:pending,0:sorted(mine),1:sorted(waiting)}[only]
        for start in (0,50,len(expected)):
            rows=run('pending',[repo,me,only,only,50,start])
            assert (rows[0]['mine'],rows[0]['waiting'])==(len(mine),len(waiting))
            assert [(r['peer'],r['id']) for r in rows if r['id']] == [t[1:] for t in expected[start:start+50]]
    check=sum(v[2] for v in replies)
    for flag in [0,1]:
        expected=[x for x in replies if not flag or x[2]]
        for start in (0,50,len(expected)):
            rows=run('replies',[repo,me,flag,50,start])
            assert (rows[0]['total'],rows[0]['to_check'])==(len(replies),check)
            assert [(r['id'],r['needs_check'],r['versions']) for r in rows if r['id']] == [t[1:] for t in expected[start:start+50]]
    verified=run('sources',bounds['sources'])
    assert [r['id'] for r in verified]==sample
    assert [r['latestId'] for r in verified]==[row[-1][1] for _,row in target]
    assert run('thread',bounds['thread'])[0]['id']==target[0][0][0]
    print('PASS oracle',dict(sqlite=sqlite3.sqlite_version,notices=counter,mine=len(mine),waiting=len(waiting),groups=len(replies),check=check))
    for name,params in bounds.items():
        stmt=sql(name)
        if args.explain:
            for row in db.execute('EXPLAIN QUERY PLAN '+stmt,params):
                print(name,row[3])
        samples=[]
        for i in range(23):
            t=time.perf_counter()
            db.execute(stmt,params).fetchall()
            if i>1:samples.append((time.perf_counter()-t)*1000)
        print(name,'median_ms %.3f p95_ms %.3f'%(statistics.median(samples),sorted(samples)[19]))
    db.close()


if __name__=='__main__':
    main()
