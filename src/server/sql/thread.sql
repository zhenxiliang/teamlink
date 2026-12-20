-- A signed reader must be a participant in BOTH the seed and the root.
-- For a recipient, project only that recipient's receipts and replies.
WITH input(repo,me,seed) AS (VALUES (?,?,?)),
seed AS (
  SELECT s.* FROM notices s JOIN input p ON s.id=p.seed AND s.repo_id=p.repo
  WHERE s.sender_member_id=p.me OR EXISTS (
    SELECT 1 FROM recipients WHERE notice_id=s.id AND member_id=p.me
  )
),
root AS MATERIALIZED (
  SELECT n.*, m.name AS sender FROM input p JOIN seed s
  JOIN notices n ON n.id=CASE WHEN s.type='answer' THEN s.reply_to ELSE s.id END
    AND n.repo_id=p.repo
  LEFT JOIN members m ON m.id=n.sender_member_id
  WHERE n.sender_member_id=p.me OR EXISTS (
    SELECT 1 FROM recipients WHERE notice_id=n.id AND member_id=p.me
  )
),
replies AS (
  SELECT a.rowid AS seq,a.id,a.summary,a.via,a.basis,a.created_at,m.name AS sender,
         COUNT(*) OVER () AS total
  FROM root n CROSS JOIN input p CROSS JOIN notices a ON a.reply_to=n.id AND a.type='answer' AND a.repo_id=p.repo
  LEFT JOIN members m ON m.id=a.sender_member_id
  WHERE n.type='question' AND (n.sender_member_id=p.me OR a.sender_member_id=p.me)
  ORDER BY a.rowid DESC LIMIT 20
)
SELECT 0 AS section,0 AS seq,n.id,n.type,n.sender,n.summary,n.via,n.basis,n.created_at,
       NULL AS delivered_at,NULL AS acked_at,NULL AS total
  FROM root n
UNION ALL
SELECT 1,0,NULL,NULL,m.name,NULL,NULL,NULL,NULL,r.delivered_at,r.acked_at,NULL
  FROM input p JOIN root n JOIN recipients r ON r.notice_id=n.id
  LEFT JOIN members m ON m.id=r.member_id
  WHERE n.sender_member_id=p.me OR r.member_id=p.me
UNION ALL
SELECT 2,seq,id,'answer',sender,summary,via,basis,created_at,NULL,NULL,total FROM replies
ORDER BY section,seq,sender
