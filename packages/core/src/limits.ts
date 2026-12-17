/** Resource bounds for the prototype. Every queue and table here is capped. */
export const LIMITS = {
  offerTtlMs: 5 * 60_000,
  /** How long an accepted offer waits for its upload to start. */
  sessionTtlMs: 5 * 60_000,
  maxPendingOffers: 32,
  maxPendingOffersPerAddress: 8,
  maxOfferRecords: 256,
  maxActiveUploads: 4,
  maxActiveSends: 4,
  maxSendRecords: 256,
  maxPeerConnections: 64,
  /** A peer connection with no traffic for this long is dropped. */
  idleTimeoutMs: 60_000,
  headersTimeoutMs: 10_000,
  jsonBodyTimeoutMs: 10_000,
  /** Outbound JSON request deadline. */
  requestTimeoutMs: 5_000,
  peerTtlMs: 10_000,
  announceIntervalMs: 3_000,
  minAnnounceIntervalMs: 500,
  maxPeers: 256,
  maxDiscoveryPacketsPerSecond: 200,
} as const;
