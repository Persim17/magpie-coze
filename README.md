# magpie-coze

在 Magpie 里登录一次扣子中国站账号，就能使用对话模型、Seedance 视频、图片生成、语音合成和积分查询。可以继续用 Codex 作助手，只把需要的任务交给工具。多模态工具直接调用扣子项目接口或官方 CLI，无需先创建扣子 Agent。

这是独立社区插件，内置账号授权、模型对话和 8 个工具，无需另装供应商插件或配置第二个 MCP。

## 安装和升级

1. 准备支持插件工具的新版 Magpie、Git、Node.js 22.13 或更高版本，以及有可用编程项目的扣子中国站账号。安装 Node.js 后重新打开 Magpie。
2. 若已配置其他扣子供应商插件或独立 MCP，请先停用重复的供应商和工具，保留登录。全新安装可跳过这一步。
3. 在 Magpie 的插件管理中添加 GitHub 仓库 `https://github.com/Persim17/magpie-coze`，也可以运行下面的命令。

```sh
magpie plugin add github:Persim17/magpie-coze
```

4. 在供应商中选择 **magpie-coze**，按提示在扣子官网授权。供应商 ID 为 `magpie-coze`，模型路径为 `magpie-coze/<模型 ID>`。从其他 ID 升级时，请同步更新模型选择。若未迁移授权，请使用原扣子账号登录，以便继续查看该账号的本地账本。
5. 在「资料库 → MCP」确认插件工具只对需要的助手开启。通常显示为 `magpie-coze`。新建会话，要求助手「运行 check 和 credit_balance，检查连接和积分，不生成内容」。

也可以从源码安装。以下命令使用包含新版供应商实现的主分支。要固定版本，请在安装依赖前用 `git checkout` 切换到已核对的提交。请保留安装目录。

```sh
git clone https://github.com/Persim17/magpie-coze.git
cd magpie-coze
npm ci --ignore-scripts --no-audit --no-fund
magpie plugin add "$PWD"
```

## 工具和计费

| 工具 | 用途 |
| --- | --- |
| `check` | 检查登录、项目和模型目录。不会生成内容，也无法验证付费权限 |
| `credit_balance` | 查看余额与各来源的剩余积分 |
| `credit_usage` | 查询北京时间自然日消耗，含首尾日，最多 31 天 |
| `credit_history` | 查看本机当前账号的生成记录，可按任务号筛选 |
| `video_create` | 提交一次文生视频或首尾帧视频，默认 Seedance 2.0、4 秒、480p、无声，不自动换模型 |
| `video_status` | 用原任务号查询状态和实际返回的模型，成功后尝试保存 MP4 |
| `image` | 生成图片，支持参考图 |
| `speech` | 合成语音并保存 MP3 |

**生成会消耗登录账号的额度。** 建议在客户端为生成工具开启逐次确认。视频提交后按原任务号查进度。如果超时、下载失败或扣费未显示，请勿重新提交。服务运行期间自动检查视频进度，最长两小时。重启后可用原任务号继续查询。

每次通过上述工具生成图片、视频或语音时，插件会记录生成前后的积分余额。生成前连续读取失败会停止提交。任务结束时，返回的 `billing.message` 会提示助手报告本次估计消耗和剩余积分。并发消费、充值和入账延迟会影响余额差，不能确认的扣费会标注。项目日合计也可能包含其他调用。模型权限、价格和最终账单以扣子为准。

## 数据和权限

- Magpie 管理登录和续期。插件通过宿主读取该供应商的登录状态。多模态工具使用默认账号，多账号用户请先核对余额。对话依模型走原生接口或扣子编程项目通道。设置 `COZE_NATIVE_ONLY=1` 可限定原生通道。
- 对话内容、生成请求、台词和参考图地址按需提交给扣子。插件没有自建中转服务。仅向可信助手开放工具，临时下载地址和账单也可能保留在助手会话中。
- 文件保存在 `~/Downloads/Coze-Media`。沿用 `~/.local/share/magpie-coze-media/ledger` 保存本地账本，含账号摘要、任务和项目标识、余额及时间，不存提示词、登录凭证或媒体链接。不要公开登录配置、账本或下载目录。
- 其他支持 stdio 的客户端可以复用已有 Magpie 登录。需要 Git、uv、Node.js 和 npm。该入口读取 Magpie 配置目录下的 `plugin-auth.json`，可用 `MAGPIE_CONFIG_DIR` 指定可信的绝对目录。首次运行按锁文件下载依赖到 `~/.cache/magpie-coze`。同一助手只需配置一种入口。

```sh
uvx --from git+https://github.com/Persim17/magpie-coze@main magpie-coze
```

## 测试

新版 `provider/` 直接使用扣子接口和 `@coze/cli`，无需安装其他供应商插件。运行 `npm test` 执行模拟测试，无需真实凭证，也不会消耗积分。

## 许可证

项目代码和文档采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)。第 2 条规定了对 Anthropic 及其关联方的限制，以及独立用户自行选择工具的条件。第三方依赖保留各自许可。
