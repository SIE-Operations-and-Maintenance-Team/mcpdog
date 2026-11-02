import { EventEmitter } from 'events';
import { ConfigManager } from '../config/config-manager.js';
import { ToolRouter } from '../router/tool-router.js';
import { AdapterFactory } from '../adapters/adapter-factory.js';
import { 
  MCPRequest, 
  MCPResponse, 
  MCPNotification, 
  MCPTool,
  ToolCallOutcome,
  ClientCapabilities, 
  ServerAdapter,
  MCPServerConfig 
} from '../types/index.js';

/**
 * 影响「连接本身」的配置字段。只有这些字段变化才需要重建 adapter 并重连。
 * 其余字段（tools / connected / toolCount / enabledToolCount / description / adminUrl 等）
 * 只影响展示与工具过滤，改动不应打断已有连接。
 */
const CONNECTION_CONFIG_FIELDS = [
  'transport',
  'command', 'args', 'cwd', 'env',
  'url', 'endpoint', 'apiKey', 'headers',
  'sseReconnectInterval', 'httpKeepAlive', 'sseEndpoint',
  'maxChunkSize', 'streamTimeout', 'streamEndpoint',
  'sessionMode',
  'timeout', 'retries',
] as const;

/** 稳定的序列化：对象键排序后展开，避免键顺序不同导致误判为「配置已变」 */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

/** 两个 server 配置在「连接」维度上是否等价（逐字段显式比较，不做整体深比较） */
function isSameConnectionConfig(a: MCPServerConfig, b: MCPServerConfig): boolean {
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  return CONNECTION_CONFIG_FIELDS.every((field) => canonicalize(left[field]) === canonicalize(right[field]));
}

/** 工具开关是否等价：变化只需刷新工具路由，不需要重连 */
function isSameToolsConfig(a: MCPServerConfig['toolsConfig'], b: MCPServerConfig['toolsConfig']): boolean {
  return canonicalize(a ?? null) === canonicalize(b ?? null);
}

/**
 * 未连接 HTTP 子服务器的自动重连退避（毫秒）。
 *
 * MCPDog 常作为开机自启的前置网关，比下游 server（SSH MCP Server、SmomPublish 等）
 * 更早起来；启动时的 connectAll 只会拿到 ECONNREFUSED，而它本身不重试 ——
 * 下游随后就绪也没人再连，只能手工点重连。这里在首轮连接结束后，对仍未连上的
 * HTTP server 按此表退避重试；到最后一档后保持固定间隔、不放弃，
 * 因为下游可能在任何时刻才被启动。
 *
 * 只覆盖 http-sse / streamable-http：stdio 子进程的失败与崩溃由 adapter
 * 自身的黑名单/恢复机制处理，外部再重试会干扰其崩溃计数。
 */
const RECONNECT_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;

/** 自动重连巡检节拍：到点才真正发起连接，避免为每个 server 各养一个定时器 */
const RECONNECT_TICK_MS = 1_000;

export class MCPDogServer extends EventEmitter {
  private configManager: ConfigManager;
  private toolRouter: ToolRouter;
  private clientCapabilities?: ClientCapabilities;
  private isInitialized: boolean = false;
  private requestId: number = 1;
  private isStarted: boolean = false; // Prevent duplicate starts

  /** 未连接 HTTP server 的重连状态：attempts 决定退避档位，nextAttemptAt 是下次尝试时间 */
  private reconnectState = new Map<string, { attempts: number; nextAttemptAt: number }>();
  /** 正在重连的 server：巡检节拍可能与耗时握手叠加，用它挡掉并发 connect */
  private reconnecting = new Set<string>();
  private reconnectTimer?: NodeJS.Timeout;
  /** 进行中的连接编排轮数：>0 时巡检只观察不重连，交给 connectAll 自己完成 */
  private connectRoundInFlight: number = 0;

  constructor(configManager: ConfigManager) {
    super();
    
    console.error(`[SERVER] Creating MCPDogServer instance (PID: ${process.pid})`);
    
    this.configManager = configManager;
    this.toolRouter = new ToolRouter(this.configManager);

    this.setupEventHandlers();
  }

  private setupEventHandlers(): void {
    // Config change handling
    this.configManager.on('config-updated', (data) => {
      const changeType = data.context?.changeType;
      const serverName = data.context?.serverName;

      // If it's a server or tool related toggle, skip full reinitialization
      if (changeType === 'server-toggle') {
        console.error(`[SERVER] Skipping adapter reinitialization for server toggle: ${serverName}`);
      } else if (changeType === 'tool-toggle' || changeType === 'tool-config-update') {
        console.error(`[SERVER] Skipping adapter reinitialization for tool update on: ${serverName}`);
      } else {
        this.handleConfigUpdate().catch((error: any) => {
          console.error('Error handling config update:', error);
        });
      }
    });

    

    // Listen for single server toggle status changes
    this.configManager.on('server-toggled', async ({ name, enabled }) => {
      console.error(`[SERVER] Server ${name} toggled to ${enabled}`);
      const serverConfig = this.configManager.getServerConfig(name);
      if (!serverConfig) {
        console.error(`[SERVER] Toggled server ${name} not found in config.`);
        return;
      }

      if (enabled) {
        // Enable server: create and add adapter if not exists; if exists but not connected, try to connect
        let adapter = this.toolRouter.getAdapter(name);
        if (!adapter) {
          try {
            adapter = AdapterFactory.createAdapter(name, serverConfig);
            this.setupAdapterEvents(adapter);
            this.toolRouter.addAdapter(adapter);
            console.error(`[SERVER] Created and added adapter for ${name}`);
          } catch (error) {
            console.error(`[SERVER] Failed to create adapter for ${name}:`, error);
            return;
          }
        }
        if (adapter && !adapter.isConnected) {
          try {
            await adapter.connect();
            console.error(`[SERVER] Connected adapter for ${name}`);
          } catch (error) {
            console.error(`[SERVER] Failed to connect adapter for ${name}:`, error);
          }
        }
      } else {
        // Disable server: remove adapter
        this.toolRouter.removeAdapter(name);
        console.error(`[SERVER] Removed adapter for ${name}`);
      }
      this.notifyToolsChanged().catch(error => {
        console.error('Error notifying tools changed after toggle:', error);
      });
    });

    // Tool router event handling
    this.toolRouter.on('routes-updated', ({ serverName, toolCount }) => {
      console.error(`Tools updated for ${serverName}: ${toolCount} tools`);
      this.notifyToolsChanged().catch(error => {
        console.error('Error notifying tools changed:', error);
      });
    });

    this.toolRouter.on('tool-called', ({ serverName, toolName, args, result, duration }) => {
      console.error(`Tool executed: ${serverName}.${toolName} (${duration}ms)`);
    });

    this.toolRouter.on('error', ({ error, context }) => {
      console.error(`Router error [${context}]:`, error);
      this.emit('error', { error, context });
    });
  }

  async start(): Promise<void> {
    if (this.isStarted) {
      console.error(`[SERVER] MCPDog Server already started, ignoring duplicate start() call`);
      return;
    }
    
    try {
      console.error(`[SERVER] Starting MCPDog Server... (PID: ${process.pid})`);
      this.isStarted = true;
      
      // Load config
      await this.configManager.loadConfig();
      console.error(`[SERVER] Config loaded in MCPDogServer: ${JSON.stringify(this.configManager.getConfig().servers)}`);
      
      // Start watching config file changes
      this.configManager.startWatching();
      
      // Initialize adapters
      await this.initializeAdapters();
      
      // 下游可能比网关晚启动：挂上自动重连巡检（stop() 会清除）
      this.startReconnectWatcher();

      console.error(`[SERVER] MCPDog Server started successfully (PID: ${process.pid})`);
      this.emit('started');
      
    } catch (error) {
      this.isStarted = false; // Reset status, allow retry
      console.error('Failed to start MCPDog Server:', error);
      throw error;
    }
  }

  async stop(): Promise<void> {
    try {
      console.error('Stopping MCPDog Server...');
      
      // Stop config watching
      this.configManager.stopWatching();
      
      // 先停巡检，否则 disconnectAll 期间定时器可能把刚断开的 server 又连回来
      this.stopReconnectWatcher();

      // Disconnect all adapters
      await this.toolRouter.disconnectAll();

      // 必须把 adapter 从路由里移除，否则 stop() 后再次 start() 会在
      // createAndAddAdapter → addAdapter 处抛 "Adapter ... already exists"，
      // 新配置的 adapter 对象被丢弃，只有旧实例被复用 —— 停机期间改过的连接参数不生效。
      this.toolRouter.removeAllAdapters();

      // Cleanup
      this.isInitialized = false;
      this.isStarted = false; // 重置防重入标记，保证 stop() 后可以再次 start()
      this.clientCapabilities = undefined;
      
      console.error('MCPDog Server stopped');
      this.emit('stopped');
      
    } catch (error) {
      console.error('Error stopping MCPDog Server:', error);
      throw error;
    }
  }

  private async initializeAdapters(): Promise<void> {
    const config = this.configManager.getConfig();
    const enabledServers = this.configManager.getEnabledServers();

    console.error(`[SERVER] Initializing ${Object.keys(enabledServers).length} enabled servers from config: ${JSON.stringify(enabledServers)}`);

    // First create all adapters (fast operation)
    for (const [serverName, serverConfig] of Object.entries(enabledServers)) {
      try {
        await this.createAndAddAdapter(serverName, serverConfig);
      } catch (error) {
        console.error(`Failed to initialize adapter ${serverName}:`, error);
      }
    }

    // Asynchronously connect all adapters, do not wait for completion
    console.error(`[SERVER] Starting asynchronous connection of ${Object.keys(enabledServers).length} servers...`);
    this.connectAdaptersInBackground();
  }

  private connectAdaptersInBackground(): void {
    // 记一轮在飞：巡检看到未连接项时先不动手，避免与 connectAll 抢同一个 server
    this.connectRoundInFlight += 1;
    // Do not use await, let connections happen in the background
    this.toolRouter.connectAll({
      timeout: 5000,  // 5 second timeout to avoid long waits for problematic servers
      maxConcurrent: 2  // Limit concurrency to avoid excessive system resource usage
    }).then(() => {
      console.error(`[SERVER] ✅ Background server connection process completed`);
    }).catch(error => {
      console.error(`[SERVER] ❌ Error during background server connection:`, error);
      // Do not throw error, let server continue running
    }).finally(() => {
      this.connectRoundInFlight = Math.max(0, this.connectRoundInFlight - 1);
    });
  }

  private startReconnectWatcher(): void {
    if (this.reconnectTimer) return;
    const timer = setInterval(() => {
      void this.retryDisconnectedServers();
    }, RECONNECT_TICK_MS);
    // 兜底：即使漏了 stopReconnectWatcher，也不让巡检定时器拖住进程退出
    timer.unref?.();
    this.reconnectTimer = timer;
    console.error(`[SERVER] 🔁 Auto-reconnect watcher started (tick: ${RECONNECT_TICK_MS}ms)`);
  }

  private stopReconnectWatcher(): void {
    if (this.reconnectTimer) {
      clearInterval(this.reconnectTimer);
      this.reconnectTimer = undefined;
      console.error(`[SERVER] 🔁 Auto-reconnect watcher stopped`);
    }
    this.reconnectState.clear();
    this.reconnecting.clear();
  }

  /** 自动重连只管 HTTP 类传输：stdio 失败由 adapter 内部的黑名单/恢复机制处理 */
  private shouldAutoReconnect(adapter: ServerAdapter): boolean {
    if (adapter.isConnected) return false;
    return adapter.config.transport === 'http-sse' || adapter.config.transport === 'streamable-http';
  }

  /**
   * 巡检未连接的 HTTP server：
   * - 首轮连接编排进行中时只观察（交给 connectAll）；
   * - 新发现的未连接项先登记，按退避表的首档（2s）安排首次重试；
   * - 到点的项交给 ToolRouter.forceReconnectServer —— 它连接成功会让 adapter
   *   发 'connected'，ToolRouter 随即刷新工具路由并通知客户端，无需人工再点重连。
   */
  private async retryDisconnectedServers(): Promise<void> {
    if (!this.isStarted) return;

    const adapters = this.toolRouter.getAllAdapters();
    const alive = new Set(adapters.map((adapter) => adapter.name));
    for (const name of Array.from(this.reconnectState.keys())) {
      if (!alive.has(name)) this.reconnectState.delete(name);
    }

    const now = Date.now();
    for (const adapter of adapters) {
      if (adapter.isConnected) {
        if (this.reconnectState.delete(adapter.name)) {
          console.error(`[SERVER] ✅ ${adapter.name} connected, auto-reconnect schedule cleared`);
        }
        continue;
      }
      if (!this.shouldAutoReconnect(adapter)) continue;

      const state = this.reconnectState.get(adapter.name);
      if (!state) {
        if (this.connectRoundInFlight > 0) continue;
        this.reconnectState.set(adapter.name, {
          attempts: 0,
          nextAttemptAt: now + RECONNECT_BACKOFF_MS[0],
        });
        continue;
      }
      if (now < state.nextAttemptAt || this.reconnecting.has(adapter.name)) continue;
      // 不 await：一个慢握手不应阻塞同一拍里其他 server 的重试
      void this.attemptReconnect(adapter);
    }
  }

  private async attemptReconnect(adapter: ServerAdapter): Promise<void> {
    this.reconnecting.add(adapter.name);
    const previous = this.reconnectState.get(adapter.name) ?? { attempts: 0, nextAttemptAt: 0 };
    const attempts = previous.attempts + 1;

    try {
      const reconnected = await this.toolRouter.forceReconnectServer(adapter.name);
      if (reconnected) {
        this.reconnectState.delete(adapter.name);
        console.error(`[SERVER] ✅ ${adapter.name} auto-reconnected (attempt ${attempts})`);
        return;
      }
      const delay = RECONNECT_BACKOFF_MS[Math.min(attempts - 1, RECONNECT_BACKOFF_MS.length - 1)];
      this.reconnectState.set(adapter.name, {
        attempts,
        nextAttemptAt: Date.now() + delay,
      });
      // 退避到 60s 后是本功能的常态（上游一直没起），只在首败和每 10 次（约 10 分钟）留痕
      if (attempts === 1 || attempts % 10 === 0) {
        console.error(`[SERVER] ⏳ ${adapter.name} still unreachable (attempt ${attempts}), next retry in ${delay}ms`);
      }
    } finally {
      this.reconnecting.delete(adapter.name);
    }
  }

  private async createAndAddAdapter(serverName: string, config: MCPServerConfig): Promise<void> {
    try {
      // Use adapter factory to create adapter
      const adapter = AdapterFactory.createAdapter(serverName, config);
      
      // Listen for adapter events
      this.setupAdapterEvents(adapter);
      
      this.toolRouter.addAdapter(adapter);
      console.error(`Added adapter: ${serverName} (${config.transport})`);
    } catch (error) {
      console.error(`Failed to create adapter ${serverName}:`, (error as Error).message);
      throw error;
    }
  }

  private setupAdapterEvents(adapter: ServerAdapter): void {
    // Listen for connection events
    adapter.on('connected', (data) => {
      console.error(`Connected to ${adapter.name}`);
      const eventData = {
        serverName: adapter.name,
        timestamp: new Date().toISOString(),
        ...data
      };
      console.error(`[SERVER] Emitting server-connected event:`, eventData);
      this.emit('server-connected', eventData);
    });

    // Listen for disconnection events
    adapter.on('disconnected', (data) => {
      console.error(`Disconnected from ${adapter.name}`);
      this.emit('server-disconnected', {
        serverName: adapter.name,
        timestamp: new Date().toISOString(),
        ...data
      });
    });

    // Listen for error events
    adapter.on('error', (error) => {
      console.error(`Adapter error for ${adapter.name}:`, error);
      this.emit('server-error', {
        serverName: adapter.name,
        error: error.message,
        timestamp: new Date().toISOString()
      });
    });

    // Listen for log events
    adapter.on('log', (log) => {
      this.emit('server-log', { 
        serverName: adapter.name, 
        ...log, 
        timestamp: new Date().toISOString() 
      });
    });
  }

  

  

  

  

  

  /**
   * 配置变更后按需重建 adapter：只重建「新增 / 连接参数变化 / 已删除」的 server，
   * 其余 server 保持现有连接不动。
   *
   * 此前是无条件移除并重建全部 adapter，导致改任意一个 server 都会让其他所有 server
   * 断连重连（外部 MCP 工具会话、SSH 连接等全部被打断）。文件监听路径
   * （ConfigManager.reloadAndNotifyConfig）广播的 'config-updated' 不带 context，
   * 无法靠 changeType 区分，因此这里改为按配置内容比对。
   */
  private async reinitializeAdapters(): Promise<void> {
    const enabledServers = this.configManager.getEnabledServers();
    const existing = new Map(this.toolRouter.getAllAdapters().map((adapter) => [adapter.name, adapter]));

    // 1) 配置中已不存在（或已禁用）的 server：移除 adapter
    for (const name of Array.from(existing.keys())) {
      if (!(name in enabledServers)) {
        this.toolRouter.removeAdapter(name);
        existing.delete(name);
      }
    }

    // 2) 逐 server 比对：连接参数变了才重建；只有工具开关变了则只刷新路由
    let connectionChanged = false;
    for (const [serverName, serverConfig] of Object.entries(enabledServers)) {
      const current = existing.get(serverName);

      if (!current) {
        console.error(`[SERVER] New server ${serverName}, creating adapter`);
        try {
          await this.createAndAddAdapter(serverName, serverConfig);
          connectionChanged = true;
        } catch (error) {
          console.error(`Failed to create adapter for new server ${serverName}:`, error);
        }
        continue;
      }

      if (!isSameConnectionConfig(current.config, serverConfig)) {
        console.error(`[SERVER] Connection config changed for ${serverName}, recreating adapter`);
        this.toolRouter.removeAdapter(serverName);
        try {
          await this.createAndAddAdapter(serverName, serverConfig);
          connectionChanged = true;
        } catch (error) {
          console.error(`Failed to recreate adapter ${serverName} after config change:`, error);
        }
        continue;
      }

      if (!isSameToolsConfig(current.config.toolsConfig, serverConfig.toolsConfig)) {
        console.error(`[SERVER] Tool config changed for ${serverName}, refreshing tool routes only`);
        this.toolRouter.updateServerTools(serverName).catch((error: any) => {
          console.error(`Failed to refresh tools for ${serverName}:`, error);
        });
      }
    }

    // 3) 仅当确有连接参数变化时才发起连接（connectAll 会跳过仍处于连接态的 adapter）
    if (connectionChanged) {
      this.connectAdaptersInBackground();
    } else {
      console.error('[SERVER] No connection-relevant config change, keeping existing connections');
    }
  }

  private async handleConfigUpdate(): Promise<void> {
    // Overall config file update, reinitialize all adapters
    await this.reinitializeAdapters();
  }

  

  // Config management proxy methods
  async addServer(name: string, config: Omit<MCPServerConfig, 'name'>): Promise<void> {
    const fullConfig: MCPServerConfig = { ...config, name };
    await this.configManager.addServer(name, fullConfig);
    const serverConfig = this.configManager.getServerConfig(name)!;
    if (serverConfig.enabled) {
      try {
        const adapter = AdapterFactory.createAdapter(name, serverConfig);
        this.setupAdapterEvents(adapter);
        this.toolRouter.addAdapter(adapter);
        await adapter.connect();
      } catch (error: any) {
        console.error(`Failed to add and connect server ${name}:`, error);
      }
    }
    this.notifyToolsChanged().catch((error: any) => {
      console.error('Error notifying tools changed after addServer:', error);
    });
  }

  async removeServer(name: string): Promise<void> {
    this.toolRouter.removeAdapter(name);
    await this.configManager.removeServer(name);
    this.notifyToolsChanged().catch((error: any) => {
      console.error('Error notifying tools changed after removeServer:', error);
    });
  }

  async toggleServer(name: string, enabled?: boolean): Promise<void> {
    const serverConfig = this.configManager.getServerConfig(name);
    if (!serverConfig) {
      throw new Error(`Server ${name} not found`);
    }

    const newEnabled = enabled !== undefined ? enabled : !serverConfig.enabled;
    await this.configManager.toggleServer(name, newEnabled);
    
    // Status change is handled by configManager's server-toggled event, no extra logic needed here
  }

  async updateServerTools(serverName: string): Promise<void> {
    console.error(`[SERVER] Updating tools for server: ${serverName}`);
    await this.toolRouter.updateServerTools(serverName);
    this.notifyToolsChanged().catch(error => {
      console.error(`Error notifying tools changed after tool update for ${serverName}:`, error);
    });
  }

  // MCP protocol handling methods
  async handleRequest(request: MCPRequest, clientId?: string): Promise<MCPResponse> {
    try {
      // For initialize requests, allow multiple clients to initialize, but do not re-initialize the server
      if (request.method === 'initialize') {
        return await this.handleInitialize(request);
      }

      
      console.error(`Handling request: ${request.method} (id: ${request.id})`);

      switch (request.method) {
        case 'initialize':
          // This branch will never be executed, as it's handled above
          return await this.handleInitialize(request);
        
        case 'tools/list':
          return await this.handleToolsList(request);
        
        case 'tools/call':
          return await this.handleToolCall(request);
        
        case 'resources/list':
          return await this.handleResourcesList(request);
        
        case 'prompts/list':
          return await this.handlePromptsList(request);
        
        default:
          return {
            jsonrpc: '2.0',
            id: request.id,
            error: {
              code: -32601,
              message: `Method not found: ${request.method}`
            }
          };
      }
    } catch (error) {
      console.error(`Error handling request ${request.method}:`, error);
      return {
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: -32000,
          message: `Internal error: ${(error as Error).message}`
        }
      };
    }
  }

  private async handleInitialize(request: MCPRequest): Promise<MCPResponse> {
    const params = request.params || {};
    
    // Record current client capabilities, but do not overwrite previous ones (supports multiple clients)
    const clientCapabilities = {
      // MCP 的 ClientCapabilities 没有 `notifications` 字段；这里保留该字段仅作为
      // 历史信息展示（恒 false），通知是否发送不再依据它（见 notifyToolsChanged）
      supportsNotifications: params.capabilities?.notifications !== undefined,
      clientName: params.clientInfo?.name || 'unknown',
      clientVersion: params.clientInfo?.version || 'unknown'
    };

    console.error(`Client connected: ${clientCapabilities.clientName} v${clientCapabilities.clientVersion}`);
    console.error(`Notifications supported: ${clientCapabilities.supportsNotifications}`);

    // If it's the first client, set primary capabilities; otherwise retain existing capabilities
    if (!this.isInitialized) {
      this.clientCapabilities = clientCapabilities;
      this.isInitialized = true;
    }

    return {
      jsonrpc: '2.0',
      id: request.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: {
          tools: {},
          logging: {},
          notifications: {
            tools: {
              listChanged: true
            }
          }
        },
        serverInfo: {
          name: 'mcpdog',
          version: '2.0.0'
        }
      }
    };
  }

  private async handleToolsList(request: MCPRequest): Promise<MCPResponse> {
    if (!this.isInitialized) {
      return {
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: -32002,
          message: 'Server not initialized'
        }
      };
    }

    const tools = await this.listToolsResult();

    return {
      jsonrpc: '2.0',
      id: request.id,
      result: {
        tools
      }
    };
  }

  /**
   * 返回聚合后的工具清单（不含 JSON-RPC 信封）。
   * 保留原有的智能等待与重试：子服务器连接慢时给足时间，工具数不足阈值时重试，
   * 避免客户端在 daemon 刚启动时拿到残缺的工具列表。
   */
  async listToolsResult(): Promise<MCPTool[]> {
    // Smart waiting mechanism: give slower servers more connection time
    const waitTime = this.calculateOptimalWaitTime();
    if (waitTime > 0) {
      console.error(`⏳ Waiting ${waitTime}ms for all servers to connect...`);
      // For health checks, use a shorter wait time
      const maxWaitTime = Math.min(waitTime, 3000); // Wait at most 3 seconds
      await new Promise(resolve => setTimeout(resolve, maxWaitTime));
    }

    // Try multiple times to get a stable tool list
    let tools = await this.toolRouter.getAllTools(true); // Force refresh
    let attempts = 1;
    const maxAttempts = 3;

    // Calculate expected minimum number of tools based on configured servers (at least 5 tools per server)
    const enabledServers = Object.keys(this.configManager.getEnabledServers()).length;
    const expectedMinTools = Math.max(5, enabledServers * 5);

    // If tool count is too low, some servers might not be fully connected, try again
    while (attempts < maxAttempts && tools.length < expectedMinTools && enabledServers > 1) {
      console.error(`🔄 Tools count low (${tools.length}), retrying... (attempt ${attempts + 1})`);
      await new Promise(resolve => setTimeout(resolve, 500));
      tools = await this.toolRouter.getAllTools(true);
      attempts++;
    }

    // Log current tool distribution
    const toolsByServer = this.toolRouter.getToolDistribution();
    console.error(`📊 Current tool distribution:`, toolsByServer);
    console.error(`🔢 Total tools returned: ${tools.length}`);

    return tools;
  }

  private calculateOptimalWaitTime(): number {
    const connectedServers = this.toolRouter.getConnectedServerCount();
    const totalServers = this.toolRouter.getTotalServerCount();
    
    // If all servers are connected, no need to wait
    if (connectedServers >= totalServers) {
      return 0;
    }
    
    // For health checks, prioritize shorter wait times
    // If most servers are connected (>=50%), respond quickly
    const connectionRatio = connectedServers / totalServers;
    if (connectionRatio >= 0.5) {
      return 1000; // 1 second quick response
    }
    
    // Even if few servers are connected, prioritize quick response over waiting for all servers
    if (connectedServers > 0) {
      return 2000; // 2 second medium response time
    }
    
    // Only use longer wait time if no servers are connected
    return Math.min(3000, totalServers * 800); // At most 3 seconds, 800ms per server
  }

  private async handleToolCall(request: MCPRequest): Promise<MCPResponse> {
    if (!this.isInitialized) {
      return {
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: -32002,
          message: 'Server not initialized'
        }
      };
    }

    const params = request.params || {};
    const outcome = await this.callToolResult(params.name, params.arguments || {});

    if (outcome.ok) {
      return {
        jsonrpc: '2.0',
        id: request.id,
        result: outcome.result
      };
    }

    return {
      jsonrpc: '2.0',
      id: request.id,
      error: outcome.error
    };
  }

  /**
   * 调用工具并返回去信封结果（不含 jsonrpc/id）。
   * 工具名缺失与「工具不存在/服务器未连接」两类错误的 code 语义在 ToolRouter 里，
   * 此处只做形状转换，保证 JSON-RPC 路径与 HTTP 路径共用同一套判定。
   */
  async callToolResult(toolName: string, args: Record<string, unknown>): Promise<ToolCallOutcome> {
    if (!toolName) {
      return { ok: false, error: { code: -32602, message: 'Tool name is required' } };
    }

    const response = await this.toolRouter.callTool(toolName, args);

    if (response.error) {
      return { ok: false, error: response.error };
    }

    return { ok: true, result: response.result };
  }

  private async notifyToolsChanged(): Promise<void> {
    // 只要求已 initialize。
    //
    // 此前还要求 clientCapabilities.supportsNotifications，而它是按
    // `params.capabilities?.notifications !== undefined` 算出来的 —— MCP 的
    // ClientCapabilities 里根本没有 `notifications` 字段（通知是即发即忘的，
    // 客户端无需声明愿意接收），所以该值恒为 false 且被首个客户端锁死：
    // 明明在 initialize 响应里宣告了 tools.listChanged，实际永远不发。
    if (!this.isInitialized) {
      return;
    }

    const notification: MCPNotification = {
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed'
    };

    this.emit('notification', notification);
  }

  

  // Status query method
  getStatus(): {
    initialized: boolean;
    client?: ClientCapabilities;
    config: any;
    routes: any;
  } {
    return {
      initialized: this.isInitialized,
      client: this.clientCapabilities,
      config: {
        servers: Object.keys(this.configManager.getConfig().servers).length,
        enabled: Object.keys(this.configManager.getEnabledServers()).length
      },
      routes: this.toolRouter.getRouteStatus()
    };
  }

  getConfigManager(): ConfigManager {
    return this.configManager;
  }

  getToolRouter(): ToolRouter {
    return this.toolRouter;
  }

  /**
   * Public method to handle config updates
   * This is called by the daemon when config is reloaded
   */
  async handleConfigReload(): Promise<void> {
    await this.handleConfigUpdate();
  }

  private async handleResourcesList(request: MCPRequest): Promise<MCPResponse> {
    // MCPDog currently does not provide resources, return empty list for Cursor compatibility
    return {
      jsonrpc: '2.0',
      id: request.id,
      result: {
        resources: []
      }
    };
  }

  private async handlePromptsList(request: MCPRequest): Promise<MCPResponse> {
    // MCPDog currently does not provide prompt templates, return empty list for Cursor compatibility
    return {
      jsonrpc: '2.0',
      id: request.id,
      result: {
        prompts: []
      }
    };
  }

  async waitForToolsReady(): Promise<void> {
    const maxAttempts = 10;
    const delay = 500; // 500ms
    const startTime = Date.now();
    
    for (let i = 0; i < maxAttempts; i++) {
      const enabledServersCount = Object.keys(this.configManager.getEnabledServers()).length;
      const connectedAdaptersCount = this.toolRouter.getConnectedServerCount();
      const totalTools = (await this.toolRouter.getAllTools()).length;

      // If no enabled servers, return directly
      if (enabledServersCount === 0) {
        console.error(`[SERVER] No enabled servers, skipping wait.`);
        return;
      }

      // If all servers are connected, or enough tools are available
      if (enabledServersCount === connectedAdaptersCount || 
          (connectedAdaptersCount > 0 && totalTools >= connectedAdaptersCount * 2)) {
        console.error(`[SERVER] ${connectedAdaptersCount}/${enabledServersCount} servers connected and ${totalTools} tools loaded.`);
        return;
      }

      console.error(`[SERVER] Waiting for tools to be ready. Connected: ${connectedAdaptersCount}/${enabledServersCount}, Tools: ${totalTools}`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
    
    const elapsedTime = Date.now() - startTime;
    const connectedCount = this.toolRouter.getConnectedServerCount();
    const totalCount = Object.keys(this.configManager.getEnabledServers()).length;
    
    console.error(`[SERVER] Timeout after ${elapsedTime}ms. ${connectedCount}/${totalCount} servers connected.`);
    
    // Do not throw error, but warn and continue running
    if (connectedCount > 0) {
      console.error(`[SERVER] Proceeding with ${connectedCount} connected servers (some servers may have failed to start).`);
      return;
    } else {
      console.error(`[SERVER] Warning: No servers connected, but proceeding anyway.`);
      // Even if no servers are connected, do not throw an error, let the system continue to run
      return;
    }
  }
}