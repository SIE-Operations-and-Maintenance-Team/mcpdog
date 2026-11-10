/**
 * 单个 MCPDog 服务器配置 → Claude MCP 配置（JSON）
 * 输出结构与「导入 Claude MCP」/「添加服务器 → JSON」一致：{ "mcpServers": { "<name>": {...} } }
 */

import { ServerConfig } from '../types/config';

/**
 * 服务器配置 → Claude 条目（.claude.json 中 mcpServers 的值）
 * 只写入导入侧认识且能回读的字段，保证导出的 JSON 可以原样再导入
 */
export function toClaudeServerEntry(config: ServerConfig): Record<string, unknown> {
  const entry: Record<string, unknown> = {};

  if (config.transport === 'stdio') {
    if (config.command) {
      entry.command = config.command;
    }
    if (config.args?.length) {
      entry.args = [...config.args];
    }
    if (config.cwd) {
      entry.cwd = config.cwd;
    }
    if (config.env && Object.keys(config.env).length > 0) {
      entry.env = { ...config.env };
    }
  } else {
    // 导入侧按 type === 'sse' 判 HTTP+SSE，其余一律视为 streamable-http
    entry.type = config.transport === 'http-sse' ? 'sse' : 'http';
    const url = config.url || config.endpoint;
    if (url) {
      entry.url = url;
    }
    if (config.headers && Object.keys(config.headers).length > 0) {
      entry.headers = { ...config.headers };
    }
  }

  // 导入侧用 disabled 还原启用状态，导出时一并保留才能原样往返
  if (!config.enabled) {
    entry.disabled = true;
  }

  return entry;
}

/** 构造导出内容 */
export function buildClaudeExportJson(server: ServerConfig): string {
  return JSON.stringify({ mcpServers: { [server.name]: toClaudeServerEntry(server) } }, null, 2);
}
