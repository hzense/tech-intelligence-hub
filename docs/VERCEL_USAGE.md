# Vercel 团队用量

管理员在 `/admin/dashboard` 查看 Vercel 团队最近 30 天的用量。点击「刷新记录」读取最新一份快照，页面不会轮询或调用 Vercel CLI。「采样」只更新 Neon 数据。

数据来自 [Vercel CLI](https://vercel.com/docs/cli/usage) 的 `billing usage --since 30d --json`。面板仅关注函数活跃 CPU、CDN 请求、回源流量、函数调用、预配内存、网站传输流量。范围包括团队的其他项目，统计截止时间以柏林时间显示，超过 30 小时标记为过期。与 Neon 日流量分开统计。

- Hobby：显示六项滚动额度，达到 80% 时预警，达到 100% 时提示已达上限。
- Pro 等付费团队：读取 [CLI 付费数据格式](https://github.com/vercel/vercel/blob/1171826449869b98c484b5932583f70cace3f924/internals/cli-core/src/commands/usage/README.md) 的美元计量，套餐内和按量记录分列。只展示实际返回的监控项和抵扣前费用，不做额度预警，不将缺失项补零，不统计订阅和其他服务。这些费用不等于最终账单。CLI 未提供付费套餐名称，因此统一标为「付费团队」。必须指定 `--since 30d`，避免默认账期终点落在未来。

## 立即查看

在已登录 Vercel 的终端设置 `TEAM` 为目标团队的 URL 标识，执行以下命令。

```sh
pnpm dlx vercel@69.8.0 billing usage --scope "$TEAM" --non-interactive --since 30d --json
```

在「Vercel 用量」展开「预览团队用量」或「导入团队用量」，粘贴 JSON 并提交。请勿粘贴令牌。浏览器只提取团队、套餐、统计窗口及六项计量字段。没有配置存储时可直接预览，刷新后恢复原记录。

## 本地只读快照

本地开发服务仅读取 `HZENSE_LOCAL_STATE_DIR` 指向的私有 `.hzense-local` 目录。目录权限为 `0700`，文件权限为 `0600`。在项目根目录执行以下命令可原子替换本地快照，失败时保留旧文件。

```sh
(
  set -euo pipefail
  umask 077
  tmp=$(mktemp .hzense-local/vercel-usage.XXXXXX)
  trap 'rm -f "$tmp"' EXIT
  pnpm dlx vercel@69.8.0 billing usage --scope "$TEAM" --non-interactive --since 30d --json |
    node --input-type=module -e '
      import {readFileSync} from "node:fs";
      import {parseVercelUsage} from "./apps/web/lib/vercel-usage.ts";
      const sample = parseVercelUsage(JSON.parse(readFileSync(0, "utf8")), Date.now());
      console.log(JSON.stringify(sample));
    ' > "$tmp"
  mv "$tmp" .hzense-local/vercel-usage.json
)
```

## 生产配置

生产手动保存只需下表前三项。启用自动同步前先检查对应的配置并部署，最后在 GitHub 打开启用开关。

| 配置位置                                           | 名称                              | 用途                                                              |
| -------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------- |
| Vercel Production                                  | `HZENSE_VERCEL_TEAM_SLUG`         | 指定唯一允许写入的团队，和 CLI 的 `--scope` 一致                  |
| Vercel Production                                  | `HZENSE_NEON_USAGE_BLOB_TOKEN`    | 复用 [Neon 监控](NEON_USAGE.md) 的私有 Blob 凭据                  |
| Vercel 系统变量                                    | `VERCEL_ENV`、`VERCEL_PROJECT_ID` | 限制生产写入并按项目隔离                                          |
| GitHub Actions Variables                           | `HZENSE_VERCEL_TEAM_SLUG`         | 与生产团队一致                                                    |
| GitHub Actions Secrets                             | `HZENSE_VERCEL_USAGE_TOKEN`       | 仅 CLI 读取步骤使用。选择目标团队可用的最小权限，不交给 Web 应用  |
| GitHub Actions Secrets 及 Vercel Production Secret | `HZENSE_VERCEL_USAGE_CRON_SECRET` | 两侧配置相同的独立上传密钥，32 至 512 个不含空格的可见 ASCII 字符 |
| GitHub Actions Variables                           | `VERCEL_USAGE_MONITOR_ENABLED`    | 设为 `true` 启用同步，默认关闭                                    |

启用后在 GitHub Actions 手动运行一次 [Vercel team usage sampling](../.github/workflows/vercel-usage.yml)，核对仪表盘中的团队及截止时间。工作流仅在 `main` 运行，每日 06:17 UTC 计划采样一次，仅上传筛选后的数据到 `/api/internal/vercel-usage`。不记录原始导出。若整个任务为 skipped，先核对分支和启用开关。启用后团队标识或凭据缺失会报告配置项名称，不显示其值。关闭开关后停止后续采样，已保存快照继续保留。

手动写入要求已登录管理员从同源页面提交。服务端对两个写入口均校验团队、套餐、统计窗口、单位和数值，并按项目及团队在私有 Blob 中单独保存最新快照。遇到 409 请检查团队和截止时间，刷新后再导入较新的记录。遇到 503 请核对生产环境、项目标识和私有存储配置。缺少数据时不会补零。
