-- Treat the recipient relationship, not delivery, as the unit of work. A
-- historical question can have several recipients. Never let an unrelated
-- answer or an answer by a different recipient hide someone's own work.
WITH input(repo, me) AS (VALUES (?, ?)),
pairs AS (
  SELECT q.id, q.rowid AS seq, q.created_at, q.sender_member_id AS peer_id,
         r.member_id AS target, 0 AS side, r.delivered_at, r.acked_at
    FROM input p JOIN recipients r ON r.member_id=p.me
    JOIN notices q ON q.id=r.notice_id AND q.repo_id=p.repo AND q.type='question'
  UNION ALL
  SELECT q.id, q.rowid, q.created_at, r.member_id, r.member_id, 1, r.delivered_at, r.acked_at
    FROM input p JOIN notices q ON q.sender_member_id=p.me AND q.repo_id=p.repo AND q.type='question'
    JOIN recipients r ON r.notice_id=q.id
),
pending AS MATERIALIZED (
  SELECT t.*, m.name AS peer FROM pairs t JOIN members m ON m.id=t.peer_id
  WHERE NOT EXISTS (
    SELECT 1 FROM notices a WHERE a.type='answer' AND a.reply_to=t.id
    AND a.sender_member_id=t.target AND a.repo_id=(SELECT repo FROM input)
  )
),
counts AS (
  SELECT COUNT(*) FILTER(WHERE side=0) AS mine,
         COUNT(*) FILTER(WHERE side=1) AS waiting FROM pending
),
visible AS (
  SELECT * FROM pending WHERE (? < 0 OR side=?)
  ORDER BY side,created_at,seq,target LIMIT ? OFFSET ?
)
SELECT c.mine,c.waiting,v.id,v.peer,v.side,v.created_at,v.delivered_at,v.acked_at,q.summary
  FROM counts c LEFT JOIN visible v ON 1 LEFT JOIN notices q ON q.id=v.id
 ORDER BY v.side,v.created_at,v.seq,v.target
