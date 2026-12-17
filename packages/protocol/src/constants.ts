/** Wire protocol version. Peers that speak another version are refused, never guessed at. */
export const PROTOCOL_VERSION = 1;

export const DEFAULT_MULTICAST_GROUP = '239.255.42.99';
export const DEFAULT_DISCOVERY_PORT = 53317;
export const DEFAULT_PEER_PORT = 53318;

/** Discovery datagrams larger than this are dropped before parsing. */
export const MAX_DISCOVERY_PACKET_BYTES = 1024;
/** Upper bound for every JSON request and response body. */
export const MAX_JSON_BODY_BYTES = 64 * 1024;
/** File names are limited by encoded UTF-8 length, the limit most filesystems apply. */
export const MAX_FILE_NAME_BYTES = 255;
/** The prototype transfers exactly one file per offer. */
export const MAX_FILES_PER_OFFER = 1;
/** 1 TiB. Far below Number.MAX_SAFE_INTEGER, so byte counts stay exact. */
export const MAX_FILE_SIZE_BYTES = 2 ** 40;

export const CAPABILITIES = ['offer', 'stream-v1'] as const;
