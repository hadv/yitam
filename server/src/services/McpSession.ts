import { MCPClient } from '../MCPClient';

/** How long a message waits for an MCP connection still in progress. */
export const MCP_CONNECT_WAIT_MS = 30_000;

/** What McpSession needs of an MCP client. */
export interface McpSessionClient {
  connectToServer(serverPath: string): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * The MCP client of one socket.
 *
 * Connecting spawns the MCP server process, which takes seconds to start. A
 * message that arrives meanwhile waits for it through ready(). Without that
 * wait the message would be answered by the plain Claude API, with no tools
 * (no RAG) and no persona, and nothing would say so.
 */
export class McpSession<C extends McpSessionClient = MCPClient> {
  private current: { apiKey: string; client: C; connected: Promise<C | null> } | null = null;

  constructor(
    private readonly serverPath: string | undefined,
    private readonly createClient: (apiKey: string) => C,
    private readonly label: string,
    private readonly waitMs: number = MCP_CONNECT_WAIT_MS
  ) {}

  /**
   * Starts connecting with this API key. The client calls Claude with the key,
   * so a different key replaces the client; the same key keeps it.
   */
  connect(apiKey: string | undefined): void {
    if (!this.serverPath || !apiKey) return;
    if (this.current?.apiKey === apiKey) return;

    this.close();
    const client = this.createClient(apiKey);
    const connected = client.connectToServer(this.serverPath).then(
      ok => {
        if (ok) {
          console.log(`[${this.label}] Connected to MCP server`);
          return client;
        }
        console.warn(`[${this.label}] Failed to connect to MCP server`);
        return null;
      },
      error => {
        console.error(`[${this.label}] Error connecting to MCP server:`, error);
        return null;
      }
    );
    this.current = { apiKey, client, connected };
  }

  /**
   * The connected client, after waiting for a connection in progress; null
   * when there is none, it failed, or it is not up within the wait limit.
   */
  async ready(deadline: number = Date.now() + this.waitMs): Promise<C | null> {
    const current = this.current;
    if (!current) return null;

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now()));
    });

    try {
      const client = await Promise.race([current.connected, timedOut]);
      if (client === 'timeout') {
        console.warn(`[${this.label}] MCP server still connecting after ${this.waitMs}ms`);
        return null;
      }
      // Replaced or closed while we waited: the client we waited for is closed.
      if (this.current !== current) return this.ready(deadline);
      return client;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Closes the client, which stops its MCP server process. */
  close(): void {
    const current = this.current;
    this.current = null;
    current?.client.close().catch(error => {
      console.error(`[${this.label}] Error closing MCP client:`, error);
    });
  }
}
