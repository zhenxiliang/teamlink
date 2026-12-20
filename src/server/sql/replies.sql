-- One row for the latest reply from each respondent to each of MY
-- questions. The inbox relationship constrains the view even for old data.
-- Rowid is insertion order, including ties and a clock adjustment. Do not
-- copy arbitrary message bodies into window functions or temporary tables.
WITH input(repo,me) AS (VALUES (?,?)),
-- Fix the join order to walk the small question index first, not every receipt.
latest AS (
  SELECT a.reply_to AS question_id, a.sender_member_id AS respondent,
         COUNT(*) AS versions, MAX(a.rowid) AS seq
  FROM input p CROSS JOIN notices q ON q.sender_member_id=p.me AND q.repo_id=p.repo AND q.type='question'
    CROSS JOIN notices a ON a.reply_to=q.id AND a.type='answer' AND a.repo_id=p.repo
    CROSS JOIN recipients r ON r.notice_id=a.id AND r.member_id=p.me
  GROUP BY a.reply_to,a.sender_member_id
),
classified AS MATERIALIZED (
  SELECT l.*, CASE WHEN a.basis='guess' THEN 1
                   WHEN a.via='person' OR a.basis IN ('confirmed','checked') THEN 0
                   ELSE 1 END AS needs_check
  FROM latest l JOIN notices a ON a.rowid=l.seq
),
counts AS (
  SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE needs_check=1) AS to_check FROM classified
),
visible AS (
  SELECT * FROM classified WHERE ?=0 OR needs_check=1 ORDER BY seq DESC LIMIT ? OFFSET ?
)
SELECT c.total,c.to_check,v.question_id,v.versions,v.needs_check,
       q.summary AS question,a.id,a.summary,a.created_at,a.via,a.basis,m.name AS sender
  FROM counts c LEFT JOIN visible v ON 1
  LEFT JOIN notices q ON q.id=v.question_id LEFT JOIN notices a ON a.rowid=v.seq
  LEFT JOIN members m ON m.id=v.respondent ORDER BY v.seq DESC
