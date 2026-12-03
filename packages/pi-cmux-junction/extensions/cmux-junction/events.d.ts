export interface StatusSnapshot {
  producer: string;
  statuses: readonly StatusEntry[];
}

export interface StatusEntry {
  key: string;
  value: string;
  icon?: string | undefined;
  color?: string | undefined;
  priority?: number | undefined;
  format?: 'plain' | 'markdown' | undefined;
  url?: string | undefined;
}

export interface NotificationRequest {
  producer: string;
  title: string;
  subtitle?: string | undefined;
  body?: string | undefined;
  effects?: NotificationEffects | undefined;
}

export interface NotificationEffects {
  desktop?: boolean | undefined;
  sound?: boolean | undefined;
  record?: boolean | undefined;
  markUnread?: boolean | undefined;
  reorderWorkspace?: boolean | undefined;
  paneFlash?: boolean | undefined;
  command?: boolean | undefined;
}
