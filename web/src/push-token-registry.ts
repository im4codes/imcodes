import type { PushPlatform } from '@shared/push-notifications.js';

export interface RegisteredPushTarget {
  token: string;
  platform: PushPlatform;
  apiKey: string;
  serverUrl: string;
  generation: number;
}

let lastRegisteredTarget: RegisteredPushTarget | null = null;

export function recordRegisteredPushTarget(target: RegisteredPushTarget | null): void {
  lastRegisteredTarget = target;
}

export function takeRegisteredPushTarget(): RegisteredPushTarget | null {
  const current = lastRegisteredTarget;
  lastRegisteredTarget = null;
  return current;
}
