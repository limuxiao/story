# gRPC 最小 Demo（Node.js）

用 `.proto` 定义语言无关的服务契约，通过 `@grpc/proto-loader` 动态加载（无需先运行 `protoc`），在 HTTP/2 + Protobuf 上演示 gRPC 的全部四种调用模式。

## 快速运行

```bash
cd 全栈学习/grpc-demo
npm install

# 终端 1：启动服务端（0.0.0.0:50051）
npm run server

# 终端 2：运行客户端
npm run client
```

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `protos/task.proto` | proto3 契约：4 个 RPC 方法 + 消息定义，跨语言共享的唯一真相源 |
| `server.js` | 加载 proto，实现 `TaskService` 的 4 种调用模式，内存 Map 存储 |
| `client.js` | 依次演示一元、服务端流、客户端流、双向流以及 gRPC 状态码错误 |

## 四种调用模式对照

| 模式 | proto 写法 | 典型场景 |
| --- | --- | --- |
| 一元 RPC | `rpc Foo(Req) returns (Res)` | 常规 CRUD，类似 REST 但更快、契约更严格 |
| 服务端流 | `returns (stream Res)` | 实时推送、日志/行情/进度订阅 |
| 客户端流 | `rpc Foo(stream Req) returns (Res)` | 批量上报、文件上传后汇总 |
| 双向流 | `rpc Foo(stream Req) returns (stream Res)` | 实时聊天、语音/视频流、长连接双向通信 |

## 进阶：预生成静态代码（可选）

动态加载便于学习，生产项目通常用 `protoc` 预生成强类型代码（TypeScript 可用 `ts-proto` 或 `@grpc/proto-loader-gen-types`）：

```bash
# 安装 protoc 后，以 Node.js 为例生成 JS 桩代码
protoc --js_out=import_style=commonjs,binary:. --grpc_out=grpc_js:. protos/task.proto
```

配合 TLS（`grpc.ServerCredentials.createSsl` + `grpc.credentials.createSsl`）、拦截器（interceptors）、健康检查与 xDS 负载均衡，即可用于生产级微服务通信。

## 与 tRPC 的关键差别

- gRPC 的契约是 `.proto` 文件，需要代码生成或动态加载，但**天然跨语言**；tRPC 的契约是 TypeScript 类型，**零代码生成**但只适合 TS 全栈。
- gRPC 跑在 HTTP/2 上，支持原生双向流与 Protobuf 二进制压缩；tRPC 默认走 HTTP/1.1 + JSON（也可挂在 HTTP/2 适配器上）。
- 浏览器要直接调 gRPC 需通过 gRPC-Web 代理（Envoy 等）；tRPC 前端可直接调用。
