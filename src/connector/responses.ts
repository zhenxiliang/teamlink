// HTTP 2xx 不等于已经送到。只有结构完整的回执才能让连接器删除发件箱原件或本地确认。
// 0.1/0.2 不带 items；它不是确认所必需的字段。
import type { Endpoint } from '../shared/endpoints.ts';

const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const text = (x: unknown): x is string => typeof x === 'string' && x.trim() !== '';
const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every(text);

function validBatch(x: unknown): x is Record<string, unknown> & { ids: string[] } {
  return record(x) && strings(x.ids) && typeof x.text === 'string' && (!x.ids.length || text(x.text));
}

/** 只检查会推动消息状态前进的响应。其他接口由调用者处理。 */
export function validReceipt(endpoint: Endpoint, data: unknown): boolean {
  switch (endpoint) {
    case 'join':
      return record(data) && text(data.memberId) && text(data.deviceId);
    case 'whoami':
      return record(data) && record(data.member) && text(data.member.id) && text(data.member.name);
    case 'send':
      return record(data) && text(data.id) && strings(data.recipients) && Array.isArray(data.presence) &&
        data.presence.every((p: unknown) => record(p) && text(p.name) && typeof p.online === 'boolean' &&
          (p.lastSeenAt === null || typeof p.lastSeenAt === 'string'));
    case 'activity':
    case 'start':
    case 'stopCheck':
      return validBatch(data) && data.hasMessages === (data.ids.length > 0) && typeof data.messagesText === 'string' &&
        strings(data.types) && data.types.length === data.ids.length;
    case 'takeAnswers':
      return validBatch(data) && typeof data.online === 'boolean';
    case 'acks':
    case 'end':
      return record(data) && data.ok === true;
    default:
      return true;
  }
}
