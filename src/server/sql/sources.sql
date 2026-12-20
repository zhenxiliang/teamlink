-- A page of pinned replies. Missing and private IDs get the same null row.
-- No question text, answer text, title, filenames or other peers' names.
WITH input(repo,me) AS (VALUES (?,?)),
requested AS (
  SELECT key AS seq,value AS id FROM json_each(?)
)
SELECT i.id, latest.id AS latestId, latest.basis, latest.via
FROM input p CROSS JOIN requested i
LEFT JOIN notices seed ON seed.id=i.id AND seed.type='answer' AND seed.repo_id=p.repo
  AND (seed.sender_member_id=p.me OR EXISTS (
    SELECT 1 FROM recipients WHERE notice_id=seed.id AND member_id=p.me
  ))
LEFT JOIN notices latest ON latest.rowid=(
  SELECT MAX(a.rowid) FROM notices a
  WHERE a.repo_id=p.repo AND a.type='answer' AND a.reply_to=seed.reply_to
    AND a.sender_member_id=seed.sender_member_id
    AND (a.sender_member_id=p.me OR EXISTS (
      SELECT 1 FROM recipients WHERE notice_id=a.id AND member_id=p.me
    ))
)
ORDER BY i.seq
