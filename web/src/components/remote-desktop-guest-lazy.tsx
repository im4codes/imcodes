import { lazy, Suspense } from 'preact/compat';
import type { RemoteDesktopGuestAccessProps } from './RemoteDesktopGuestAccess.js';
import { lazyImportWithAppUpdateNotice } from '../app-update.js';

const GuestAccess = lazy(() => lazyImportWithAppUpdateNotice(() => import('./RemoteDesktopGuestAccess.js'))
  .then((module) => ({ default: module.RemoteDesktopGuestAccess })));

export function RemoteDesktopGuestAccess(props: RemoteDesktopGuestAccessProps) {
  return <Suspense fallback={null}><GuestAccess {...props} /></Suspense>;
}
