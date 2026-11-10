import React, { useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import { ServerConfig } from '../types/config';
import { buildClaudeExportJson } from '../utils/claude-export';

interface ExportConfigModalProps {
  server: ServerConfig;
  onClose: () => void;
}

export const ExportConfigModal: React.FC<ExportConfigModalProps> = ({ server, onClose }) => {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');

  const configJson = buildClaudeExportJson(server);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(configJson);
      setCopyState('copied');
      setTimeout(() => setCopyState('idle'), 2000);
    } catch (error) {
      console.error('复制配置失败:', error);
      setCopyState('error');
    }
  };

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
      <div className="bg-base-100 rounded-lg shadow-xl w-full max-w-3xl max-h-[90vh] overflow-hidden">
        {/* Modal header */}
        <div className="flex items-center justify-between p-6 border-b border-base-300">
          <h2 className="text-xl font-bold text-base-content">MCP 服务器配置</h2>
          <button onClick={onClose} className="btn btn-ghost btn-sm btn-circle">
            <X className="h-6 w-6" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto max-h-[70vh]">
          <p className="text-sm text-base-content/70 mb-4">
            复制以下 JSON 到 Claude Code、Cursor 等 agent 的 MCP 配置中即可接入该服务器
          </p>
          <pre className="bg-base-200 border border-base-300 rounded-lg p-4 overflow-x-auto text-sm font-mono text-base-content">
            <code>{configJson}</code>
          </pre>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-base-300">
          {copyState === 'error' && (
            <span className="text-sm text-error">复制失败，请手动选择上面的文本来复制</span>
          )}
          <button onClick={onClose} className="btn btn-ghost btn-sm">
            关闭
          </button>
          <button onClick={handleCopy} className="btn btn-primary btn-sm">
            {copyState === 'copied' ? (
              <>
                <Check className="h-4 w-4" />
                已复制
              </>
            ) : (
              <>
                <Copy className="h-4 w-4" />
                复制配置
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
