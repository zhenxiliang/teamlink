// Administrative mutations. Lookup, eligibility and the change are one
// synchronous transaction. The caller logs only after a successful commit.
import { createPublicKey } from 'node:crypto';
import { core } from '../runtime/bridge.ts';
import { memberNameError } from '../shared/protocol.ts';
import { newId, SYSTEM_SENDER, type Store, type UndeliveredRow } from './db.ts';
import { ApiError } from './service.ts';

export interface Registration { invite: string; name: string; publicKey: string; deviceName: string | null }

export function register(store: Store, input: Registration) {
  const why = memberNameError(input.name);
  if (why) throw new ApiError(400, why);
  try {
    if (createPublicKey(input.publicKey).asymmetricKeyType !== 'ed25519') throw new Error();
  } catch {
    throw new ApiError(400, 'publicKey 必须是 PEM 格式的 ed25519 公钥');
  }
  return store.transaction(() => {
    const ticket = store.invite(input.invite);
    const owner = ticket?.member_id ? store.member(ticket.member_id) : null;
    const usable = !!ticket && ticket.used_by === null && (!ticket.expires_at || ticket.expires_at > store.now());
    const event = core<'device_added' | 'member_joined'>('service', {
      action: 'join', data: {
        name: input.name, owner: owner?.name, bound: !!ticket?.member_id, usable, taken: !!store.memberByName(input.name),
      },
    });
    if (!usable || (ticket?.member_id && (!owner || owner.name !== input.name))) throw new ApiError(403, '邀请码无效、已用过或已过期');
    const member = owner ?? store.addMember(input.name);
    // The conditional update is authoritative even if the ticket expired
    // between lookup and commit. A rejected update rolls back the new member.
    if (!store.useInvite(input.invite, member.id)) throw new ApiError(403, '邀请码无效、已用过或已过期');
    const device = store.addDevice(member.id, input.publicKey, input.deviceName);
    const repos = store.repos().map(({ id, url }) => ({ id, url }));
    return { event, result: { memberId: member.id, deviceId: device.id, repos } };
  });
}

export function memberNamed(store: Store, name: string) {
  const member = store.memberByName(name.trim());
  if (!member) throw new Error(`找不到成员：${name}。现有成员：${store.members().map((m) => m.name).join('、') || '（无）'}`);
  return member;
}

export function rename(store: Store, name: string, to: string) {
  return store.transaction(() => {
    const member = memberNamed(store, name);
    const why = memberNameError(to);
    if (why) throw new Error(why);
    if (to !== member.name) {
      if (store.memberByName(to)) throw new Error(`成员名 ${to} 已被占用`);
      store.renameMember(member.id, to);
    }
    return member;
  });
}

export function remove(store: Store, name: string) {
  return store.transaction(() => {
    const member = memberNamed(store, name);
    const told = tellSenders(store, store.undelivered('member', member.id), `${member.name} 已经被移出团队`);
    const devices = store.deviceCount(member.id);
    store.removeMember(member.id);
    return { member, devices, told };
  });
}

export function revoke(store: Store, id: string) {
  return store.transaction(() => {
    const device = store.deviceInfo(id.trim());
    if (!device) throw new Error(`找不到设备：${id}。用 teamlink-server members 查看设备 ID`);
    store.removeDevice(device.id);
    // Sessions do not identify a device. Return pending messages to the
    // member's other devices without waiting for the presence window.
    store.run('UPDATE sessions SET ended_at = ? WHERE member_id = ? AND ended_at IS NULL', store.now(), device.member_id);
    return { device, member: store.member(device.member_id), left: store.deviceCount(device.member_id) };
  });
}

/** One system notice per sender and repository, in the deletion transaction. */
export function tellSenders(store: Store, rows: UndeliveredRow[], why: string) {
  let told = 0;
  for (let i = 0; i < rows.length;) {
    const { sender_member_id: sender, repo_id, sender_name, total } = rows[i];
    const preview = [];
    while (i < rows.length && rows[i].sender_member_id === sender && rows[i].repo_id === repo_id) {
      const { date, names, recipients, summary, type } = rows[i++];
      preview.push({ date, names: JSON.parse(names), recipients, summary, type });
    }
    const summary = core<string>('service', { action: 'missed', data: { why, total, rows: preview } });
    store.insertNotice({
      id: newId('n'), repo_id, sender_member_id: SYSTEM_SENDER, sender_session_id: null,
      type: 'message', summary, claims: [], to_names: [sender_name], reply_to: null,
      client_id: null, created_at: store.now(), via: null,
    }, [sender]);
    told++;
  }
  return told;
}
