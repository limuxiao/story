const path = require('node:path');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');

// 动态加载 .proto（无需 protoc 预生成代码，适合快速上手）
const packageDefinition = protoLoader.loadSync(path.join(__dirname, 'protos/task.proto'), {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
});
const { demo } = grpc.loadPackageDefinition(packageDefinition);
const taskService = demo.task;

// 内存存储，模拟数据库
const tasks = new Map([
  [1, { id: 1, title: '学习 gRPC 基础概念', done: true }],
  [2, { id: 2, title: '编写 proto 契约', done: false }],
]);
let nextId = 3;

function createTaskFromRequest(req) {
  const task = { id: nextId++, title: req.title, done: false };
  tasks.set(task.id, task);
  return task;
}

const server = new grpc.Server();

server.addService(taskService.TaskService.service, {
  // 1. 一元 RPC
  getTask(call, callback) {
    const task = tasks.get(call.request.id);
    if (!task) {
      return callback({
        code: grpc.status.NOT_FOUND,
        details: `Task #${call.request.id} 不存在`,
      });
    }
    callback(null, task);
  },

  createTask(call, callback) {
    callback(null, createTaskFromRequest(call.request));
  },

  // 2. 服务端流式 RPC：逐条 write，最后 end
  listTasks(call) {
    for (const task of tasks.values()) {
      call.write(task);
    }
    call.end();
  },

  // 3. 客户端流式 RPC：监听 data，流结束后通过 callback 返回一条汇总
  bulkCreate(call, callback) {
    let created = 0;
    call.on('data', (req) => {
      createTaskFromRequest(req);
      created += 1;
    });
    call.on('end', () => {
      callback(null, { created });
    });
  },

  // 4. 双向流式 RPC：边收边发，各自独立关闭
  syncTasks(call) {
    call.on('data', (task) => {
      const updated = { ...task, title: `[synced] ${task.title}` };
      call.write(updated);
    });
    call.on('end', () => call.end());
  },
});

server.bindAsync('0.0.0.0:50051', grpc.ServerCredentials.createInsecure(), (err, port) => {
  if (err) {
    console.error('绑定端口失败:', err);
    return;
  }
  console.log(`gRPC server ready at 0.0.0.0:${port}`);
});
