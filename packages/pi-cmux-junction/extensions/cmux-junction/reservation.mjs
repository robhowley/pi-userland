import { isAbsolute, normalize } from 'node:path';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function dataRecord(value, fields) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(value);
  return (
    keys.length === fields.length &&
    keys.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return fields.includes(key) && descriptor.enumerable && Object.hasOwn(descriptor, 'value');
    })
  );
}

export function validateReservation(value, target) {
  try {
    if (!dataRecord(value, ['socketPath', 'windowId', 'workspaceId'])) return null;
    const { socketPath, windowId, workspaceId } = value;
    if (
      typeof socketPath !== 'string' ||
      !socketPath.trim() ||
      !isAbsolute(socketPath) ||
      [...socketPath].some((character) => {
        const code = character.codePointAt(0);
        return code <= 31 || (code >= 127 && code <= 159);
      })
    )
      return null;
    if (
      typeof windowId !== 'string' ||
      !uuid.test(windowId) ||
      typeof workspaceId !== 'string' ||
      !uuid.test(workspaceId)
    )
      return null;
    if (
      target !== undefined &&
      (typeof target !== 'string' || workspaceId.toLowerCase() !== target.toLowerCase())
    )
      return null;
    return Object.freeze({
      socketPath: normalize(socketPath),
      windowId: windowId.toLowerCase(),
      workspaceId: workspaceId.toLowerCase(),
    });
  } catch {
    return null;
  }
}
