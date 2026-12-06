import { McpSession, McpSessionClient } from '../services/McpSession';

// An MCP client whose connection the test settles by hand.
class FakeClient implements McpSessionClient {
  settle!: (connected: boolean) => void;
  fail!: (error: Error) => void;
  close = jest.fn(async () => {});

  constructor(readonly apiKey: string) {}

  connectToServer = jest.fn(
    () =>
      new Promise<boolean>((resolve, reject) => {
        this.settle = resolve;
        this.fail = reject;
      })
  );
}

const SERVER_PATH = '/srv/yitam-mcp/dist/server.js';

describe('McpSession', () => {
  let clients: FakeClient[];
  const createClient = (apiKey: string) => {
    const client = new FakeClient(apiKey);
    clients.push(client);
    return client;
  };
  const session = (serverPath: string | undefined = SERVER_PATH, waitMs = 1000) =>
    new McpSession<FakeClient>(serverPath, createClient, 'socket-1', waitMs);

  beforeEach(() => {
    clients = [];
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('makes a message sent while connecting wait for the connection', async () => {
    const mcp = session();
    mcp.connect('sk-ant-1');

    const ready = mcp.ready();
    clients[0].settle(true);

    await expect(ready).resolves.toBe(clients[0]);
    expect(clients[0].connectToServer).toHaveBeenCalledWith(SERVER_PATH);
  });

  it('does not connect without a server path or an API key', async () => {
    const noPath = session('');
    noPath.connect('sk-ant-1');
    const noKey = session();
    noKey.connect(undefined);

    expect(clients).toHaveLength(0);
    await expect(noPath.ready()).resolves.toBeNull();
    await expect(noKey.ready()).resolves.toBeNull();
  });

  it('stops waiting after the wait limit', async () => {
    const mcp = session(SERVER_PATH, 10);
    mcp.connect('sk-ant-1');

    await expect(mcp.ready()).resolves.toBeNull();
  });

  it('gives the client once it connects, even after a wait that ran out', async () => {
    const mcp = session(SERVER_PATH, 10);
    mcp.connect('sk-ant-1');
    await mcp.ready();

    clients[0].settle(true);

    await expect(mcp.ready()).resolves.toBe(clients[0]);
  });

  it('gives no client when the connection fails or throws', async () => {
    const refused = session();
    refused.connect('sk-ant-1');
    clients[0].settle(false);

    const crashed = session();
    crashed.connect('sk-ant-1');
    clients[1].fail(new Error('spawn ENOENT'));

    await expect(refused.ready()).resolves.toBeNull();
    await expect(crashed.ready()).resolves.toBeNull();
  });

  it('keeps the client when the same API key comes again', async () => {
    const mcp = session();
    mcp.connect('sk-ant-1');
    mcp.connect('sk-ant-1');

    expect(clients).toHaveLength(1);
    expect(clients[0].close).not.toHaveBeenCalled();
  });

  it('replaces the client, closing the old one, when the API key changes', async () => {
    const mcp = session();
    mcp.connect('sk-ant-1');
    clients[0].settle(true);
    await mcp.ready();

    mcp.connect('sk-ant-2');
    clients[1].settle(true);

    expect(clients[0].close).toHaveBeenCalled();
    await expect(mcp.ready()).resolves.toBe(clients[1]);
  });

  it('hands a waiting message the new client when the API key changes meanwhile', async () => {
    const mcp = session();
    mcp.connect('sk-ant-1');
    const ready = mcp.ready();

    mcp.connect('sk-ant-2');
    clients[0].settle(true);
    clients[1].settle(true);

    await expect(ready).resolves.toBe(clients[1]);
  });

  it('closes the client, and gives none after, when closed', async () => {
    const mcp = session();
    mcp.connect('sk-ant-1');
    const ready = mcp.ready();

    mcp.close();
    clients[0].settle(true);

    expect(clients[0].close).toHaveBeenCalled();
    await expect(ready).resolves.toBeNull();
    await expect(mcp.ready()).resolves.toBeNull();
  });
});
