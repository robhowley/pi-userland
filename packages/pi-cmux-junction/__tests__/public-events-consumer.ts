// Compile-only consumer of the real package export map. Not a Pi extension.
import type {
  StatusEntry,
  StatusSnapshot,
  NotificationRequest,
  NotificationEffects,
} from '@robhowley/pi-cmux-junction/events';

type AssertNever<T extends never> = T;
export type NoRuntimeExports = AssertNever<
  keyof typeof import('@robhowley/pi-cmux-junction/events')
>;

const entry: StatusEntry = {
  key: 'tests',
  value: '✅ Passed',
  icon: undefined,
  color: undefined,
  priority: undefined,
  format: undefined,
  url: undefined,
};
const readonlyEntries: readonly StatusEntry[] = [entry];
export const snapshot: StatusSnapshot = { producer: 'checks', statuses: readonlyEntries };
export const effects: NotificationEffects = {
  desktop: false,
  sound: undefined,
  record: true,
  markUnread: undefined,
  reorderWorkspace: false,
  paneFlash: true,
  command: false,
};
export const notification: NotificationRequest = {
  producer: 'checks',
  title: 'Passed',
  subtitle: undefined,
  body: 'Unit\tPassed\r\nIntegration\tPassed',
  effects,
};
export const titleOnly: NotificationRequest = {
  producer: 'checks',
  title: 'Passed',
  effects: undefined,
};

// @ts-expect-error null is not omission
export const nullStyle: StatusEntry = { key: 'tests', value: 'Passed', icon: null };
export const nullEffects: NotificationRequest = {
  producer: 'checks',
  title: 'Passed',
  // @ts-expect-error null is not omission
  effects: null,
};
// @ts-expect-error no routing supplied by publishers
export const routed: StatusSnapshot = { producer: 'checks', statuses: [], workspaceId: 'foreign' };
export const routedNotification: NotificationRequest = {
  producer: 'checks',
  title: 'Passed',
  // @ts-expect-error no routing supplied by publishers
  surfaceId: 'foreign',
};
// @ts-expect-error command selects configured native behavior, never executable text
export const executable: NotificationEffects = { command: 'echo forbidden' };
// @ts-expect-error only the public plain/markdown spelling
export const nativeAlias: StatusEntry = { key: 'tests', value: 'Passed', format: 'md' };
// @ts-expect-error the old producer view is not an alias
export const oldView: StatusSnapshot = { producer: { key: 'checks', label: 'Checks' }, items: [] };
