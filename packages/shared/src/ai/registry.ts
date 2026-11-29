import type { AiPluginDataAccess, AiPluginFairness } from './provider.js';

export interface AiProviderSummary {
  id: string;
  displayName: string;
  version: string;
  source: 'builtin' | 'community';
  usesOnnx: boolean;
  dataAccess: AiPluginDataAccess[];
  fairness: AiPluginFairness;
  capabilities: {
    minPlayers: number;
    maxPlayers: number;
    supportedHouseRules: 'all' | readonly string[];
  };
  enabled: boolean;
}

export interface AiPluginLoadFailure {
  packageDirectory: string;
  message: string;
}

export interface AiRegistrySnapshot {
  initializedAt: string;
  communityPluginsDirectory: string;
  providers: AiProviderSummary[];
  loadFailures: AiPluginLoadFailure[];
}

export class AiPluginNotFoundError extends Error {
  constructor() {
    super('AI 插件不存在');
    this.name = 'AiPluginNotFoundError';
  }
}

export class BuiltInAiPluginMutationError extends Error {
  constructor() {
    super('内置 AI 插件不能停用');
    this.name = 'BuiltInAiPluginMutationError';
  }
}
