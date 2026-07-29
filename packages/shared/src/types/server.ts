export interface ServerInfo {
  name: string;
  version: string;
  motd: string;
  onlinePlayers: number;
  activeRooms: number;
  uptime: number;
  /** mumble + gateway + ICE 三者是否齐全；false 时客户端不渲染语音面板 */
  voiceEnabled: boolean;
}
