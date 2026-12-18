import fs from 'node:fs';
import path from 'node:path';
import { isRecord } from './control-protocol.mjs';
import { createSessionDirectory, readSelection } from './session-selection.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const reserved = new Set(['rob', 'dispatcher', 'lobby', 'system', 'all', 'everyone', 'here']);
export function inviteNick(text) {
  if (typeof text !== 'string' || !/^[A-Za-z][A-Za-z0-9-]{0,23}$/.test(text)) return;
  const nick = text.toLowerCase();
  if (!nick.startsWith('pi-') && !reserved.has(nick)) return nick;
}

// Also embedded in the browser for recipient preview. Parse only once; never inspect replies.
export function addressPrompt(text, primary, lists = true) {
  const input = text.trimStart();
  const prefix =
    (lists &&
      /^(\\?)((?:[A-Za-z0-9_][A-Za-z0-9_-]*|\*)(?:[ \t]*,[ \t]*(?:[A-Za-z0-9_][A-Za-z0-9_-]*|\*))+):(?=\s|$)/.exec(
        input,
      )) ||
    /^(\\?)([A-Za-z0-9_][A-Za-z0-9_-]*):(?=\s|$)/.exec(input);
  if (!prefix) return { nick: primary, payload: input.trimEnd() };
  if (prefix[1]) return { nick: primary, payload: input.slice(1).trimEnd(), escaped: true };
  const address = prefix[2].toLowerCase();
  const payload = input.slice(prefix[0].length).trim();
  if (address.includes(','))
    return { nicks: [...new Set(address.split(',').map((nick) => nick.trim()))], payload };
  return { nick: address, payload };
}

export function cwdIdentity(dir) {
  const physical = fs.realpathSync(dir);
  const stat = fs.statSync(physical, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Invalid working directory');
  fs.accessSync(physical, fs.constants.X_OK);
  return { cwd: physical, cwdId: `${stat.dev}:${stat.ino}` };
}

export function checkRoomDirectory(shared) {
  const directory = cwdIdentity(shared.cwd);
  if (directory.cwd !== shared.cwd) throw new Error('The shared working directory changed');
  return directory;
}

export function validateMeta(meta) {
  const invalid = () => {
    throw new Error('Invalid or unsupported Troutline metadata');
  };
  const absolute = (p) => typeof p === 'string' && path.isAbsolute(p) && !p.includes('\0');
  const slug = (s) => /^[a-z0-9_][a-z0-9_-]*$/.test(s) && !s.endsWith('-') && !s.includes('--');
  if (!isRecord(meta) || !isRecord(meta.channels) || ('version' in meta && meta.version !== 1))
    invalid();
  if (
    'rpcCwds' in meta &&
    (!isRecord(meta.rpcCwds) ||
      Object.entries(meta.rpcCwds).some(([name, cwd]) => !slug(name) || !absolute(cwd)))
  )
    invalid();
  const ids = new Set();
  function unique(id) {
    if (typeof id !== 'string' || !uuid.test(id) || ids.has(id)) invalid();
    ids.add(id);
  }
  for (const [name, channel] of Object.entries(meta.channels)) {
    if (
      !slug(name) ||
      !isRecord(channel) ||
      channel.name !== name ||
      !(name === 'lobby' ? channel.type === 'lobby' : ['rpc', 'attached'].includes(channel.type)) ||
      ('cwd' in channel && !absolute(channel.cwd)) ||
      ('topic' in channel && typeof channel.topic !== 'string')
    )
      invalid();
    if (!('shared' in channel)) continue;
    const s = channel.shared;
    if (
      meta.version !== 1 ||
      channel.type !== 'rpc' ||
      !isRecord(s) ||
      !absolute(s.cwd) ||
      typeof s.cwdId !== 'string' ||
      !/^\d+:\d+$/.test(s.cwdId) ||
      !Number.isSafeInteger(s.revision) ||
      s.revision < 1 ||
      typeof s.closed !== 'boolean' ||
      !Array.isArray(s.members) ||
      s.members.length < 1 ||
      s.members.length > 4
    )
      invalid();
    unique(s.roomId);
    const nicks = new Set();
    for (const m of s.members) {
      if (
        !isRecord(m) ||
        typeof m.nick !== 'string' ||
        nicks.has(m.nick) ||
        (m.id === s.defaultMemberId ? m.nick !== name : inviteNick(m.nick) !== m.nick)
      )
        invalid();
      unique(m.id);
      nicks.add(m.nick);
    }
    if (!s.members.some((m) => m.id === s.defaultMemberId)) invalid();
  }
}

// Secondary storage uses only an immutable generated id. A crash between membership
// commit and first launch can leave the member with no directories yet.
export function memberSelection(root, room, slot, create = false) {
  if (!slot || slot.nick === room) return readSelection(root, room, create);
  if (fs.realpathSync(root) !== root) throw new Error('Invalid channels directory');
  for (const part of ['members', slot.id]) {
    root = path.join(root, part);
    try {
      if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root) !== root)
        throw new Error('Invalid member directory');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      if (!create) return { generation: null };
      createSessionDirectory(root);
    }
  }
  return readSelection(root, 'member', create);
}
