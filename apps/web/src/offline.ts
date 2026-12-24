/**
 * Keeps the page's own files on the device with a service worker, so that the page opens
 * without a network after the first visit. The worker is generated at build time;
 * see `apps/web/build/service-worker.ts`.
 */

export type OfflineState =
  /** The browser has no service workers, or the page is not in a secure context. */
  | 'unsupported'
  /** The files are being fetched for the first time. */
  | 'saving'
  /** This version is on the device. */
  | 'saved'
  /** A newer version is on the device and waits for every tab of this one to close. */
  | 'update-ready'
  /** The browser refused, for example because it does not trust the server's certificate. */
  | 'failed';

export const OFFLINE_NOTES: Readonly<Record<OfflineState, string>> = {
  unsupported: 'This browser cannot save the page, so opening it needs the server each time.',
  saving: 'Saving this page on the device…',
  saved: 'This page is saved on this device and opens without the internet.',
  'update-ready':
    'A newer version is saved. It will be used once every tab with this page has been closed.',
  failed: 'The browser did not save the page, so opening it needs the server each time.',
};

export function keepPageOnDevice(onState: (state: OfflineState) => void): void {
  if (!('serviceWorker' in navigator)) {
    onState('unsupported');
    return;
  }
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(
    (registration) => {
      const report = (): void => {
        if (registration.active === null) onState('saving');
        else onState(registration.waiting === null ? 'saved' : 'update-ready');
      };
      const follow = (worker: ServiceWorker | null): void => {
        worker?.addEventListener('statechange', report);
      };
      follow(registration.installing);
      registration.addEventListener('updatefound', () => {
        follow(registration.installing);
        report();
      });
      report();
    },
    () => onState('failed'),
  );
}
