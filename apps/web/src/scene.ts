/**
 * The page's picture of what is going on: the radar, the two devices, the dots that travel
 * while a file moves, and the brief notices. Presentation only. It shows states the rest of
 * the page already has and decides nothing; in particular the radar does not detect devices,
 * which a page cannot do.
 *
 * The content security policy allows no inline styles, so everything here works by setting
 * attributes that `style.css` reads.
 */

export type Scene = 'idle' | 'waiting' | 'connecting' | 'connected' | 'failed';
export type Flow = 'none' | 'out' | 'in';
export type IconName =
  'phone' | 'laptop' | 'tablet' | 'device' | 'file' | 'check' | 'alert' | 'link';

const SVG = 'http://www.w3.org/2000/svg';

/** An icon from the sprite in `index.html`. */
export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function setIcon(id: string, name: IconName): void {
  document.getElementById(id)?.querySelector('use')?.setAttribute('href', `#i-${name}`);
}

/** The status the page shows, as one of the few pictures there are. */
export function sceneFor(status: string): Scene {
  switch (status) {
    case 'preparing':
    case 'showing-code':
    case 'waiting':
      return 'waiting';
    case 'connecting':
    case 'verifying':
      return 'connecting';
    case 'connected':
      return 'connected';
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return 'idle';
  }
}

export function setScene(scene: Scene): void {
  document.body.dataset.scene = scene;
}

export function setFlow(flow: Flow): void {
  document.body.dataset.flow = flow;
}

/** What kind of device this browser says it runs on. Used for this device's own icon only. */
export function ownDeviceKind(userAgent: string): IconName {
  if (/iPad|Tablet/i.test(userAgent)) return 'tablet';
  if (/Android|iPhone|iPod|Mobile/i.test(userAgent)) return 'phone';
  return 'laptop';
}

/**
 * A guess at another device's kind from the name its owner gave it here. Devices do not say
 * what they are, so without a telling word the icon is a neutral one.
 */
export function deviceKindFromName(name: string | undefined): IconName {
  const text = (name ?? '').toLowerCase();
  if (/\b(ipad|tablet|tab)\b/.test(text)) return 'tablet';
  if (/\b(phone|iphone|android|pixel|galaxy|mobile)\b/.test(text)) return 'phone';
  if (/\b(laptop|macbook|mac|pc|computer|desktop|notebook|imac)\b/.test(text)) return 'laptop';
  return 'device';
}

export function showOwnDevice(): void {
  setIcon('me-icon', ownDeviceKind(navigator.userAgent));
}

export function showPeer(name: string | undefined): void {
  setIcon('peer-icon', deviceKindFromName(name));
  const label = document.getElementById('peer-label');
  if (label !== null) label.textContent = name ?? 'Other device';
}

let doneTimer: ReturnType<typeof setTimeout> | undefined;
/** Marks the other device with a tick for a moment: a file has just finished. */
export function celebrate(): void {
  delete document.body.dataset.done;
  // Read a layout property so that removing and setting the attribute restarts the animation.
  void document.body.offsetWidth;
  document.body.dataset.done = '';
  clearTimeout(doneTimer);
  doneTimer = setTimeout(() => delete document.body.dataset.done, 2_300);
}

const MAX_TOASTS = 3;
const TOAST_MS = 3_600;

/** A brief notice at the bottom of the screen. It takes no taps and removes itself. */
export function toast(text: string, name: IconName = 'check'): void {
  const box = document.getElementById('toasts');
  if (box === null) return;
  const item = document.createElement('div');
  item.className = 'toast';
  const words = document.createElement('span');
  words.textContent = text;
  item.append(icon(name), words);
  box.append(item);
  while (box.children.length > MAX_TOASTS) box.firstElementChild?.remove();
  setTimeout(() => item.remove(), TOAST_MS);
}
