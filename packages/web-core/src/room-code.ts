/**
 * The room code: what the second device needs to find the first one at the relay. It is a
 * meeting point, not a credential, and proves nothing about who uses it.
 *
 * Eight characters from an alphabet without I, L, O and U, shown in two groups of four. The
 * relay generates codes; this module reads what a person typed or a camera scanned.
 */

export const ROOM_CODE_LENGTH = 8;
const ROOM_CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/;
/** Longest text looked at: a page address with a code at the end. */
const MAX_INPUT_CHARS = 512;

/**
 * Finds a room code in typed or scanned text: the bare code in any case, with or without
 * spaces and dashes, or a page address ending in `#j=CODE`. Look-alike letters are read as
 * the digits they resemble. Returns undefined if there is no valid code.
 */
export function parseRoomCode(text: string): string | undefined {
  if (text.length > MAX_INPUT_CHARS) return undefined;
  const link = /#j=([^#&\s]*)$/.exec(text.trim());
  const raw = link === null ? text : (link[1] ?? '');
  const code = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return ROOM_CODE.test(code) ? code : undefined;
}

/** `ABCD-EFGH`, for showing to a person. */
export function formatRoomCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** The address that opens the page and joins the room, for a QR code. */
export function roomLink(page: string, code: string): string {
  return `${page.replace(/#.*$/, '')}#j=${code}`;
}
