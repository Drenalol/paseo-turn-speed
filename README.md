# 速度监视（turn-speed）

Paseo 插件，在每个代理输入区显示实时令牌解码速度，并提供完整的回合统计弹窗。界面默认简体中文，也可以在插件设置中切换 English。

## 功能

- 实时、解码窗口和整回合三种速率口径。
- 首字延迟（TTFT）、提示词处理速度（测试版）和缓存加载速度。
- 输入/输出令牌、缓存命中率、上下文占用、步骤数和工具耗时。
- 用户等待与子代理委派单独计时；Paseo 原生子代理显示团队速率。
- 服务商没有用量事件时，根据流式字符估算并按模型自动校准。
- 诊断模式显示原始用量载荷、计数基线和异常原因，可导出跟踪数据。

## 安装

从 GitHub 安装：

```bash
paseo plugin add github:Drenalol/paseo-turn-speed
```

从 npm 安装：

```bash
paseo plugin add npm:paseo-turn-speed
```

开发目录中可运行：

```bash
npm install
npm run typecheck
paseo plugin install "$(pwd)"
paseo plugin reload turn-speed
```

## 设置

打开 Paseo 的“设置 → 插件 → 速度监视”：

- 界面语言：简体中文（默认）或 English。
- 胶囊按钮：选择速率依据、令牌格式、空闲代理是否显示以及是否显示缓存命中率。
- 实时估算：调整平滑窗口或手动设置每令牌字符数。
- 准确性保护：拒绝明显不合理的解码速率。
- 提示词缓存：选择自动、OpenAI 风格或 Anthropic 风格的缓存计数。
- 提示词处理速度：可选测试功能，托管服务商上的结果是下限。
- 诊断：查看并导出服务商用量载荷。

## 精确令牌数

插件优先读取 Paseo 提供的服务商用量。对于 OpenCode 或本地 MLX 模型，请在 provider 配置中启用 options.includeUsage: true：

```json
{
  "provider": {
    "mlx": {
      "options": { "includeUsage": true }
    }
  }
}
```

未启用时插件仍会工作，但数字会以 ≈ 标记为估算值。

## 数据与权限

插件只读取 Paseo 提供的代理时间线事件、代理快照和用量计数。它不会把提示词、工具结果或其他内容发送到外部服务，不会在运行时下载或安装软件，也不需要额外账号或令牌。

## 要求

- Paseo 0.21.0 或更高版本（守护进程和应用都需要满足）。
- Node.js 与 npm 仅用于从源码安装依赖或本地开发。

## 开发检查

```bash
npm run verify
```

verify 会执行类型检查、测试和客户端包审计。
