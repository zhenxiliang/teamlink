-- query: simple
SELECT count(*) AS n, max(r.delivered_at IS NOT NULL OR n.type='answer') AS special
FROM recipients r JOIN notices n ON n.id = r.notice_id
WHERE r.member_id=? AND n.repo_id=? AND r.acked_at IS NULL

-- query: prefix
SELECT n.id FROM recipients r JOIN notices n ON n.id=r.notice_id
WHERE r.member_id=? AND n.repo_id=? AND r.acked_at IS NULL ORDER BY CASE n.type WHEN 'question' THEN 0 WHEN 'answer' THEN 1 ELSE 2 END, n.created_at, n.rowid LIMIT ? OFFSET ?

-- query: queue
SELECT n.id, n.sender_member_id, r.delivered_at, r.delivered_session, r.attempts,
CASE WHEN n.type = 'answer' THEN (SELECT sender_session_id FROM notices WHERE id = n.reply_to) END AS asker_session
FROM recipients r JOIN notices n ON n.id = r.notice_id
WHERE r.member_id = ? AND n.repo_id = ? AND r.acked_at IS NULL ORDER BY CASE n.type WHEN 'question' THEN 0 WHEN 'answer' THEN 1 ELSE 2 END, n.created_at, n.rowid

-- query: live
SELECT id FROM sessions WHERE member_id = ? AND repo_id = ? AND ended_at IS NULL AND last_seen_at >= ?

-- query: page
SELECT n.id, n.sender_member_id, n.type, n.summary, n.claims, n.reply_to, n.created_at, n.via, n.basis,
m.name AS sender_name, q.summary AS question, r.attempts FROM json_each(?) page
CROSS JOIN notices n ON n.id = page.value
JOIN recipients r ON r.notice_id = n.id LEFT JOIN members m ON m.id = n.sender_member_id
LEFT JOIN notices q ON q.id = n.reply_to
WHERE r.member_id = ? AND n.repo_id = ? AND r.acked_at IS NULL ORDER BY page.key

-- query: answers
SELECT n.id, n.sender_member_id, n.type, n.summary, n.claims, n.reply_to, n.created_at, n.via, n.basis,
m.name AS sender_name, q.summary AS question, r.attempts FROM recipients r JOIN notices n ON n.id = r.notice_id LEFT JOIN members m ON m.id = n.sender_member_id
LEFT JOIN notices q ON q.id = n.reply_to
WHERE r.member_id = ? AND n.repo_id = ? AND n.type = 'answer' AND n.reply_to = ? AND r.acked_at IS NULL
AND (r.delivered_at IS NULL OR r.delivered_session = ?) ORDER BY n.created_at, n.rowid

-- query: inboxAll
SELECT n.id, n.sender_member_id, n.type, n.summary, n.claims, n.reply_to, n.created_at, n.via, n.basis,
m.name AS sender_name, q.summary AS question, r.attempts FROM recipients r JOIN notices n ON n.id = r.notice_id LEFT JOIN members m ON m.id = n.sender_member_id
LEFT JOIN notices q ON q.id = n.reply_to
WHERE r.member_id = ? AND n.repo_id = ? AND n.created_at >= ? ORDER BY n.created_at, n.rowid

-- query: inboxNew
SELECT n.id, n.sender_member_id, n.type, n.summary, n.claims, n.reply_to, n.created_at, n.via, n.basis,
m.name AS sender_name, q.summary AS question, r.attempts FROM recipients r JOIN notices n ON n.id = r.notice_id LEFT JOIN members m ON m.id = n.sender_member_id
LEFT JOIN notices q ON q.id = n.reply_to
WHERE r.member_id = ? AND n.repo_id = ? AND r.acked_at IS NULL AND r.delivered_at IS NULL ORDER BY CASE n.type WHEN 'question' THEN 0 WHEN 'answer' THEN 1 ELSE 2 END, n.created_at, n.rowid

-- query: latest
SELECT n.id, n.sender_member_id, n.type, n.summary, n.claims, n.reply_to, n.created_at, n.via, n.basis,
m.name AS sender_name, q.summary AS question, r.attempts FROM recipients r JOIN notices n ON n.id = r.notice_id LEFT JOIN members m ON m.id = n.sender_member_id
LEFT JOIN notices q ON q.id = n.reply_to
WHERE r.member_id = ? AND n.repo_id = ? AND n.type = 'answer' AND n.reply_to = ? ORDER BY n.rowid DESC LIMIT 1

-- query: presence
SELECT m.name, MAX(s.ended_at IS NULL AND s.last_seen_at >= ?) AS online, MAX(s.last_seen_at) AS lastSeenAt
FROM recipients r JOIN members m ON m.id = r.member_id
LEFT JOIN sessions s ON s.member_id = r.member_id AND s.repo_id = ?
WHERE r.notice_id = ? GROUP BY r.rowid ORDER BY r.rowid

-- query: startSession
INSERT INTO sessions (id, member_id, repo_id, tool, started_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (id) DO UPDATE SET repo_id = excluded.repo_id, tool = excluded.tool, started_at = excluded.started_at,
last_seen_at = excluded.last_seen_at, ended_at = NULL

-- query: recent
SELECT s.*, m.name AS name FROM sessions s JOIN members m ON m.id = s.member_id WHERE s.repo_id = ? AND s.last_seen_at >= ? ORDER BY s.last_seen_at DESC

-- query: deliver
UPDATE recipients SET delivered_at = ?, delivered_session = ?, attempts = attempts + 1, acked_at = ? WHERE notice_id = ? AND member_id = ? AND acked_at IS NULL

-- query: ack
UPDATE recipients SET acked_at = ? WHERE notice_id = ? AND member_id = ? AND delivered_at IS NOT NULL AND acked_at IS NULL

-- query: missed
WITH pending AS (
SELECT n.rowid AS ord, n.repo_id, n.sender_member_id, n.created_at, m.name,
row_number() OVER (PARTITION BY n.rowid ORDER BY r.rowid) AS slot
FROM recipients r JOIN notices n ON n.id = r.notice_id JOIN members m ON m.id = r.member_id
WHERE r.acked_at IS NULL AND @scope
), grouped AS (
SELECT ord, repo_id, sender_member_id, created_at, recipients, names FROM (
  SELECT ord, repo_id, sender_member_id, created_at, slot,
         count(*) OVER (PARTITION BY ord) AS recipients,
         json_group_array(name) OVER (PARTITION BY ord ORDER BY slot ROWS BETWEEN CURRENT ROW AND 2 FOLLOWING) AS names
  FROM pending
) WHERE slot = 1
), preview AS (
SELECT *, count(*) OVER owner AS total,
row_number() OVER (owner ORDER BY created_at, ord) AS position
FROM grouped WINDOW owner AS (PARTITION BY sender_member_id, repo_id)
)
SELECT p.repo_id, p.sender_member_id, m.name AS sender_name, p.total, p.names, p.recipients,
substr(p.created_at, 1, 10) AS date, n.type, n.summary
FROM preview p JOIN notices n ON n.rowid = p.ord JOIN members m ON m.id = p.sender_member_id
WHERE p.position <= 5 ORDER BY p.sender_member_id, p.repo_id, p.position

-- query: questions
SELECT n.id, n.summary, n.created_at, n.sender_member_id, m.name AS asker, n.to_names,
(SELECT MIN(a.created_at) FROM notices a WHERE a.type = 'answer' AND a.reply_to = n.id AND a.repo_id = n.repo_id) AS first
FROM notices n
LEFT JOIN members m ON m.id = n.sender_member_id
WHERE n.repo_id = ? AND n.type = 'question' AND n.created_at >= ? ORDER BY n.created_at, n.rowid

-- query: basis
SELECT via, basis, COUNT(*) AS c FROM notices WHERE repo_id = ? AND type = 'answer' AND created_at >= ? GROUP BY via, basis

-- query: messages
SELECT COUNT(*) AS c FROM notices WHERE repo_id = ? AND type = 'message' AND created_at >= ? AND sender_member_id != ?

-- query: deliveries
SELECT n.created_at, r.acked_at, r.attempts FROM recipients r JOIN notices n ON n.id = r.notice_id
WHERE n.repo_id = ? AND n.created_at >= ? AND n.sender_member_id != ?

-- query: most
SELECT m.name AS name, COUNT(*) AS count FROM recipients r JOIN notices n ON n.id = r.notice_id JOIN members m ON m.id = r.member_id
WHERE n.repo_id = ? AND n.type = 'question' AND n.created_at >= ? GROUP BY r.member_id ORDER BY count DESC, m.name LIMIT ?
