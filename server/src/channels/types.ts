// IM 渠道（§6.12）：每个渠道一个适配器，实现 start / stop / send / status。
// 进来的消息统一成 InboundMessage，交给 ChannelManager 按绑定找 agent 和会话；回复由同一个适配器发回去。

export type ChannelKind = "feishu" | "qq" | "onebot";

export interface InboundMessage {
  kind: ChannelKind;
  /** 渠道账号 id（channels.json 里的 accounts[].id） */
  account: string;
  chatType: "dm" | "group";
  /** 发回去用的聊天 id（适配器自己定义格式，对外不透明） */
  chatId: string;
  /** 发送者在该渠道里的唯一 id（配对、白名单按它） */
  sender: string;
  senderName?: string;
  text: string;
  images: { data: string; mimeType: string }[];
  /** 群里是否 @ 了机器人 */
  mentionedMe: boolean;
  messageId: string;
  /** 消息在对方那边发出的时间（毫秒）。晚到很久的（连接断过后补投）要告诉 agent */
  sentAt?: number;
}

export interface SendOpts {
  /** 回复哪条消息（QQ 被动回复必须带，5 分钟内有效） */
  replyTo?: string;
  /** 附一张图（JPEG） */
  image?: Buffer;
  /** 附件（send_file 发的）：图片发成图片消息，其它发成文件；渠道不支持的跳过并在 failed 里说 */
  files?: OutFile[];
}

export interface OutFile { name: string; path: string; image: boolean; size: number }

export interface ChannelStatus {
  state: "stopped" | "connecting" | "online" | "error";
  detail: string;
  since: number;
}

export interface ChannelAdapter {
  readonly kind: ChannelKind;
  readonly accountId: string;
  start(onMessage: (m: InboundMessage) => void): Promise<void>;
  stop(): Promise<void>;
  /** 返回没发出去的附件（名字 + 原因）；没有附件或都发出去了返回空 */
  send(chatId: string, text: string, opts?: SendOpts): Promise<void | { name: string; why: string }[]>;
  /**
   * 给收到的消息贴一个「正在处理」的表情（飞书的消息表情回复），返回撤掉它的函数。
   * 渠道不支持就不实现；贴失败（没开权限等）返回 null，不影响回复。
   */
  react?(messageId: string): Promise<(() => Promise<void>) | null>;
  status(): ChannelStatus;
}

export interface AccountConfig {
  id: string;
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  /** 渠道凭据：飞书 app_id/app_secret；QQ app_id/secret；OneBot url/token */
  credentials: Record<string, string>;
  /** 这个账号默认交给哪个 agent（空 = 默认 agent） */
  agent: string;
  /** 私聊策略：pairing（陌生人要配对码，主人批准）/ allowlist（只认白名单）/ open（完全开放） */
  dm_policy: "pairing" | "allowlist" | "open";
  /** 群聊策略：mention（只响应 @ 机器人）/ all / off */
  group_policy: "mention" | "all" | "off";
  /** 主人的私聊并入 agent 的 main 会话（与设备、heartbeat 共享上下文） */
  owner_main: boolean;
  /** 每天最多回复多少条（防陌生人刷额度），0 = 不限 */
  daily_limit: number;
}

/** 图片没下载下来：在正文里说一声，让她请对方重发。只发了一张图又下载失败的话，不写这句就是空消息、直接被丢掉 */
export const withLost = (text: string, lost: number) => (lost ? `${text}\n[系统：对方还发了 ${lost} 张图片没下载下来，请 ta 重发一次]`.trim() : text);

export const STATUS_INIT = (): ChannelStatus => ({ state: "stopped", detail: "", since: Date.now() / 1000 });
