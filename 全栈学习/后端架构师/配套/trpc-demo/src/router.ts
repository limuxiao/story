import { initTRPC, TRPCError } from '@trpc/server';
import { z } from 'zod';

/** 每个请求都会注入的上下文（这里放一个请求 ID，真实项目可放 DB / 登录用户） */
export type Context = {
  requestId: string;
};

const t = initTRPC.context<Context>().create();

/** 中间件：记录每次调用的过程和耗时 */
const logged = t.middleware(async ({ path, type, next, ctx }) => {
  const start = Date.now();
  const result = await next();
  console.log(`[tRPC] ${ctx.requestId} ${type} ${path} ${Date.now() - start}ms`);
  return result;
});

const publicProcedure = t.procedure.use(logged);

// 用内存 Map 模拟数据库，重启服务后数据清空
type User = { id: number; name: string; age: number };
const users = new Map<number, User>([
  [1, { id: 1, name: 'Alice', age: 24 }],
  [2, { id: 2, name: 'Bob', age: 31 }],
]);
let nextId = 3;

export const appRouter = t.router({
  /** query：只读查询，客户端会自动推导返回类型 */
  greeting: publicProcedure
    .input(z.object({ name: z.string().min(1, '名字不能为空') }))
    .query(({ input }) => `Hello, ${input.name}!`),

  /** 展示如何在 procedure 中使用 context */
  requestInfo: publicProcedure.query(({ ctx }) => ({
    requestId: ctx.requestId,
    serverTime: new Date().toISOString(),
  })),

  /** 用嵌套 router 组织业务模块 */
  user: t.router({
    list: publicProcedure.query(() => Array.from(users.values())),

    byId: publicProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .query(({ input }): User => {
        const user = users.get(input.id);
        if (!user) {
          // 抛 TRPCError 会被序列化成标准 tRPC 错误，客户端能拿到 code/message
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: `User #${input.id} 不存在`,
          });
        }
        return user;
      }),

    /** mutation：写操作，zod 在运行时校验输入 */
    create: publicProcedure
      .input(
        z.object({
          name: z.string().min(1),
          age: z.number().int().min(0).max(150),
        }),
      )
      .mutation(({ input }) => {
        const user: User = { id: nextId++, ...input };
        users.set(user.id, user);
        return user;
      }),
  }),
});

/**
 * 关键一步：只导出「类型」给前端。
 * 前端 `import type { AppRouter }` 在编译后被完全擦除，
 * 不会把任何服务端代码打包进浏览器，却获得完整端到端类型推导。
 */
export type AppRouter = typeof appRouter;
