import { useEffect, useState } from 'react';

/**
 * 语音能力探测。
 *
 * 只向同源服务端请求一次 `/api/server/info`，读取 voiceEnabled（mumble + gateway + ICE 三者齐全时才为 true）。
 * 结果放在模块级缓存里，并复用同一个 in-flight Promise，多个调用点不会重复请求。
 *
 * 降级策略：返回 false、网络错误、非 2xx 或字段缺失时一律按「语音未启用」处理 —— 调用方据此不渲染语音面板，
 * 探测失败绝不能抛错或留下一个点了才报错的按钮。
 */
interface ServerInfoVoiceFlag {
  voiceEnabled?: boolean;
}

let cached: boolean | null = null;
let inflight: Promise<boolean> | null = null;

function load(): Promise<boolean> {
  if (cached !== null) return Promise.resolve(cached);
  if (!inflight) {
    inflight = fetch('/api/server/info', { cache: 'no-store' })
      .then(r => (r.ok ? (r.json() as Promise<ServerInfoVoiceFlag | null>) : null))
      .then(info => {
        const enabled = info?.voiceEnabled ?? false;
        cached = enabled;
        return enabled;
      })
      .catch(() => {
        cached = false;
        return false;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

export function useVoiceAvailable(): boolean {
  const [value, setValue] = useState(cached ?? false);

  useEffect(() => {
    if (cached !== null) {
      setValue(cached);
      return;
    }
    let active = true;
    void load().then(v => {
      if (active) setValue(v);
    });
    return () => {
      active = false;
    };
  }, []);

  return value;
}
