import { AsyncLocalStorage } from 'node:async_hooks';
import type { SessionUserDto } from '@simita/shared';

export interface RequestContextStore {
  user?: SessionUserDto | null;
  clientIp?: string;
}

export const requestContextStorage = new AsyncLocalStorage<RequestContextStore>();

export function getRequestContext(): RequestContextStore {
  return requestContextStorage.getStore() ?? {};
}

export function setRequestUser(user: SessionUserDto | null): void {
  const store = requestContextStorage.getStore();
  if (store) {
    store.user = user;
  }
}
