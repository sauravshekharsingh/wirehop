import {
  TransferEngine,
  TransferError,
  cleanDeviceName,
  formatDeviceId,
  formatRoomCode,
  meetingName,
  parseRoomCode,
  roomLink,
} from '@wirehop/web-core';
import type { StopReason, TransferDirection, TransferView } from '@wirehop/web-core';
import { closeCamera, openCamera } from './camera.js';
import { ConnectionError, QrConnection } from './connection.js';
import type { ConnectionState, FailureReason } from './connection.js';
import { TrustStore } from './trust-store.js';
import { loadOrCreateIdentity } from './identity.js';
import { sequentialSource } from './file-source.js';
import { IncomingStorage } from './incoming-storage.js';
import type { ReceivedFile } from './incoming-storage.js';
import { renderQr, scanQr } from './qr.js';
import {
  celebrate,
  deviceKindFromName,
  icon,
  sceneFor,
  setFlow,
  setScene,
  showOwnDevice,
  showPeer,
  toast,
} from './scene.js';
import { OFFLINE_NOTES, keepPageOnDevice } from './offline.js';
import { RelayRoom, RelayRoomError, relayPresent } from './relay-client.js';
import type { RelayFailure } from './relay-client.js';

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`missing element #${id}`);
  return found;
}

const ui = {
  deviceId: element('device-id', HTMLParagraphElement),
  identityNote: element('identity-note', HTMLParagraphElement),
  offlineNote: element('offline-note', HTMLParagraphElement),
  relayBox: element('relay-box', HTMLElement),
  status: element('status', HTMLParagraphElement),
  detail: element('status-detail', HTMLParagraphElement),
  host: element('host', HTMLButtonElement),
  joinCode: element('join-code', HTMLInputElement),
  join: element('join', HTMLButtonElement),
  roomBox: element('room-box', HTMLElement),
  roomCanvas: element('room-canvas', HTMLCanvasElement),
  roomCode: element('room-code', HTMLParagraphElement),
  showCode: element('show-code', HTMLButtonElement),
  scanCode: element('scan-code', HTMLButtonElement),
  reset: element('reset', HTMLButtonElement),
  codeBox: element('code-box', HTMLElement),
  codeTitle: element('code-title', HTMLHeadingElement),
  codeCanvas: element('code-canvas', HTMLCanvasElement),
  codeText: element('code-text', HTMLTextAreaElement),
  copyCode: element('copy-code', HTMLButtonElement),
  scanBox: element('scan-box', HTMLElement),
  scanVideo: element('scan-video', HTMLVideoElement),
  stopScan: element('stop-scan', HTMLButtonElement),
  pasteText: element('paste-text', HTMLTextAreaElement),
  usePaste: element('use-paste', HTMLButtonElement),
  peerBox: element('peer-box', HTMLElement),
  peerId: element('peer-id', HTMLParagraphElement),
  peerTrust: element('peer-trust', HTMLParagraphElement),
  theirTrust: element('their-trust', HTMLParagraphElement),
  pairForm: element('pair-form', HTMLDivElement),
  peerName: element('peer-name', HTMLInputElement),
  pair: element('pair', HTMLButtonElement),
  transferBox: element('transfer-box', HTMLElement),
  transferNote: element('transfer-note', HTMLParagraphElement),
  sendForm: element('send-form', HTMLDivElement),
  fileInput: element('file-input', HTMLInputElement),
  sendFile: element('send-file', HTMLButtonElement),
  outgoing: element('outgoing', HTMLDivElement),
  outgoingText: element('outgoing-text', HTMLParagraphElement),
  outgoingProgress: element('outgoing-progress', HTMLProgressElement),
  outgoingCancel: element('outgoing-cancel', HTMLButtonElement),
  outgoingDismiss: element('outgoing-dismiss', HTMLButtonElement),
  incoming: element('incoming', HTMLDivElement),
  incomingText: element('incoming-text', HTMLParagraphElement),
  incomingProgress: element('incoming-progress', HTMLProgressElement),
  incomingAccept: element('incoming-accept', HTMLButtonElement),
  incomingDecline: element('incoming-decline', HTMLButtonElement),
  incomingCancel: element('incoming-cancel', HTMLButtonElement),
  incomingDismiss: element('incoming-dismiss', HTMLButtonElement),
  receivedBox: element('received-box', HTMLElement),
  receivedList: element('received-list', HTMLUListElement),
  trustedNote: element('trusted-note', HTMLParagraphElement),
  trustedCount: element('trusted-count', HTMLSpanElement),
  textToggle: element('text-toggle', HTMLButtonElement),
  pasteBox: element('paste-box', HTMLDivElement),
  codeTextBox: element('code-text-box', HTMLDivElement),
  trustedList: element('trusted-list', HTMLUListElement),
  details: element('details', HTMLPreElement),
  debugBox: element('debug-box', HTMLDetailsElement),
  dropzone: element('dropzone', HTMLLabelElement),
  fileSummary: element('file-summary', HTMLSpanElement),
  outgoingMeta: element('outgoing-meta', HTMLParagraphElement),
  incomingMeta: element('incoming-meta', HTMLParagraphElement),
  copyDetails: element('copy-details', HTMLButtonElement),
};

const FAILURES: Record<FailureReason, { title: string; detail: string }> = {
  'no-addresses': {
    title: 'This browser offered no network address.',
    detail:
      'The browser is not letting this page use the local network. On a Mac, check System Settings → Privacy & Security → Local Network for this browser, then quit and reopen it. Otherwise check that Wi-Fi is on.',
  },
  unreachable: {
    title: 'The two devices could not reach each other.',
    detail:
      'Check that both are on the same Wi-Fi network and not on a guest network. If the second scan took more than about a minute, start again. On a computer, VPN software or a blocked camera permission can hide the address the other device needs.',
  },
  lost: {
    title: 'The connection dropped.',
    detail:
      'This happens when a phone locks its screen or the page goes to the background. Connect again to carry on: a file that was part way continues with the same paired device. "Start again" gives up on it.',
  },
  unsupported: {
    title: 'This browser cannot make direct connections.',
    detail: 'Try a current version of Chrome, Safari or Firefox.',
  },
  'not-verified': {
    title: 'The other device could not prove who it is.',
    detail:
      'The connection was closed and nothing was accepted from it. Start again on both devices. If this keeps happening, something on the network may be interfering, or the two devices run different versions.',
  },
  protocol: {
    title: 'The other device sent something this version does not understand.',
    detail:
      'The connection was closed. Reload the page on both devices so they run the same version.',
  },
};

const RELAY_FAILURES: Record<RelayFailure, { title: string; detail: string }> = {
  unreachable: {
    title: 'The connection service could not be reached.',
    detail:
      'Check that this device is online. The two devices can also connect without the service: use "Show my code" further down.',
  },
  'not-found': {
    title: 'No device is waiting with that code.',
    detail:
      'Check the code, or tap "Start a connection" on the other device again. A code works once, for ten minutes.',
  },
  full: {
    title: 'Two devices are already using that code.',
    detail: 'Tap "Start a connection" on the other device for a new code.',
  },
  'rate-limited': {
    title: 'Too many attempts from this network.',
    detail: 'Wait a minute and try again.',
  },
  busy: { title: 'The connection service is busy.', detail: 'Try again in a moment.' },
  ended: {
    title: 'The other device stopped before connecting.',
    detail: 'Start again on both devices.',
  },
  'no-answer': {
    title: 'The other device did not answer.',
    detail: 'Check that its page is still open and in front, then start again on both devices.',
  },
};

function setStatus(state: string, title: string, detail = ''): void {
  ui.status.dataset.state = state;
  ui.status.textContent = title;
  ui.detail.textContent = detail;
  setScene(sceneFor(state));
}

function renderPeer(state: ConnectionState): void {
  ui.peerBox.hidden = state.kind !== 'connected';
  if (state.kind !== 'connected') return;
  const known = trust.find(state.peerId);
  showPeer(known?.name);
  ui.peerId.textContent = formatDeviceId(state.peerId);
  ui.peerTrust.dataset.paired = known === undefined ? 'no' : 'yes';
  ui.peerTrust.textContent =
    known === undefined
      ? 'Not paired on this device.'
      : `Paired on this device as "${known.name}".`;
  ui.theirTrust.dataset.paired = state.peerTrustsUs ? 'yes' : 'no';
  ui.theirTrust.textContent = state.peerTrustsUs
    ? 'The other device has paired with this one.'
    : 'The other device has not paired with this one yet. Pairing must be confirmed on both.';
  ui.pairForm.hidden = known !== undefined;
}

function renderTrusted(): void {
  const records = trust.list();
  ui.trustedCount.textContent = String(records.length);
  ui.trustedNote.textContent =
    records.length === 0
      ? 'None yet. Connect to a device and compare fingerprints to pair.'
      : trust.persisted
        ? 'Only paired devices will be able to offer files to this one.'
        : 'The browser refused storage, so these pairings last until the page is reloaded.';
  const items = records.map((record) => {
    const item = document.createElement('li');
    const avatar = document.createElement('span');
    avatar.className = 'row-icon';
    avatar.append(icon(deviceKindFromName(record.name)));
    const name = document.createElement('strong');
    name.className = 'row-title';
    name.textContent = record.name;
    const id = document.createElement('span');
    id.className = 'row-sub';
    id.textContent = formatDeviceId(record.deviceId);
    const unpair = document.createElement('button');
    unpair.type = 'button';
    unpair.className = 'ghost';
    unpair.textContent = 'Unpair';
    unpair.dataset.testid = 'unpair';
    unpair.addEventListener('click', () => void unpairDevice(record.deviceId).catch(report));
    const connect = document.createElement('button');
    connect.type = 'button';
    connect.textContent = 'Connect';
    connect.dataset.testid = 'connect-paired';
    connect.disabled = isBusy();
    // Connecting with no code goes through the relay, so it is offered only where one is.
    connect.hidden = !relayFound;
    connect.addEventListener('click', () => void meetPaired(record.deviceId).catch(report));
    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.append(connect, unpair);
    item.append(avatar, name, id, actions);
    return item;
  });
  ui.trustedList.replaceChildren(...items);
}

/** Tells a connected device where it stands, whenever the link comes up or the list changes. */
function announceTrust(): void {
  const state = connection?.state;
  if (state?.kind === 'connected')
    connection?.announceTrust(trust.find(state.peerId) !== undefined);
}

async function pairWithPeer(): Promise<void> {
  const state = connection?.state;
  if (state?.kind !== 'connected') return;
  await trust.add({
    deviceId: state.peerId,
    name: cleanDeviceName(ui.peerName.value),
    pairedAt: Date.now(),
  });
  ui.peerName.value = '';
  renderTrusted();
  toast(`Paired with "${trust.find(state.peerId)?.name ?? 'the other device'}".`, 'link');
  // The link may have changed while the record was being stored.
  if (connection !== undefined) render(connection.state);
  announceTrust();
}

async function unpairDevice(deviceId: string): Promise<void> {
  await trust.remove(deviceId);
  // An unpaired device may neither send to nor receive from this one any longer.
  // That holds for transfers paused by a dropped link as well.
  if (engineFor === deviceId) await engine?.stop('unpaired');
  renderTrusted();
  if (connection !== undefined) render(connection.state);
  announceTrust();
}

const STOPPED: Record<StopReason, string> = {
  declined: 'The other device declined.',
  'not-paired': 'Refused: the two devices are not paired on both sides.',
  busy: 'The other device is busy with another file.',
  'too-large': 'The other device does not have room for a file this large.',
  storage: 'The receiving device could not store the file.',
  expired: 'Nobody answered the offer in time.',
  'hash-mismatch': 'The file arrived damaged and was discarded.',
  'size-mismatch': 'The file arrived with the wrong size and was discarded.',
  'cancelled-here': 'Cancelled on this device.',
  'cancelled-there': 'Cancelled on the other device.',
  'source-changed': 'The file changed or could not be read while it was being sent.',
  'link-lost': 'The connection dropped. Nothing partial was kept.',
  unpaired: 'Stopped because the device was unpaired.',
};

function formatBytes(bytes: number): string {
  const units = ['bytes', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${bytes} bytes` : `${value.toFixed(1)} ${units[unit] ?? ''}`;
}

function describeTransfer(view: TransferView): string {
  const what = `"${view.name}" (${formatBytes(view.size)})`;
  const sending = view.direction === 'outgoing';
  const batch = view.batch;
  const all =
    batch === undefined ? '' : `${batch.count} files, ${formatBytes(batch.totalBytes)} in total`;
  // "File 2 of 5: " in front of whatever is said about the file in hand.
  const place = batch === undefined ? '' : `File ${batch.index} of ${batch.count}: `;
  const last = batch === undefined || batch.index === batch.count;
  switch (view.state) {
    case 'offered':
      if (batch !== undefined && batch.index === 1)
        return sending
          ? `Offered ${all}. Waiting for the other device to accept.`
          : `The other device wants to send ${all}. The first is ${what}.`;
      return sending
        ? `${place}Offered ${what}. Waiting for the other device to accept.`
        : `${place}The other device wants to send ${what}.`;
    case 'transferring':
      return `${place}${sending ? 'Sending' : 'Receiving'} ${what}: ${formatBytes(view.bytes)} so far.`;
    case 'paused':
      return `${place}${sending ? 'Sending' : 'Receiving'} ${what} is paused at ${formatBytes(view.bytes)}: the connection dropped. It continues when the two devices connect again.`;
    case 'verifying':
      return `${place}${sending ? 'Sent' : 'Received'} ${what}. Checking it arrived intact…`;
    case 'completed':
      if (batch !== undefined && last)
        return sending
          ? `Sent all ${all}. The other device checked each one arrived intact.`
          : `Received all ${all}, each checked intact. Save them from "Received files".`;
      return sending
        ? `${place}Sent ${what}. The other device checked it arrived intact.`
        : `${place}Received ${what}, checked intact. Save it from "Received files".`;
    case 'stopped': {
      const why = view.reason === undefined ? 'Stopped.' : STOPPED[view.reason];
      const rest = last
        ? ''
        : sending
          ? ' The files after it were not sent.'
          : ' No more files of this batch will arrive.';
      return `${place}${what}: ${why}${rest}`;
    }
  }
}

function renderTransfer(
  view: TransferView | undefined,
  box: HTMLDivElement,
  text: HTMLParagraphElement,
  progress: HTMLProgressElement,
  meta: HTMLParagraphElement,
): void {
  box.hidden = view === undefined;
  if (view === undefined) return;
  box.dataset.state = view.state;
  box.dataset.reason = view.reason ?? '';
  text.textContent = describeTransfer(view);
  const moving =
    view.state === 'transferring' || view.state === 'verifying' || view.state === 'paused';
  const fraction = view.size === 0 ? 1 : view.bytes / view.size;
  progress.hidden = !moving;
  progress.value = fraction;
  meta.hidden = !moving;
  meta.textContent = `${String(Math.floor(fraction * 100))}% · ${formatBytes(view.bytes)} of ${formatBytes(view.size)}`;
}

function renderTransfers(): void {
  const state = connection?.state;
  const connected = state?.kind === 'connected';
  const outgoing = engine?.view('outgoing');
  const incoming = engine?.view('incoming');
  ui.transferBox.hidden = !connected && outgoing === undefined && incoming === undefined;

  const pairedHere = connected && trust.find(state.peerId) !== undefined;
  ui.sendForm.hidden = !pairedHere;
  // Said only when something stands in the way; otherwise the page gets straight to it.
  ui.transferNote.hidden = connected && pairedHere && state.peerTrustsUs;
  ui.transferNote.textContent = !connected
    ? 'Not connected.'
    : !pairedHere
      ? 'Pair with the other device to send or receive files.'
      : state.peerTrustsUs
        ? 'Each file needs the receiving device to accept it.'
        : 'The other device has not paired with this one yet, so it will refuse files from here.';

  renderTransfer(outgoing, ui.outgoing, ui.outgoingText, ui.outgoingProgress, ui.outgoingMeta);
  const outgoingLive = outgoing !== undefined && isLive(outgoing);
  ui.outgoingCancel.hidden = !outgoingLive;
  ui.outgoingDismiss.hidden = outgoingLive;
  sendingNow = outgoingLive;
  renderChosenFiles();

  renderTransfer(incoming, ui.incoming, ui.incomingText, ui.incomingProgress, ui.incomingMeta);
  const offered = incoming?.state === 'offered';
  const incomingLive = incoming !== undefined && isLive(incoming);
  ui.incomingAccept.hidden = !offered;
  const offeredBatch = offered ? incoming.batch : undefined;
  ui.incomingAccept.textContent =
    offeredBatch !== undefined && offeredBatch.index === 1
      ? `Accept all ${offeredBatch.count}`
      : 'Accept';
  ui.incomingDecline.hidden = !offered;
  ui.incomingCancel.hidden = !incomingLive || offered;
  ui.incomingDismiss.hidden = incomingLive;

  setFlow(
    outgoing?.state === 'transferring' ? 'out' : incoming?.state === 'transferring' ? 'in' : 'none',
  );
  noticeTransfer('outgoing', outgoing);
  noticeTransfer('incoming', incoming);
}

/** The last state a notice was given for, per direction, so that each is given once. */
const noticed: Record<'outgoing' | 'incoming', string> = { outgoing: '', incoming: '' };

/** A brief notice when a transfer reaches a state worth one. The page's text says the rest. */
function noticeTransfer(direction: 'outgoing' | 'incoming', view: TransferView | undefined): void {
  const key = view === undefined ? '' : `${view.name}\n${String(view.size)}\n${view.state}`;
  if (noticed[direction] === key) return;
  noticed[direction] = key;
  if (view === undefined) return;
  const sending = direction === 'outgoing';
  if (view.state === 'completed') {
    celebrate();
    toast(`${sending ? 'Sent' : 'Received'} "${view.name}".`);
  } else if (view.state === 'stopped' && view.reason !== 'cancelled-here') {
    toast(`"${view.name}" did not ${sending ? 'go through' : 'arrive'}.`, 'alert');
  }
}

function isLive(view: TransferView): boolean {
  return view.state !== 'completed' && view.state !== 'stopped';
}

/** Progress arrives many times a second; the screen is redrawn at most ten times a second. */
let transferRenderPending = false;
function scheduleTransferRender(): void {
  if (transferRenderPending) return;
  transferRenderPending = true;
  setTimeout(() => {
    transferRenderPending = false;
    renderTransfers();
  }, 100);
}

const received: { file: ReceivedFile; url: string | undefined }[] = [];

function renderReceived(): void {
  ui.receivedBox.hidden = received.length === 0;
  const items = received.map((entry) => {
    const item = document.createElement('li');
    const badge = document.createElement('span');
    badge.className = 'row-icon';
    badge.append(icon('file'));
    const name = document.createElement('strong');
    name.className = 'row-title';
    name.textContent = entry.file.name;
    const size = document.createElement('span');
    size.className = 'row-sub';
    size.textContent = ` (${formatBytes(entry.file.size)}) `;
    const save = document.createElement('a');
    save.className = 'button';
    save.textContent = 'Save';
    save.dataset.testid = 'save-file';
    save.download = entry.file.name;
    if (entry.url !== undefined) save.href = entry.url;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.dataset.testid = 'remove-file';
    remove.className = 'ghost';
    remove.addEventListener('click', () => void removeReceived(entry.file.id).catch(report));
    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.append(save, remove);
    item.append(badge, name, size, actions);
    return item;
  });
  ui.receivedList.replaceChildren(...items);
}

function addReceived(file: ReceivedFile): void {
  const entry: (typeof received)[number] = { file, url: undefined };
  received.push(entry);
  renderReceived();
  // The file to save comes into view by itself; nobody has to go looking for it.
  ui.receivedBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  void file
    .blob()
    .then((blob) => {
      if (!received.includes(entry)) return;
      entry.url = URL.createObjectURL(blob);
      renderReceived();
    })
    .catch(report);
}

async function removeReceived(id: string): Promise<void> {
  const index = received.findIndex((entry) => entry.file.id === id);
  const [entry] = index < 0 ? [] : received.splice(index, 1);
  if (entry === undefined) return;
  if (entry.url !== undefined) URL.revokeObjectURL(entry.url);
  renderReceived();
  await entry.file.remove();
}

/** True while a file is on its way out: the next ones wait for it. */
let sendingNow = false;

/** Says what has been chosen to send, and offers the button only when there is something. */
function renderChosenFiles(): void {
  const files = [...(ui.fileInput.files ?? [])];
  const total = files.reduce((sum, file) => sum + file.size, 0);
  const first = files[0];
  ui.fileSummary.textContent =
    first === undefined
      ? 'Choose files to send'
      : files.length === 1
        ? `${first.name} (${formatBytes(total)})`
        : `${String(files.length)} files, ${formatBytes(total)} in total`;
  ui.dropzone.dataset.chosen = first === undefined ? 'no' : 'yes';
  ui.sendFile.disabled = sendingNow || first === undefined;
}

function offerChosenFile(): void {
  const files = [...(ui.fileInput.files ?? [])];
  if (files.length === 0) {
    setStatus('error', 'Choose a file first.');
    return;
  }
  if (engine === undefined) throw new TransferError('NOT_PAIRED', 'Connect to a device first.');
  // Read piece by piece through one stream per file; a whole file is never in memory.
  engine.offerAll(
    files.map((file) =>
      sequentialSource(file, file.name, (milliseconds, bytes) => {
        timing.readMs += milliseconds;
        timing.readBytes += bytes;
      }),
    ),
  );
  ui.fileInput.value = '';
  renderChosenFiles();
}

/**
 * True from the start of a connection attempt until the link is closed or has failed. After a
 * failure a new attempt may start at once: see `ready`.
 */
function isBusy(): boolean {
  const kind = connection?.state.kind ?? 'idle';
  return relayStep !== 'none' || (kind !== 'idle' && kind !== 'closed' && kind !== 'failed');
}

function render(state: ConnectionState): void {
  // Once two devices are linked the page is about files, and the rest steps back.
  const link =
    state.kind !== 'connected'
      ? 'none'
      : trust.find(state.peerId) === undefined
        ? 'unpaired'
        : 'paired';
  // The layout changes with the link, so the page starts again from its top.
  if (document.body.dataset.link !== link && link !== 'none') window.scrollTo(0, 0);
  document.body.dataset.link = link;
  ui.reset.textContent = state.kind === 'connected' ? 'Disconnect' : 'Start again';
  renderPeer(state);
  renderTransfers();
  const viaRelay = relayStep !== 'none';
  const busy = isBusy();
  for (const button of ui.trustedList.querySelectorAll('button[data-testid="connect-paired"]'))
    (button as HTMLButtonElement).disabled = busy;
  ui.showCode.disabled = busy;
  ui.host.disabled = busy;
  ui.join.disabled = busy;
  ui.reset.hidden = !busy && state.kind !== 'failed';
  // Through the relay the setup codes are passed along unseen.
  ui.codeBox.hidden = state.kind !== 'showing-code' || viaRelay;
  ui.roomBox.hidden = relayStep !== 'waiting';

  const early =
    state.kind === 'idle' ||
    state.kind === 'closed' ||
    state.kind === 'preparing' ||
    state.kind === 'showing-code';
  if (viaRelay && early) {
    if (relayStep === 'meeting') {
      const name = expectedPeer === undefined ? undefined : trust.find(expectedPeer)?.name;
      setStatus(
        'waiting',
        `Waiting for "${name ?? 'the other device'}".`,
        'On that device, open this page and tap "Connect" next to this device in its paired list.',
      );
    } else if (relayStep === 'waiting')
      setStatus(
        'waiting',
        'Waiting for the other device.',
        'On the other device, open this page and scan the code below, or type it under "Join".',
      );
    else setStatus('connecting', relayStep === 'opening' ? 'Getting a code…' : 'Connecting…');
    return;
  }

  switch (state.kind) {
    case 'idle':
    case 'closed':
      setStatus('idle', 'Not connected.');
      break;
    case 'preparing':
      setStatus('preparing', 'Preparing a code…');
      break;
    case 'showing-code':
      renderQr(ui.codeCanvas, state.code);
      ui.codeText.value = state.code;
      ui.codeBox.dataset.step = state.role === 'first' ? '1' : '2';
      if (state.role === 'first') {
        ui.codeTitle.textContent = 'Step 1: scan this with the other device';
        setStatus(
          'showing-code',
          'Waiting for the other device.',
          'When it shows a reply code, tap "Scan a code" here and scan it.',
        );
      } else {
        ui.codeTitle.textContent = 'Step 2: scan this reply with the first device';
        setStatus('showing-code', 'Waiting for the first device to scan the reply.');
      }
      break;
    case 'connecting':
      setStatus('connecting', 'Connecting…');
      break;
    case 'verifying':
      setStatus('verifying', 'Checking the other device…');
      break;
    case 'connected': {
      const known = trust.find(state.peerId);
      setStatus(
        'connected',
        'Connected directly.',
        known === undefined
          ? 'Compare the two fingerprints below, then pair.'
          : `This is "${known.name}", a device you paired with.`,
      );
      break;
    }
    case 'failed':
      setStatus('failed', FAILURES[state.reason].title, FAILURES[state.reason].detail);
      break;
  }
}

let lastStateKind = 'idle';

/** A short timed history of what happened to the link, for the troubleshooting panel. */
const MAX_TRACE_LINES = 40;
const traceLines: string[] = [];
function trace(event: string): void {
  traceLines.push(`${(performance.now() / 1000).toFixed(1)}s ${event}`);
  if (traceLines.length > MAX_TRACE_LINES) traceLines.shift();
}
let cameraAnswer = 'not asked';

async function refreshDetails(): Promise<void> {
  const found = await connection?.diagnostics();
  // After "Start again" the last attempt stays on screen so it can still be copied.
  if (found === undefined) return;
  ui.details.textContent = [
    `state: ${lastStateKind}`,
    `ice: ${found.ice}, gathering: ${found.gathering}, signaling: ${found.signaling}, channel: ${found.channel}`,
    `carrier: ${carrier}`,
    `camera permission: ${cameraAnswer}`,
    `page: ${location.host}`,
    `browser: ${navigator.userAgent}`,
    'my addresses:',
    ...indent(found.localAddresses),
    'other device addresses:',
    ...indent(found.remoteAddresses),
    'attempts:',
    ...indent(found.attempts),
    'time spent on files:',
    ...indent(timingLines()),
    'events:',
    ...indent(traceLines),
  ].join('\n');
}

function indent(lines: readonly string[]): string[] {
  return lines.length === 0 ? ['  (none)'] : lines.map((line) => `  ${line}`);
}

const trust = new TrustStore();
let connection: QrConnection | undefined;
let storage: IncomingStorage | undefined;
/** Offers and transfers on the current link. Replaced with each new link. */
let engine: TransferEngine | undefined;
let engineFor: string | undefined;
/** Whether the engine's device is on the current link. False while its transfers are paused. */
let engineLinked = false;

/**
 * Where the time goes while files move, since the page was loaded. For troubleshooting a slow
 * transfer: reading the file, waiting for the link to take more, or storing what arrived.
 */
const timing = { readMs: 0, readBytes: 0, sendMs: 0, sentBytes: 0, storeMs: 0, storedBytes: 0 };

function timingLines(): string[] {
  const line = (label: string, milliseconds: number, bytes: number): string =>
    `${label}: ${(milliseconds / 1000).toFixed(1)}s for ${formatBytes(bytes)}`;
  return [
    line('reading files to send', timing.readMs, timing.readBytes),
    line('handing them to the link', timing.sendMs, timing.sentBytes),
    line('storing received files', timing.storeMs, timing.storedBytes),
  ];
}

function startEngine(link: QrConnection, peerId: string): TransferEngine {
  return new TransferEngine({
    sendText: (text) => link.sendText(text),
    sendChunk: async (bytes) => {
      const started = performance.now();
      try {
        await link.sendChunk(bytes);
      } finally {
        timing.sendMs += performance.now() - started;
        timing.sentBytes += bytes.byteLength;
      }
    },
    isPaired: () =>
      link.state.kind === 'connected' &&
      link.state.peerId === peerId &&
      trust.find(peerId) !== undefined,
    maxIncomingBytes: () => storage?.maxBytes() ?? Promise.resolve(0),
    createSink: async (file) => {
      if (storage === undefined) throw new Error('no storage');
      const sink = await storage.createSink(file, addReceived);
      return {
        ...sink,
        write: async (bytes) => {
          const started = performance.now();
          try {
            await sink.write(bytes);
          } finally {
            timing.storeMs += performance.now() - started;
            timing.storedBytes += bytes.byteLength;
          }
        },
      };
    },
    schedule: (ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    onChange: scheduleTransferRender,
  });
}
let announcedTo: string | undefined;

/**
 * The relay room of the current attempt, if the setup codes travel that way.
 * It lasts from "Start a connection" or "Join" until the link is up or the attempt is over.
 */
type RelayStep = 'none' | 'opening' | 'waiting' | 'meeting' | 'joining' | 'exchanging';
let relayStep: RelayStep = 'none';
let relayRoom: RelayRoom | undefined;
/**
 * Whether this page's origin has a relay (it is optional). Without one the page
 * offers only what needs no server: codes that are scanned or pasted.
 */
let relayFound = false;

async function lookForRelay(): Promise<void> {
  const found = await relayPresent();
  if (found === relayFound) return;
  relayFound = found;
  trace(`connection service ${found ? 'found' : 'not found'}`);
  ui.relayBox.hidden = !found;
  renderTrusted();
}
let relayAbort: AbortController | undefined;
/** Set while meeting a paired device: the only device id that may turn up on the link. */
let expectedPeer: string | undefined;
let ownDeviceId: string | undefined;
/** The device on the current link, to meet again if the link drops and it is paired by then. */
let linkedPeer: string | undefined;
/** Which carrier the last attempt used; shown in the troubleshooting panel. */
let carrier = 'none yet';
/** How long the device that opened the room has to answer once the other has joined. */
const RELAY_ANSWER_TIMEOUT_MS = 20_000;
/**
 * Through the relay a connection is tried twice, with a fresh exchange each time. First the
 * device that opened the room stays silent and the one that joined speaks first; if no link
 * comes up in this time, the other way round. On a working network the first try connects in
 * well under a second.
 */
const RELAY_ATTEMPT_MS = 5_000;

/** Resolves true once the link is past "connecting", or false if it is not after `ms`. */
function linkedWithin(link: QrConnection, ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const started = performance.now();
    const check = (): void => {
      const kind = link.state.kind;
      if (signal.aborted || kind === 'verifying' || kind === 'connected' || kind === 'failed')
        resolve(true);
      else if (performance.now() - started >= ms) resolve(false);
      else setTimeout(check, 100);
    };
    check();
  });
}

function endRelay(): void {
  expectedPeer = undefined;
  relayAbort?.abort();
  relayAbort = undefined;
  if (relayRoom !== undefined) {
    relayRoom.leave();
    relayRoom = undefined;
    trace('relay room left');
  }
  relayStep = 'none';
}

function beginRelay(step: RelayStep): AbortController {
  endRelay();
  const abort = new AbortController();
  relayAbort = abort;
  relayStep = step;
  carrier = 'relay';
  render(connection?.state ?? { kind: 'idle' });
  return abort;
}

/** An attempt through the relay went wrong. Aborted attempts were ended on purpose. */
function relayFailed(abort: AbortController, error: unknown): void {
  if (abort.signal.aborted) return;
  endRelay();
  connection?.close();
  releaseCamera();
  render(connection?.state ?? { kind: 'idle' });
  report(error);
}

/** First device: opens a room, shows its code and answers whoever joins. */
async function hostRoom(): Promise<void> {
  const link = ready();
  const abort = beginRelay('opening');
  try {
    await holdCamera();
    const room = await RelayRoom.open(abort.signal);
    if (!enterRoom(room, abort, 'waiting', 'relay room opened')) return;
    renderQr(ui.roomCanvas, roomLink(location.href, room.code));
    ui.roomCode.textContent = formatRoomCode(room.code);
    render(link.state);
    await answerInRoom(link, room);
  } catch (error) {
    relayFailed(abort, error);
  }
}

/** Second device: joins the room and sends the first setup code at once. */
async function joinRoom(code: string): Promise<void> {
  const link = ready();
  const abort = beginRelay('joining');
  try {
    await holdCamera();
    const room = await RelayRoom.join(code, abort.signal);
    if (!enterRoom(room, abort, 'exchanging', 'relay room joined')) return;
    render(link.state);
    await offerInRoom(link, room, abort);
  } catch (error) {
    relayFailed(abort, error);
  }
}

/**
 * Connects to a paired device with no code: both devices ask the relay for the meeting named
 * after the pair. Whichever asks first waits for the other. Whoever turns up there still has
 * to prove, on the direct link, that it is the paired device.
 */
async function meetPaired(deviceId: string): Promise<void> {
  const link = ready();
  const own = ownDeviceId;
  if (own === undefined) return;
  const abort = beginRelay('joining');
  expectedPeer = deviceId;
  try {
    await holdCamera();
    const { room, role } = await RelayRoom.meet(await meetingName(own, deviceId), abort.signal);
    const host = role === 'host';
    if (!enterRoom(room, abort, host ? 'meeting' : 'exchanging', `relay meeting as ${role}`))
      return;
    render(link.state);
    if (host) await answerInRoom(link, room);
    else await offerInRoom(link, room, abort);
  } catch (error) {
    relayFailed(abort, error);
  }
}

/** Records the room of this attempt. False if the attempt was ended while it was being set up. */
function enterRoom(
  room: RelayRoom,
  abort: AbortController,
  step: RelayStep,
  event: string,
): boolean {
  if (abort.signal.aborted) {
    room.leave();
    return false;
  }
  relayRoom = room;
  relayStep = step;
  trace(event);
  return true;
}

/** The waiting side of a room: answers each first code the other device sends. */
async function answerInRoom(link: QrConnection, room: RelayRoom): Promise<void> {
  // The other device sends a first code and, if no link comes of it, a second.
  for (let attempt = 1; ; attempt += 1) {
    const offer = await room.receive();
    trace(`relay code received (try ${attempt})`);
    relayStep = 'exchanging';
    if (link.state.kind !== 'idle') link.close();
    render(link.state);
    // The reply this produces is sent from onConnectionState.
    await link.accept(offer, { silent: attempt === 1 });
  }
}

/** The arriving side of a room: sends a first code and uses the reply, twice if need be. */
async function offerInRoom(
  link: QrConnection,
  room: RelayRoom,
  abort: AbortController,
): Promise<void> {
  for (const attempt of [1, 2]) {
    await link.start();
    const timer = setTimeout(
      () => relayFailed(abort, new RelayRoomError('no-answer')),
      RELAY_ANSWER_TIMEOUT_MS,
    );
    let answer: string;
    try {
      answer = await room.receive();
    } finally {
      clearTimeout(timer);
    }
    trace(`relay code received (try ${attempt})`);
    await link.accept(answer, { silent: attempt === 2 });
    // The second try runs until the connection's own time limit.
    if (attempt === 2 || (await linkedWithin(link, RELAY_ATTEMPT_MS, abort.signal))) return;
    trace('no link; trying the other way round');
    link.close();
  }
}

/** Passes this device's setup code to the other one through the room. */
function sendThroughRelay(state: ConnectionState): void {
  const room = relayRoom;
  const abort = relayAbort;
  if (state.kind !== 'showing-code' || room === undefined || abort === undefined) return;
  void room
    .send(state.code)
    .then(() => {
      trace('relay code sent');
      if (state.role === 'second') connection?.expectLink();
    })
    .catch((error: unknown) => relayFailed(abort, error));
}

/** Text from the camera: a room code or address, or a setup code from a device without the relay. */
async function useScanned(text: string): Promise<void> {
  if (text.trimStart().startsWith('{')) {
    endRelay();
    carrier = 'codes';
    await ready().accept(text);
    return;
  }
  const code = parseRoomCode(text);
  if (code === undefined) throw new ConnectionError('BAD_CODE', 'That is not a WireHop code.');
  await joinRoom(code);
}

/** The connection, once the device key has loaded. */
function ready(): QrConnection {
  if (connection === undefined)
    throw new ConnectionError('BUSY', 'This device is still getting its key ready. Try again.');
  // A new attempt may follow a failed one directly. Unlike "Start again", this keeps what a
  // dropped link paused, so that it continues if the same device connects.
  if (connection.state.kind === 'failed') connection.close();
  return connection;
}

function onConnectionState(state: ConnectionState): void {
  lastStateKind = state.kind === 'failed' ? `failed (${state.reason})` : state.kind;
  trace(`state ${lastStateKind}`);
  // A meeting is by name only, and the name is no secret: whoever answered must have proved
  // the paired device's key, or the link is closed before anything else happens.
  if (state.kind === 'connected' && expectedPeer !== undefined && state.peerId !== expectedPeer) {
    trace('a different device answered the meeting');
    endRelay();
    releaseCamera();
    connection?.close();
    render(connection?.state ?? { kind: 'idle' });
    setStatus(
      'error',
      'A different device answered.',
      'The connection was closed. Try "Connect" again, or start a connection with a code.',
    );
    return;
  }
  // The attempt is over, one way or the other: the camera and the room are no longer needed.
  if (state.kind === 'connected' || state.kind === 'failed') {
    releaseCamera();
    endRelay();
  }
  if (state.kind === 'connected' && linkedPeer !== state.peerId) {
    const name = trust.find(state.peerId)?.name;
    toast(name === undefined ? 'Connected directly.' : `Connected to "${name}".`, 'link');
  }
  if (state.kind === 'failed' && state.reason === 'lost') toast('The connection dropped.', 'alert');
  if (state.kind === 'connected') linkedPeer = state.peerId;
  else if (state.kind !== 'failed') linkedPeer = undefined;
  sendThroughRelay(state);
  if (state.kind === 'connected' && connection !== undefined) {
    if (engineFor === state.peerId && engine !== undefined) {
      // The same device, proven again by the key check: paused transfers may continue.
      if (!engineLinked) engine.resume();
    } else {
      // A different device: whatever was paused for the last one ends, partial files deleted.
      void engine?.stop('link-lost').catch(() => undefined);
      engine = startEngine(connection, state.peerId);
      engineFor = state.peerId;
    }
    engineLinked = true;
  } else if (engineLinked) {
    engineLinked = false;
    // A dropped link pauses transfers, in case the same device connects again. Any other end
    // of the link, a failed check or the user starting again, ends them.
    if (state.kind === 'failed' && state.reason === 'lost') engine?.pause();
    else void engine?.stop('link-lost').catch(() => undefined);
  }
  render(state);
  // Say once per link whether the other device is paired here; later changes are sent as
  // they happen.
  if (state.kind !== 'connected') announcedTo = undefined;
  else if (announcedTo !== state.peerId) {
    announcedTo = state.peerId;
    announceTrust();
  }
  void refreshDetails().catch(() => undefined);
  // A dropped link to a paired device is picked up again without anyone doing anything: both
  // devices notice the drop and meet under the pair's name. Anything else that fails stays
  // failed, so this cannot loop on a network where the two cannot connect.
  if (state.kind === 'failed' && state.reason === 'lost' && linkedPeer !== undefined) {
    const peer = linkedPeer;
    linkedPeer = undefined;
    // Without a relay there is nowhere to meet: the devices exchange codes again, and what
    // was paused continues once the same device has proved itself on the new link.
    if (relayFound && trust.find(peer) !== undefined) {
      trace('link lost; meeting the paired device again');
      connection?.close();
      void meetPaired(peer).catch(report);
    }
  }
}
setInterval(() => void refreshDetails().catch(() => undefined), 2_000);

function report(error: unknown): void {
  if (error instanceof RelayRoomError)
    setStatus('error', RELAY_FAILURES[error.reason].title, RELAY_FAILURES[error.reason].detail);
  else if (error instanceof ConnectionError || error instanceof TransferError)
    setStatus('error', error.message);
  else
    setStatus(
      'error',
      'Something went wrong. Start again.',
      error instanceof Error ? error.message : '',
    );
}

/**
 * The camera is opened once per connection attempt and stays open until the attempt ends,
 * whether or not anything is scanned.
 *
 * Browsers on computers hide the device's real addresses from a page unless it may use the
 * camera or microphone: Chrome needs the permission, Firefox needs the camera running while
 * the setup code is created. Seen on real devices.
 */
let heldCamera: MediaStream | undefined;
let scanAbort: AbortController | undefined;

async function holdCamera(): Promise<MediaStream | undefined> {
  if (heldCamera?.getTracks().some((track) => track.readyState === 'live') === true)
    return heldCamera;
  const camera = await openCamera();
  cameraAnswer = camera.ok ? 'granted' : `not available (${camera.reason})`;
  trace(camera.ok ? 'camera opened' : `camera ${camera.reason}`);
  heldCamera = camera.ok ? camera.stream : undefined;
  if (!camera.ok) cameraProblem = camera.reason;
  return heldCamera;
}
let cameraProblem: 'denied' | 'missing' | 'unavailable' = 'unavailable';

function hideScan(): void {
  scanAbort?.abort();
  scanAbort = undefined;
  ui.scanVideo.srcObject = null;
  ui.scanBox.hidden = true;
}

function releaseCamera(): void {
  hideScan();
  if (heldCamera === undefined) return;
  closeCamera(heldCamera);
  heldCamera = undefined;
  trace('camera closed');
}

/** After a refused code nothing is in progress, so the camera has no reason to stay on. */
function releaseCameraIfIdle(): void {
  const kind = connection?.state.kind ?? 'idle';
  if (kind === 'idle' || kind === 'closed') releaseCamera();
}

async function startScan(): Promise<void> {
  hideScan();
  const stream = await holdCamera();
  if (stream === undefined) {
    const why = {
      denied: 'Camera access was refused.',
      missing: 'No camera was found.',
      unavailable: 'The camera is not available.',
    };
    setStatus(
      'error',
      why[cameraProblem],
      'Tap "No camera? Use text instead" to pass the codes as text.',
    );
    return;
  }
  const controller = new AbortController();
  scanAbort = controller;
  ui.scanBox.hidden = false;
  ui.scanVideo.srcObject = stream;
  try {
    await ui.scanVideo.play();
    const text = await scanQr(ui.scanVideo, controller.signal);
    // The viewfinder goes away; the camera itself stays on until the attempt ends.
    hideScan();
    await useScanned(text);
  } catch (error) {
    if (controller.signal.aborted) {
      releaseCameraIfIdle();
      return;
    }
    hideScan();
    releaseCameraIfIdle();
    report(error);
  }
}

ui.showCode.addEventListener('click', () => {
  void (async () => {
    endRelay();
    carrier = 'codes';
    setStatus('preparing', 'Preparing a code…');
    await holdCamera();
    await ready().start({ attempts: 2 });
  })().catch((error: unknown) => {
    releaseCameraIfIdle();
    report(error);
  });
});
ui.scanCode.addEventListener('click', () => void startScan().catch(report));
ui.host.addEventListener('click', () => void hostRoom().catch(report));
function joinTyped(): void {
  const code = parseRoomCode(ui.joinCode.value);
  if (code === undefined) {
    setStatus('error', 'That code is not complete.', 'It has 8 letters and digits.');
    return;
  }
  ui.joinCode.value = '';
  void joinRoom(code).catch(report);
}
ui.join.addEventListener('click', joinTyped);
ui.joinCode.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !ui.join.disabled) joinTyped();
});
ui.stopScan.addEventListener('click', () => {
  hideScan();
  releaseCameraIfIdle();
});
ui.usePaste.addEventListener('click', () => {
  const text = ui.pasteText.value;
  ui.pasteText.value = '';
  endRelay();
  carrier = 'codes';
  void holdCamera()
    .then(() => ready().accept(text))
    .catch((error: unknown) => {
      releaseCameraIfIdle();
      report(error);
    });
});
// Codes as text are for a device whose camera cannot be used, so they are shown on request.
ui.textToggle.addEventListener('click', () => {
  const show = ui.textToggle.getAttribute('aria-expanded') !== 'true';
  ui.textToggle.setAttribute('aria-expanded', String(show));
  ui.textToggle.textContent = show ? 'Hide the text option' : 'No camera? Use text instead';
  ui.pasteBox.hidden = !show;
  ui.codeTextBox.hidden = !show;
});
ui.copyCode.addEventListener(
  'click',
  () => void navigator.clipboard.writeText(ui.codeText.value).catch(() => ui.codeText.select()),
);
ui.copyDetails.addEventListener(
  'click',
  () => void navigator.clipboard.writeText(ui.details.textContent).catch(() => undefined),
);
ui.pair.addEventListener('click', () => void pairWithPeer().catch(report));
const act = (run: () => unknown): (() => void) => {
  return () => void Promise.resolve().then(run).catch(report);
};
const cancelTransfer = (direction: TransferDirection): (() => void) =>
  act(() => engine?.cancel(direction));
ui.sendFile.addEventListener('click', act(offerChosenFile));
ui.fileInput.addEventListener('change', renderChosenFiles);
// On a computer, files can be dropped onto the same place.
ui.dropzone.addEventListener('dragover', (event) => {
  event.preventDefault();
  ui.dropzone.dataset.over = 'yes';
});
ui.dropzone.addEventListener('dragleave', () => delete ui.dropzone.dataset.over);
ui.dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  delete ui.dropzone.dataset.over;
  const dropped = event.dataTransfer?.files;
  if (dropped === undefined || dropped.length === 0) return;
  ui.fileInput.files = dropped;
  renderChosenFiles();
});
ui.outgoingCancel.addEventListener('click', cancelTransfer('outgoing'));
ui.outgoingDismiss.addEventListener(
  'click',
  act(() => engine?.dismiss('outgoing')),
);
ui.incomingAccept.addEventListener(
  'click',
  act(() => engine?.accept()),
);
ui.incomingDecline.addEventListener(
  'click',
  act(() => engine?.decline()),
);
ui.incomingCancel.addEventListener('click', cancelTransfer('incoming'));
ui.incomingDismiss.addEventListener(
  'click',
  act(() => engine?.dismiss('incoming')),
);
ui.reset.addEventListener('click', () => {
  // Starting again by hand gives up on anything paused.
  void engine?.stop('link-lost').catch(() => undefined);
  endRelay();
  releaseCamera();
  connection?.close();
  render(connection?.state ?? { kind: 'idle' });
});
// A phone that sleeps or switches apps can lose its network sockets; record when that happens.
document.addEventListener('visibilitychange', () => trace(`page ${document.visibilityState}`));
window.addEventListener('online', () => {
  trace('network online');
  void lookForRelay();
});
window.addEventListener('offline', () => trace('network offline'));
window.addEventListener('pagehide', () => {
  endRelay();
  releaseCamera();
  connection?.close();
});

async function showIdentity(): Promise<void> {
  if (!window.isSecureContext) {
    ui.deviceId.textContent = 'Unavailable';
    ui.identityNote.textContent =
      'This page must be opened over HTTPS for the browser to hold a device key.';
    return;
  }
  const identity = await loadOrCreateIdentity();
  await trust.load();
  renderTrusted();
  storage = await IncomingStorage.open();
  connection = new QrConnection(identity, {
    onState: onConnectionState,
    onTrace: trace,
    onMessage: (message) => engine?.handleMessage(message) ?? Promise.reject(new Error('no link')),
    onChunk: (bytes) => engine?.handleChunk(bytes) ?? Promise.reject(new Error('no link')),
  });
  ownDeviceId = identity.deviceId;
  setControls(true);
  renderTrusted();
  // Opened from the other device's QR code: the address carries the room to join.
  const linked = parseRoomCode(location.hash);
  if (location.hash !== '') history.replaceState(null, '', location.pathname + location.search);
  if (linked !== undefined) void joinRoom(linked).catch(report);
  ui.deviceId.textContent = formatDeviceId(identity.deviceId);
  ui.identityNote.textContent = identity.persisted
    ? "This fingerprint identifies this browser on this device. It stays the same until the browser's data for this site is cleared."
    : 'The browser refused to store the key (private browsing?). This fingerprint will change when the page is reloaded.';
}

function setControls(enabled: boolean): void {
  ui.showCode.disabled = !enabled;
  ui.host.disabled = !enabled;
  ui.join.disabled = !enabled;
  ui.scanCode.disabled = !enabled;
  ui.usePaste.disabled = !enabled;
}

// The troubleshooting panel is for whoever asks for it: the page opened as /debug or ?debug.
ui.debugBox.hidden = !(
  location.pathname.replace(/\/+$/, '') === '/debug' ||
  new URLSearchParams(location.search).has('debug')
);
showOwnDevice();
render({ kind: 'idle' });
renderTrusted();
void lookForRelay();
keepPageOnDevice((state) => {
  ui.offlineNote.textContent = OFFLINE_NOTES[state];
  ui.offlineNote.dataset.state = state;
});
// Nothing can be started until the device key exists.
setControls(false);
void showIdentity().catch((error: unknown) => {
  ui.deviceId.textContent = 'Unavailable';
  ui.identityNote.textContent =
    error instanceof Error ? error.message : 'The device key could not be created.';
});
