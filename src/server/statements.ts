// Both hosts use the same SQL, parameter order and bounded projections.
import { readFileSync } from 'node:fs';
const keys = ['simple','prefix','queue','live','page','answers','inboxAll','inboxNew','latest','presence','startSession','recent','deliver','ack','missed','questions','basis','messages','deliveries','most'] as const;
const text = readFileSync(new URL('./sql/mailbox.sql',import.meta.url),'utf8');
const entries = text.trim().split(/^-- query: /m).filter(Boolean).map(block => {
  const [name,...body] = block.split('\n');
  return [name,body.join('\n').trim()] as const;
});
if (keys.length !== entries.length || !keys.every(key => entries.some(([k,q])=>key===k && q))) {
  throw new Error('收件箱语句表不完整');
}
export const sql = Object.fromEntries(entries) as Record<typeof keys[number],string>;
