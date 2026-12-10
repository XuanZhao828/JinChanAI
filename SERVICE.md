# JinChanAI 服务启停命令

服务单元：`jinchan-ai-dsh.service`（systemd 托管）
服务目录：`/mnt/zhaoxuan/JinChanAI`
运行身份：`root`
监听：`127.0.0.1:3082`（用户端）、`127.0.0.1:3083`（管理端）

> 现在由 systemd 管理，请优先使用 `systemctl`。
> 不要再使用 `scripts/dsh-superagent start`，否则可能与 systemd 实例重复。

## 启动

```bash
systemctl start jinchan-ai-dsh
```

首次或修改过 unit 文件后：

```bash
systemctl daemon-reload
systemctl start jinchan-ai-dsh
```

## 停止（优雅退出，最多等待 360 秒）

```bash
systemctl stop jinchan-ai-dsh
```

## 重启

```bash
systemctl restart jinchan-ai-dsh
```

## 查看状态

```bash
systemctl status jinchan-ai-dsh --no-pager
systemctl is-active jinchan-ai-dsh
systemctl is-enabled jinchan-ai-dsh
```

## 应用健康检查

```bash
cd /mnt/zhaoxuan/JinChanAI
./scripts/dsh-superagent --profile superagent status
```

退出码：

- `0`：正常运行
- `1`：未运行、重复实例或运行时异常
- `2`：某个组件报错（重启通常不能修复）
- `3`：等待 setup

## 开机自启

```bash
systemctl enable jinchan-ai-dsh     # 开启
systemctl disable jinchan-ai-dsh    # 关闭
```

## 日志

```bash
# systemd 侧日志
journalctl -u jinchan-ai-dsh -n 100 --no-pager

# DSH 启动/运行日志（最新）
cd /mnt/zhaoxuan/JinChanAI
tail -n 80 "$(ls -t .artifacts/dsh-superagent-superagent-*.log | head -1)"
```

## 当前访问链接（含认证 token）

```bash
/usr/local/sbin/jinchan-ai-url
```

## 相关文件

| 文件 | 说明 |
| --- | --- |
| `/etc/systemd/system/jinchan-ai-dsh.service` | systemd 单元 |
| `/usr/local/sbin/jinchan-ai-dsh` | 启动包装器（环境变量、日志、工作目录） |
| `/usr/local/sbin/jinchan-ai-url` | 输出当前认证访问链接 |
| `/root/.dsh` | DSH_HOME（配置、状态、凭据） |
| `/root/.dsh/jinchan-daily-report.json` | 周报插件私有配置（600） |
| `/root/.dsh/wecom-bot.json` | 企微机器人凭据（600） |
| `/root/.lark-cli-dsh-superagent/config.json` | 飞书 CLI 配置（600） |
| `.artifacts/dsh-superagent-superagent-*.log` | 最近 20 个启动日志 |

## 注意事项

- `systemctl stop` 会优雅结束进行中的任务；不要使用 `kill -9`。
- 停止后，企微/飞书机器人会离线，重新 `start` 后自动恢复连接。
- 重启后建议确认：`status=0`，且 `wecom`、`feishu` 均为 `ready`。
- 若修改了 `/etc/systemd/system/jinchan-ai-dsh.service`，先执行 `systemctl daemon-reload`。

## 可选：原 Java 项目管理服务

```bash
systemctl status jinchan.service --no-pager
systemctl restart jinchan.service
systemctl stop jinchan.service
```
