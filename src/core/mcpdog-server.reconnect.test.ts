import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { ConfigManager } from '../config/config-manager.js';
import { MCPDogServer } from './mcpdog-server.js';
import type { MCPServerConfig, ServerAdapter } from '../types/index.js';

/** 连接必定成功的假 adapter */
class ConnectedAdapter extends EventEmitter implements ServerAdapter {
  public isConnected = false;

  constructor(
    public readonly name: string,
    public readonly config: MCPServerConfig,
  ) {
    super();
  }

  async connect(): Promise<void> {
    this.isConnected = true;
    this.emit('connected', { serverName: this.name });
  }
  async disconnect(): Promise<void> {
    this.isConnected = false;
  }
  async getTools() {
    return [];
  }
  async callTool() {
    return { jsonrpc: '2.0' as const, id: 1, result: {} };
  }
  async sendRequest() {
    return { jsonrpc: '2.0' as const, id: 1, result: {} };
  }
}

/** 连接必定失败的假 adapter（模拟下游端口还没监听） */
class UnreachableAdapter extends EventEmitter implements ServerAdapter {
  public isConnected = false;
  public connectCount = 0;

  constructor(
    public readonly name: string,
    public readonly config: MCPServerConfig,
  ) {
    super();
  }

  async connect(): Promise<void> {
    this.connectCount += 1;
    throw new Error('connect ECONNREFUSED 127.0.0.1:61823');
  }
  async disconnect(): Promise<void> {
    this.isConnected = false;
  }
  async getTools() {
    return [];
  }
  async callTool() {
    return { jsonrpc: '2.0' as const, id: 1, result: {} };
  }
  async sendRequest() {
    return { jsonrpc: '2.0' as const, id: 1, result: {} };
  }
}

const httpConfig = (name: string): MCPServerConfig => ({
  name,
  enabled: true,
  transport: 'streamable-http',
  url: 'http://127.0.0.1:61823/mcp',
});

describe('未连接子服务器的自动重连', () => {
  let dir: string;
  let server: MCPDogServer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcpdog-reconnect-'));
    const configPath = join(dir, 'mcpdog.config.json');
    writeFileSync(configPath, JSON.stringify({ version: '1.0.0', servers: {} }));

    const cm = new ConfigManager(configPath, false);
    server = new MCPDogServer(cm);
    (server as any).isStarted = true; // 巡检以「服务已启动」为前提
  });

  afterEach(() => {
    (server as any).stopReconnectWatcher();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const router = () => (server as any).toolRouter;

  const stateOf = (name: string) =>
    (server as any).reconnectState.get(name) as { attempts: number; nextAttemptAt: number } | undefined;

  it('未连接的 HTTP server 先登记，退避到点后重连成功并清掉状态', async () => {
    const adapter = new ConnectedAdapter('ssh-server', httpConfig('ssh-server'));
    router().addAdapter(adapter);

    await (server as any).retryDisconnectedServers();
    const state = stateOf('ssh-server');
    expect(state?.attempts).toBe(0);
    expect(adapter.isConnected).toBe(false); // 首拍只登记，不立即连

    state!.nextAttemptAt = 0;
    await (server as any).retryDisconnectedServers();

    await vi.waitFor(() => expect(adapter.isConnected).toBe(true));
    expect(stateOf('ssh-server')).toBeUndefined();
  });

  it('stdio server 不参与自动重连（交给 adapter 自身的黑名单/恢复机制）', async () => {
    const adapter = new UnreachableAdapter('wecom-doc', {
      name: 'wecom-doc',
      enabled: true,
      transport: 'stdio',
      command: 'npx',
    });
    router().addAdapter(adapter);

    await (server as any).retryDisconnectedServers();
    await (server as any).retryDisconnectedServers();

    expect(stateOf('wecom-doc')).toBeUndefined();
    expect(adapter.connectCount).toBe(0);
  });

  it('重连失败按退避升档，到最后一档后保持 60s 间隔', async () => {
    const adapter = new UnreachableAdapter('publish-tools', httpConfig('publish-tools'));
    router().addAdapter(adapter);

    await (server as any).retryDisconnectedServers(); // 登记 attempts=0

    const expectedDelays = [2000, 5000, 15000, 30000, 60000, 60000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      stateOf('publish-tools')!.nextAttemptAt = 0;
      const before = Date.now();
      await (server as any).retryDisconnectedServers();
      await vi.waitFor(() => expect(stateOf('publish-tools')?.attempts).toBe(i + 1));

      const state = stateOf('publish-tools')!;
      const delay = state.nextAttemptAt - before;
      expect(delay).toBeGreaterThanOrEqual(expectedDelays[i] - 10);
      expect(delay).toBeLessThanOrEqual(expectedDelays[i] + 1000);
    }

    expect(adapter.connectCount).toBe(expectedDelays.length);
  });

  it('巡检在首轮连接编排进行中时只观察，不与 connectAll 抢连接', async () => {
    const adapter = new ConnectedAdapter('ssh-server', httpConfig('ssh-server'));
    router().addAdapter(adapter);

    (server as any).connectRoundInFlight = 1;
    await (server as any).retryDisconnectedServers();

    expect(stateOf('ssh-server')).toBeUndefined();
    expect(adapter.isConnected).toBe(false);
  });

  it('stopReconnectWatcher 清掉定时器与重连状态', () => {
    (server as any).startReconnectWatcher();
    expect((server as any).reconnectTimer).toBeDefined();

    (server as any).reconnectState.set('ssh-server', { attempts: 3, nextAttemptAt: Date.now() });
    (server as any).stopReconnectWatcher();

    expect((server as any).reconnectTimer).toBeUndefined();
    expect((server as any).reconnectState.size).toBe(0);
  });
});
