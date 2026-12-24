# tRPC 最小全栈 Demo

一个不依赖任何代码生成（codegen）的端到端类型安全 RPC 示例：TypeScript 服务端定义 `appRouter`，客户端仅通过 `import type { AppRouter }` 就能获得完整的输入/输出类型推导与 IDE 自动补全。

## 快速运行

```bash
cd 全栈学习/trpc-demo
npm install

# 终端 1：启动服务端（http://localhost:3000/trpc）
npm run server

# 终端 2：运行客户端
npm run client
```

可选：`npm run typecheck` 检查端到端类型；`npm run dev` 以 watch 模式启动服务端。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `src/router.ts` | 定义 `Context`、日志中间件、`query` / `mutation` 过程，导出 `type AppRouter` |
| `src/server.ts` | 用独立 HTTP 适配器挂载 router，路径 `/trpc`，端口 `3000` |
| `src/client.ts` | `createTRPCClient<AppRouter>` + `httpBatchLink`，演示调用、批处理与错误 |

## 动手实验：感受端到端类型安全

1. 打开 `src/router.ts`，把 `greeting` 的返回改成数字（例如 `return 42;`）。
2. 不改动 `src/client.ts`，运行 `npm run typecheck`：客户端 `console.log('1) greeting:', hi)` 一带，类型立刻跟着变化；如果客户端访问 `hi.toUpperCase()` 就会直接报编译错误。
3. 把 `src/client.ts` 中 `trpc.user.create.mutate` 的参数改成 `{ name: 'X', age: '18' }`，编译期即报错，不需要重新生成任何 schema。
4. 把 `Promise.all` 中三个调用拆开逐个 `await`，观察服务端日志里请求合并（批处理）的变化。

## 核心原理

- **没有 IDL、没有 codegen**：`typeof appRouter` 就是 API 契约；`import type` 在编译后完全擦除，浏览器不会加载服务端代码。
- **运行时校验 + 编译期类型共用 zod**：`zod` schema 既用于编译期推导输入类型，也在服务端运行时校验请求。
- **传输层复用 HTTP**：`query` 通常走 GET，`mutation` 走 POST；`httpBatchLink` 会把同一批调用合并为一次 HTTP 请求。
- **前提与边界**：要求前后端同属 TypeScript 单仓/共享类型；跨语言（Go/Java/Python）服务不适合用 tRPC，那类场景见 `../grpc-demo/`。
