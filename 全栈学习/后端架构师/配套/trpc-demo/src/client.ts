import { createTRPCClient, httpBatchLink, TRPCClientError } from '@trpc/client';
import type { AppRouter } from './router.js';

// 只需 import type + AppRouter 类型，无需任何代码生成或 schema 文件
const trpc = createTRPCClient<AppRouter>({
  links: [
    httpBatchLink({
      url: 'http://localhost:3000/trpc',
    }),
  ],
});

async function main() {
  // 1. query：input 和 return 类型都来自服务端 router，写错字段在编译期就会报错
  const hi = await trpc.greeting.query({ name: 'tRPC' });
  console.log('1) greeting:', hi);

  // 2. 读取 context
  console.log('2) requestInfo:', await trpc.requestInfo.query());

  // 3. mutation：新增用户
  const created = await trpc.user.create.mutate({ name: 'Carol', age: 27 });
  console.log('3) created:', created);

  // 4. httpBatchLink：同一 tick 内的多个调用会被合并成 1 个 HTTP 请求
  const [list, alice, bob] = await Promise.all([
    trpc.user.list.query(),
    trpc.user.byId.query({ id: 1 }),
    trpc.user.byId.query({ id: 2 }),
  ]);
  console.log('4) batch -> list:', list);
  console.log('   batch -> byId(1):', alice);
  console.log('   batch -> byId(2):', bob);

  // 5. 错误处理：服务端 TRPCError 会变成客户端的 TRPCClientError
  try {
    await trpc.user.byId.query({ id: 999 });
  } catch (err) {
    if (err instanceof TRPCClientError) {
      console.log('5) error:', err.data?.code, '-', err.message);
    } else {
      throw err;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
