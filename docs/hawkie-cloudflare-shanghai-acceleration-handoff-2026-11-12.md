# hawkie.cloud 上海节点加速执行交付

更新时间：2026-11-12 16:31（Asia/Shanghai）  
状态：按用户最终选择，生产已重新启用并保留经上海 `12000` 的 HTTPS 链路；Cloudflare 代理、登录页与 SSH 验收通过。性能结论仍以本次双地测速为限。

## 本次执行结果

### 握手问题定位

- 在香港使用现有有效通配证书，为 `sh-verify-20261112.hawkie.cloud` 建立独立 Nginx 测试入口；生产域名保持 Tunnel，先单独复现问题。
- Cloudflare 到上海 TCP 443 的连接在发送 517 字节 ClientHello 后，分别于 147 微秒、21 微秒后收到 RST。RST 的 TTL、DF、TCP 时间戳及窗口与真实连接不同；香港随后收到转发过来的 RST，SSLH 报 `getpeername:107`，连接在 Nginx 接手前中断。
- 上海未发现对应的本机 netfilter、tc 或 eBPF reset 规则。证据支持路径中存在异常连接重置，具体来源仍未确定。
- 通过 Cloudflare Origin Rule 将 HTTPS 回源目标端口改为现有 `12000` 后，隔离入口在上海、香港和本地请求中均返回正确的 `200` 正文。实际链路为：Cloudflare → 上海 `124.222.19.207:12000` → 现有 `161.248.136.186:15092` 转发 → 香港 SSLH `22` → Nginx `443`。Cloudflare 支持通过 Origin Rules 覆盖回源目标端口，见[官方说明](https://developers.cloudflare.com/rules/origin-rules/features/#destination-port)。
- 明文 HTTP 回源曾返回腾讯拦截地址 `https://dnspod.qcloud.com/static/webblock.html?d=sh-verify-20261112.hawkie.cloud`。为目标域名单独配置 Cloudflare 边缘 HTTP→HTTPS `301`，保留路径和查询参数；[Single Redirects 官方说明](https://developers.cloudflare.com/rules/url-forwarding/single-redirects/settings/)支持该配置。首次试切回滚时删除了测试规则；按用户最终选择重新上线后，此行为由正式规则提供。

### 生产试切与测速

2026-11-12 16:17:52 将两个生产 CNAME 批量更新为开启代理的 A 记录 `124.222.19.207`，配合仅匹配目标域名 HTTPS 的 Origin Rule 回源 `12000`；SPF TXT 保持原样。两个域名的 HTTPS 根地址均返回预期的 `302 /login?next=/`，登录页均为 `200`、3633 字节，SHA256 与 Tunnel 基线一致。香港源站日志记录了唯一探测请求，SSLH 同期确认 TLS 转发；Nginx 处理耗时分别约 3、4 毫秒。SSH 主链路和 `sslh`、`ssh`、`nginx` 均正常。

同一观察点对相同 `/login` 各测三次，以下为总耗时中位数：

- 上海测点，`hawkie.cloud`：Tunnel `2.650s` → 上海链路 `1.979s`，下降约 `25.3%`。
- 上海测点，`www.hawkie.cloud`：Tunnel `2.250s` → 上海链路 `2.907s`，上升约 `29.2%`。
- 香港测点，`hawkie.cloud`：Tunnel `0.232s` → 上海链路 `1.261s`，约为原来的 `5.43` 倍。
- 香港测点，`www.hawkie.cloud`：Tunnel `0.187s` → 上海链路 `1.176s`，约为原来的 `6.28` 倍。

大陆观察点结果有快有慢，香港观察点明显变慢，当前数据不足以认定整体加速。样本量小、网络路径有波动，观测到的 Cloudflare Ray 均为 AMS；结果仅代表本次两个测点。JSON 保存了切流后的 DNS、TCP、TLS、TTFB 和完整 HTML 响应计时、香港基线计时，以及上海基线总耗时中位数；其中 TLS 为客户端到 Cloudflare 的计时。未测量浏览器子资源、登录后页面或长期稳定性，不能将这些数据称为完整浏览器页面加速。

### 最终状态与清理

- 首次性能评估后，曾于 2026-11-12 16:21:40 恢复原 Tunnel 并删除测试规则。用户随后明确选择“保留已验证的上海链路”，因此于 16:30:22 重新将两个生产域名切为开启 Cloudflare 代理的 A 记录 `124.222.19.207`；API 回读通过，SPF TXT 保持原样。
- 正式 Origin Rule 仅匹配 `hawkie.cloud`、`www.hawkie.cloud` 的 HTTPS，请求回源端口为 `12000`。规则集名称为 `Hawkie Shanghai HTTPS origin`，ID 为 `f2159aadfde04ae6a2c4306815090ca9`。
- 正式 HTTP Redirect Rule 仅匹配上述两个域名的 HTTP，在 Cloudflare 边缘返回 `301` 到相同主机、路径和查询参数的 HTTPS URL。规则集名称为 `Hawkie Shanghai edge HTTPS redirect`，ID 为 `61cb9e241e9d44aca59cd54c9ec35743`。HTTP 访问比原 Tunnel 行为多一次 HTTPS 跳转。
- 重新上线后两个 HTTPS 根地址均返回原有 `302 /login?next=/`，`/login` 均为 `200`、3633 字节，SHA256 与原基线一致；HTTP 路径与参数保留验证通过。主代理于 16:30:36 完成接口回读、HTTP 验收和 SSH 检查。
- 临时测试 DNS、香港测试 vhost、临时日志及两台主机的本次抓包目录已清理；Nginx 配置检查通过，相关服务均为 active，`ssh vpshk` 正常。
- 上海运行时转发规则及持久 iptables 文件未作修改；`/etc/iptables/rules.v4` SHA256 仍为 `c53a122abcc25fe0230072beee02e1135837740424bcce1e48fdfd8115851891`。网站 HTTPS 请求使用原有 `12000` 转发，现有 80/443 转发规则仍是原交接状态。
- 当前保留上海链路是用户明确选择；此前大陆测点有快有慢、香港测点变慢的实测结论保持不变，未据此声称整体加速。

### 后续回滚方法

如需恢复原 Tunnel，应同时处理 DNS 和本次新增的两组正式规则：将 apex、`www` 恢复为开启代理的 CNAME，目标均为 `cdeb8537-a8b8-4c90-91b6-192bda614b32.cfargotunnel.com`，保留 SPF TXT；删除上述两个规则集前先检查它们仍只包含本次创建的规则，保留其他既有规则。配置完成后回读 DNS、规则集列表，分别验证两个域名的 HTTP/HTTPS 根地址为原有 `302` 登录跳转、`/login` 为 `200`，并确认 `ssh vpshk` 可用。原服务器转发及 SSLH 配置无需修改。

### 交付证据

- [试切前配置](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/configuration-before.json)与[试切成功配置](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/configuration-tested.json)：DNS 记录及本次规则的配置快照，不包含凭据。
- [首次生产试切验收](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/cutover-verification.json)与[首次回滚验收](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/tunnel-rollback-verification.json)。
- [本次重新上线前配置](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/retain-before.json)与[当前生产配置和验收](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/final-state.json)。
- [重新上线后的上海验收](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/retain-shanghai-verification.json)与[香港验收](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/retain-hk-verification.json)：HTTP/HTTPS、登录页哈希及香港源站对应日志。
- [上海测速](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/shanghai-performance.json)与[香港测速](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/hk-performance.json)。
- [上海网络诊断](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/shanghai-diagnosis.json)与[香港 TLS 诊断](../artifacts/hawkie-cloudflare-shanghai-2026-11-12/hk-diagnosis.json)。

以下保留本次开始执行前的交接材料；涉及“当前”或“后续”的叙述均指当时状态，最终结果以上文为准。

## 目标与范围

- 目标：让 `hawkie.cloud` 与 `www.hawkie.cloud` 继续使用 Cloudflare 代理，同时评估经腾讯云上海节点 `124.222.19.207` 转发到香港源站 `85.189.45.216` 的访问路径。
- 用户选择过 SSLH 复用现有转发：香港 `sslh` 监听 TCP 22，将 SSH、TLS、HTTP 分别转给本机服务。
- 不把 Cloudflare Token、SSH 私钥、网站密码或 Credential Blob 写入本文件。

## 执行前已核实状态（历史）

| 项目 | 当前状态 |
| --- | --- |
| Cloudflare Zone ID | `232e70d8929106dcc07b40651b6da1e7` |
| `hawkie.cloud` | 代理开启的 CNAME，指向 `cdeb8537-a8b8-4c90-91b6-192bda614b32.cfargotunnel.com` |
| `www.hawkie.cloud` | 代理开启的 CNAME，指向同一 Tunnel |
| Apex SPF TXT | `"v=spf1 -all"`，保留 |
| Cloudflare SSL 模式 | `Full` |
| Zone 级 Origin TLS Client Auth | `false` |
| 上海节点 SSH | `ssh vps`；原 `12000` 转发仍可用，`ssh vpshk` 已成功登录香港主机 |
| 香港主机 SSH/SSLH | `sshd` 监听 `127.0.0.1:2222`；`sslh` 监听 `0.0.0.0:22` 与 `[::]:22`；两项服务均为 active |
| 香港 Nginx | 监听 TCP 80/443，服务 active |
| 公网验收 | `https://hawkie.cloud/` 和 `https://www.hawkie.cloud/` 均返回 Cloudflare `302` 登录页跳转 |

当前两个域名仍经 Cloudflare Tunnel 到香港源站；它们没有指向上海节点的 A 记录，因此当前没有上海加速效果。

## 前次尝试与回滚（历史）

### DNS 切流尝试

曾将 apex 与 `www` 的 Tunnel CNAME 批量替换为代理开启的 A 记录 `124.222.19.207`，保留 apex SPF TXT。Cloudflare API 回读确认写入成功，但公网请求返回 `525`，随后已恢复两条 Tunnel CNAME，并再次回读确认。

### SSLH 共用转发路径

腾讯节点当时将 TCP 80/443 DNAT 到 `161.248.136.186:15092`，该路径经现有转发到香港 SSLH 的 22 端口。Cloudflare 请求出现 `525`，没有对应的香港 Nginx HTTP 访问记录。不能将此路径视为已通过公网验收。

### 香港源站直达路径探测

为排查中转问题，短时将腾讯节点的 TCP 80/443 改为直达 `85.189.45.216:80/443`，并添加了仅允许现有 Cloudflare IPv4 网段的 FORWARD 规则及回程 MASQUERADE。探测结果：

- 从腾讯节点直接连接香港源站，apex 与 `www` 的 TLS 请求均返回 Nginx `302`。
- Cloudflare 边缘请求能到达腾讯节点，并经 NAT 到达香港；抓包观察到 Cloudflare ClientHello 的 SNI 为 `www.hawkie.cloud`，香港 TCP 栈确认收到了该数据，但抓包中没有观察到源站返回 TLS ServerHello；公网仍返回 `525`。
- 同一源站的直接 TLS 请求可用，因此目前只能确认 Cloudflare 到源站的 TLS 握手异常；具体原因尚未定位。
- Cloudflare SSL 模式为 `Full`，Zone 级 Origin TLS Client Auth 为关闭状态。这些值由 Cloudflare Zone Settings 与 Origin TLS Client Auth API 只读回读；接口定义见[Zone Settings API](https://developers.cloudflare.com/api/resources/zones/subresources/settings/methods/get/)和[Origin TLS Client Auth API](https://developers.cloudflare.com/api/resources/origin_tls_client_auth/)。

直达探测完成后，已从变更前备份恢复腾讯节点运行时 iptables 规则及 `/etc/iptables/rules.v4`。当前节点回到直达探测前的快照：80/443 仍指向 `161.248.136.186:15092`，`12000` 转发保持；`netfilter-persistent` 为 active。由于 DNS 已恢复 Tunnel，网站请求不经过这些节点 80/443 规则。

## 原交接执行顺序（历史计划，实际验收范围见上文）

1. **保持当前 Tunnel DNS。** 在 TLS 握手原因定位前，不再次把生产 apex 或 `www` 指向上海节点。
2. **核对香港 TLS 终止点。** 在受控单次连接中检查 Nginx/OpenSSL 对 Cloudflare ClientHello 的处理、错误日志、SNI 选路、TLS 版本与握手返回包；同时确认直连测试与 Cloudflare 发起连接落到同一 Nginx 监听器。
3. **准备隔离验收入口。** 若需要再次验证 Cloudflare 到上海再到香港的完整链路，先用有有效证书与对应 Nginx 虚拟主机的临时测试名验证，不影响生产两个名称；验证通过后删除临时记录。
4. **确认转发拓扑。** SSLH 复用 15092 的路径此前未通过验收；直达香港 Nginx 的 NAT 路径曾完成 TCP 转发，但 TLS 仍失败。后续配置应以隔离入口的完整 HTTPS 响应为依据，不能只凭 TCP 端口可达判定成功。
5. **验收后再切生产 DNS。** 将 apex 与 `www` 代理开启的 A 记录指向 `124.222.19.207`，保留 apex SPF TXT；Cloudflare API 回读记录后，分别请求两个公网 URL。
6. **按故障标准自动回滚。** 任一域名持续返回 `525/522`、源站看不到对应 HTTP 请求，或登录页行为不符时，立即恢复原 Tunnel CNAME，并确认两个公网 URL 返回预期的 `302`。
7. **验证 SSH 与访问性能。** 切流前后均确认 `ssh vpshk` 可用；上线后从大陆与境外网络分别测量 DNS、TLS 握手、首字节及完整页面耗时。当前没有可比较的延迟基线，也没有已验证的加速数据。

## 只读检查命令

```powershell
curl.exe -sSI --max-time 20 https://hawkie.cloud/
curl.exe -sSI --max-time 20 https://www.hawkie.cloud/
ssh vpshk 'hostname; sudo -n systemctl is-active sslh ssh nginx'
ssh vps 'sudo -n iptables -t nat -S PREROUTING'
```

Cloudflare Token 当前由本机 Windows Credential Manager 的 `Codex-Hawkie-Cloudflare-DNS` 条目提供。执行者应从本机凭据库读取，不要将 Token 粘贴进文档、日志或命令输出。

## 凭据注意

本次会话中曾通过聊天提供 SSH 私钥。若尚未轮换，应尽快替换该密钥，并确认香港 SSH 登录与 `vps`/`vpshk` 别名使用的是新凭据。此处不记录私钥内容。

