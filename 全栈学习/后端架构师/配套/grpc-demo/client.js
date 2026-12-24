const path = require('node:path');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');

const packageDefinition = protoLoader.loadSync(path.join(__dirname, 'protos/task.proto'), {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
});
const { demo } = grpc.loadPackageDefinition(packageDefinition);

const client = new demo.task.TaskService(
  'localhost:50051',
  grpc.credentials.createInsecure(),
);

// 把 callback 风格的一元调用包装成 Promise，便于 async/await
const unary = (method, request) =>
  new Promise((resolve, reject) => {
    client[method](request, (err, response) => (err ? reject(err) : resolve(response)));
  });

async function main() {
  // 1. 一元 RPC：一请求一响应
  console.log('1) getTask:', await unary('getTask', { id: 1 }));

  const created = await unary('createTask', { title: '写 gRPC demo' });
  console.log('2) createTask:', created);

  // 错误也通过 gRPC status code 传递（与 HTTP 状态码不同）
  try {
    await unary('getTask', { id: 999 });
  } catch (err) {
    console.log('   error:', grpc.status[err.code], '-', err.details);
  }

  // 2. 服务端流式 RPC：一请求，逐条接收
  console.log('3) listTasks (server streaming):');
  await new Promise((resolve, reject) => {
    const stream = client.listTasks({});
    stream.on('data', (task) => console.log('   <-', task));
    stream.on('end', resolve);
    stream.on('error', reject);
  });

  // 3. 客户端流式 RPC：连续发送多条，最后收一条汇总
  console.log('4) bulkCreate (client streaming):');
  await new Promise((resolve, reject) => {
    const stream = client.bulkCreate((err, response) => {
      if (err) return reject(err);
      console.log('   => summary:', response);
      resolve();
    });
    ['批量任务 A', '批量任务 B', '批量任务 C'].forEach((title) => {
      stream.write({ title });
      console.log('   ->', title);
    });
    stream.end();
  });

  // 4. 双向流式 RPC：边发边收
  console.log('5) syncTasks (bidirectional streaming):');
  await new Promise((resolve, reject) => {
    const stream = client.syncTasks();
    stream.on('data', (task) => console.log('   <-', task));
    stream.on('end', resolve);
    stream.on('error', reject);
    ['消息 1', '消息 2'].forEach((title) => {
      stream.write({ id: 100, title, done: false });
    });
    stream.end();
  });
}

main().catch((err) => {
  console.error('调用失败:', err);
  process.exitCode = 1;
});
