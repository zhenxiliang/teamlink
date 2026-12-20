// Snapshot-only access. The same SQL statements are embedded into the
// native application. The signed principal is never taken from URL arguments.
import { readFileSync } from 'node:fs';
import { core } from '../runtime/bridge.ts';
import type { Engine } from './engine.ts';

const sql = (name: string) => readFileSync(new URL(`./sql/${name}.sql`, import.meta.url), 'utf8');
const replies = sql('replies');
const pending = sql('pending');
const sources = sql('sources');
const thread = sql('thread');

export function inspect(engine: Engine, memberId: string, repo: string, kind: 'pending' | 'replies' | 'sources' | 'thread', query: URLSearchParams) {
  engine.requireRepo(repo);
  const params = core<{ id: string; ids: string; side: number; checkOnly: number; limit: number; offset: number }>('conversation', {
    action: 'query', kind,
    id: query.get('id'), ids: query.get('ids'), direction: query.get('direction'), page: query.get('page'), limit: query.get('limit'),
  });
  const rows = kind === 'thread'
    ? engine.store.all(thread, repo, memberId, params.id)
    : kind === 'sources'
      ? engine.store.all(sources, repo, memberId, params.ids)
      : kind === 'replies'
        ? engine.store.all(replies, repo, memberId, params.checkOnly, params.limit, params.offset)
        : engine.store.all(pending, repo, memberId, params.side, params.side, params.limit, params.offset);
  return core<Record<string, unknown>>('conversation', { action: kind, params, rows });
}
