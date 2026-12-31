# CoreS3 环境数据 MCP

更新服务端，再从管理界面更新设备代码。Port A 接 SCD40（GPIO2 SDA、GPIO1 SCL、0x62）。首次数据通常在第二次心跳到达。设备端约每 5 秒采样，CRC 错误或缺失时清空并在一分钟后重试。该端口须专用于此传感器。

在 Kagura 的 MCP 配置和其他支持 Streamable HTTP 的本机 Agent 中分别添加（合并现有 mcpServers）：

```json
{"mcpServers":{"environment":{"url":"http://127.0.0.1:5000/mcp/environment"}}}
```

端口随服务端调整。仅本机原生客户端，拒绝浏览器 Origin。无 SSE 长连接、无写入工具。工具 get_environment 默认参数 {}，可指定 {"device_id":"cores3","history":10}。返回 samples 按接收时间升序，received_at 为 Unix 毫秒，report_age_s 是最后上报距今秒数。每条含 co2_ppm、temperature_c、humidity_pct。随设备心跳约一分钟上报一次，交互中可能延迟。超过 150 秒拒绝作为当前数据返回。最多 64 台，每台最近 60 条，仅在内存中，重启、缺测或坏值会清空对应历史。

沿用现有设备心跳的信任边界，局域网内能提交心跳的客户端可能伪造测量。仅用于日常参考。不会自动调用模型或播报。
