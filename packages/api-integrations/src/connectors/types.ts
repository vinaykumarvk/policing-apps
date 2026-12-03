/** Result of a connector fetch operation. */
export interface ConnectorResult {
  items: ConnectorItem[];
  /** Cursor for the next fetch. CCTNS: `next_after` of the changed-since page as a decimal string (INT-CCTNS-CONNECTOR). */
  nextCursor?: string;
  hasMore: boolean;
}

export interface ConnectorItem {
  externalId: string;
  source: string;
  contentType: string;
  rawData: Record<string, unknown>;
  fetchedAt: Date;
}

/**
 * SU-CONNECTOR-MODE (LLD FR-009 §4.1, AC-009-1, BR-G4): every connector declares whether it talks to a simulator or a
 * real external system. The value comes from configuration (CONNECTOR_MODE_<NAME>, see connector-mode.ts), never from
 * code; both modes run the same class and code path.
 */
export type ConnectorMode = "simulator" | "real";

/**
 * Interface that every external data connector must implement.
 * Apps provide their own connector implementations (e.g., Twitter, Facebook)
 * that conform to this interface.
 */
export interface ExternalConnector {
  /** Unique identifier for this connector (e.g., "twitter", "facebook"). */
  name: string;

  /** AC-009-1: declared in configuration (CONNECTOR_MODE_<NAME>), never hard-coded. */
  readonly mode: ConnectorMode;

  /** Whether this connector is currently enabled. */
  isEnabled(): boolean | Promise<boolean>;

  /**
   * Fetch a batch of items from the external source.
   * @param cursor Optional pagination cursor from a previous fetch.
   */
  fetch(cursor?: string): Promise<ConnectorResult>;

  /**
   * Optional health check for the external service.
   * Returns true if the service is reachable.
   */
  healthCheck?(): Promise<boolean>;
}
