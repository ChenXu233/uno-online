import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { Server as SocketIOServer } from 'socket.io';
import type { DefaultEventsMap } from 'socket.io';
import type { ClientToServerEvents, ServerToClientEvents } from '@uno-online/shared';
import type { Config } from './config.js';
import { loadPlugins } from './plugin-loader.js';
import { getDb } from './db/database.js';
import { setupSocketHandlers } from './ws/socket-handler.js';
import { dissolveRoom } from './ws/room-lifecycle.js';
import { createKvStore } from './kv/index.js';
import { initializeRuntimeState, RUNTIME_STATE_GENERATION } from './kv/runtime-state.js';
import type { PluginContext } from './plugin-context.js';
import { aiProviderRegistry } from './ai/remote-registry.js';
import type { SocketData } from './ws/types.js';

export function registerSocketIoShutdownHook(
  fastify: FastifyInstance,
  io: SocketIOServer,
  lifecycle: { beginShutdown(): void; drain(): Promise<void> },
): void {
  fastify.addHook('preClose', async () => {
    lifecycle.beginShutdown();
    // Let operations that already passed the closing gate finish while their
    // transport is still available for acknowledgements and projections.
    await lifecycle.drain();
    await new Promise<void>(resolve => {
      io.close(() => resolve());
    });
    // Socket.IO does not await async disconnect listeners.
    await lifecycle.drain();
  });
}

export async function createApp(config: Config) {
  const fastify = Fastify({ logger: true });

  // AI 推理跑在独立的 ai-sidecar 进程里；这里只启动后台探测，不阻塞游戏服启动，
  // sidecar 未部署或宕机时 AI 机器人自动退回公平规则策略。
  await aiProviderRegistry.initialize();
  fastify.addHook('onClose', async () => {
    await aiProviderRegistry.dispose();
  });

  await fastify.register(cors, {
    origin: config.clientUrl,
    credentials: true,
  });

  const io = new SocketIOServer<ClientToServerEvents, ServerToClientEvents, DefaultEventsMap, SocketData>(
    fastify.server,
    {
      cors: {
        origin: config.clientUrl,
        credentials: true,
      },
    },
  );

  const kv = createKvStore(config.redisUrl);
  const clearedRuntimeState = await initializeRuntimeState(kv);
  if (clearedRuntimeState) {
    fastify.log.warn({ generation: RUNTIME_STATE_GENERATION }, 'Cleared incompatible Redis runtime state');
  }

  const ctx: PluginContext = { db: getDb(), kv, io, config };
  await loadPlugins(fastify, ctx);

  const wsContext = setupSocketHandlers(io, kv, config.jwtSecret, config.roomIdleTimeoutMs, config.mumbleIce);
  registerSocketIoShutdownHook(fastify, io, wsContext);
  const { sessions, turnTimer, persister } = wsContext;
  ctx.dissolveRoom = (roomCode, reason = 'host_closed') =>
    dissolveRoom(
      io,
      kv,
      roomCode,
      sessions,
      turnTimer,
      persister,
      reason,
      wsContext.voiceChannels,
      wsContext.cleanupRoomRuntime,
    );

  return { fastify, io, kv, ...wsContext };
}
