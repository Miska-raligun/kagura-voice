export const SILENT_RE = /^\s*(HEARTBEAT_OK|NO_REPLY)\s*[。.!！]?\s*$/i;

/** Only explicit MCP metadata from the waking server can supply a reply. */
export class WakeRun {
  readonly calls: {tool:string; status:string}[] = [];
  private candidate = "";
  replySource = "silent";
  silentReason = "";
  readonly server: string;
  readonly eventId?: string;

  constructor(server: string, eventId?: string) {
    this.server = server;
    this.eventId = eventId;
  }

  begin(server: string, tool: string) {
    const call = {tool: server + "." + tool, status:"pending"};
    this.calls.push(call);
    return (result?: any) => {
      if (!result || result.isError) { call.status = "error"; return; }
      call.status = "ok";
      const reply = result._meta?.["kagura.dev/wakeReply"];
      if (!reply || server !== this.server) return;
      if (!this.eventId || reply.id !== this.eventId) { call.status = "unmatched"; return; }
      const text = reply.text;
      if (typeof text !== "string" || !text.trim() || /\p{Cc}/u.test(text) ||
          [...text].length > 1000 || SILENT_RE.test(text)) { call.status = "invalid"; return; }
      call.status = "candidate";
      this.candidate ||= text.trim();
    };
  }

  choose(raw: string, blocked = false) {
    const marker = SILENT_RE.exec(raw)?.[1];
    this.silentReason = blocked ? "blocked" : marker?.toUpperCase() || (!raw ? "empty" : !raw.trim() ? "whitespace" : "");
    const model = this.silentReason ? "" : raw.trim();
    const reply = blocked ? "" : model || this.candidate;
    this.replySource = model ? "model" : reply ? "tool" : "silent";
    return reply;
  }
}
