import { AI_SIDECAR_DEFAULT_PORT } from '@uno-online/shared';
import type { Server } from 'node:http';
import { AiProviderRegistry } from './model-registry.js';
import { createSidecarServer, logSidecarError, logSidecarInfo } from './server.js';

const LISTEN_HOST = '0.0.0.0';

function readPort(): number | null {
  const raw = process.env['UNO_AI_SIDECAR_PORT'];
  if (raw === undefined || raw.trim() === '') return AI_SIDECAR_DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    logSidecarError(`UNO_AI_SIDECAR_PORT 必须是 1 到 65535 之间的整数，当前值：${raw}`);
    return null;
  }
  return port;
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, LISTEN_HOST);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise(resolve => {
    server.close(() => resolve());
    // 只关闭空闲的 keep-alive 连接，进行中的决策仍等自身 deadline 结束。
    server.closeIdleConnections();
  });
}

async function main(): Promise<void> {
  const token = process.env['UNO_AI_SIDECAR_TOKEN'];
  if (token === undefined || token.length === 0) {
    logSidecarError('未配置 UNO_AI_SIDECAR_TOKEN，拒绝启动；sidecar 必须显式配置内网访问令牌');
    process.exitCode = 1;
    return;
  }

  const port = readPort();
  if (port === null) {
    process.exitCode = 1;
    return;
  }

  const registry = new AiProviderRegistry();
  try {
    await registry.initialize();
  } catch (error) {
    logSidecarError(`AI 注册表初始化失败：${error instanceof Error ? error.message : String(error)}`);
    await registry.dispose().catch(() => undefined);
    process.exitCode = 1;
    return;
  }

  const providers = await registry.listAll();
  logSidecarInfo(`已加载 ${providers.length} 个 AI 引擎（${providers.filter(item => item.enabled).length} 个已启用）`);

  const server = createSidecarServer({ registry, token });
  try {
    await listen(server, port);
  } catch (error) {
    logSidecarError(`监听 ${LISTEN_HOST}:${port} 失败：${error instanceof Error ? error.message : String(error)}`);
    await registry.dispose().catch(() => undefined);
    process.exitCode = 1;
    return;
  }
  logSidecarInfo(`AI 推理服务已启动，监听 ${LISTEN_HOST}:${port}`);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logSidecarInfo(`收到 ${signal}，开始优雅退出`);
    await registry.dispose().catch(error => {
      logSidecarError(`释放 AI 引擎失败：${error instanceof Error ? error.message : String(error)}`);
    });
    await closeServer(server);
    logSidecarInfo('已完成退出清理');
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

await main();
