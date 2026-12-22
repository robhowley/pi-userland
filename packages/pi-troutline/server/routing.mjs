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

export { isPlainPrompt } from './control-protocol.mjs';
