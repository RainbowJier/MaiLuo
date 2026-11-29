# MaiLuo · 五阶段工作流 JSON 数据契约

MaiLuo 以**需求**为单位驱动五阶段流水线：`discuss`（需求讨论）→ `bizFlow`（业务流程）→ `apiFlow`（接口节点流程图）→ `tasks`（拆分任务）→ `implement`（功能实现）。其中 `discuss` 为原生自由对话，其余四个阶段通过侧信道从会话 `.jsonl` 中抽取单个 ```` ```json ```` 契约块。

---

## 1. 业务流程（`bizFlow`）

```json
{
  "title": "订单支付与库存扣减流程",
  "summary": "一句话总结业务闭环目标",
  "actors": ["用户", "订单系统", "库存服务"],
  "nodes": [
    {
      "id": "start",
      "label": "提交订单",
      "type": "start",
      "actor": "用户",
      "desc": "填写订单信息并提交"
    },
    {
      "id": "check_stock",
      "label": "校验库存是否充足",
      "type": "decision",
      "actor": "库存服务",
      "desc": "不足时返回修改或取消"
    }
  ],
  "edges": [
    {
      "from": "start",
      "to": "check_stock",
      "label": "提交参数",
      "kind": "normal"
    },
    {
      "from": "check_stock",
      "to": "start",
      "label": "重新调整数量",
      "kind": "loop"
    }
  ]
}
```

- `nodes[].type`: `"start" | "step" | "decision" | "end"`
- `edges[].kind`: `"normal" | "branch" | "loop"`（`loop` 边不参与前向分层，渲染时以大曲率回环）

---

## 2. 接口节点流程图（`apiFlow`）

```json
{
  "file": "订单支付需求",
  "functions": [
    {
      "id": "order_create",
      "name": "创建订单",
      "method": "post",
      "url": "/api/order/create",
      "desc": "提交订单并扣减库存",
      "tag": ["success", "含分支·事务"],
      "front": [
        { "t": "vue", "n": "handleCreateOrder()", "s": "OrderList.vue · 145" },
        { "t": "api", "n": "createOrder(payload)", "s": "api/order.js · 28" },
        { "t": "http", "n": "POST /api/order/create", "s": "Body: JSON" }
      ],
      "params": {
        "path": [],
        "query": [],
        "body": [
          { "name": "skuId", "type": "Long", "req": true, "desc": "商品 SKU ID" }
        ]
      },
      "logic": [
        { "t": "check", "n": "校验下单参数与库存", "where": "OrderService.create() · 42", "branch": true, "tx": "begin" },
        { "t": "data", "n": "写入订单并扣减库存", "where": "OrderMapper.insert() · 88", "branch": false, "tx": "in" }
      ],
      "branchText": ["✓ 库存充足 → 落库", "✗ 库存不足 → 抛出 BizException → 400"],
      "clsCount": 3
    }
  ]
}
```

- `method`: `"get" | "post" | "put" | "delete"`
- `logic[].t`: `"check" | "logic" | "data"`
- `logic[].tx`: `"begin" | "in" | null`

---

## 3. 拆分任务（`tasks`）

```json
{
  "summary": "共拆分为 2 个可并行实现的子任务",
  "tasks": [
    {
      "id": "T1",
      "title": "实现后端下单与扣库存接口",
      "desc": "新增 OrderController / OrderService 及对应单测",
      "files": [
        "backend/src/main/java/com/example/controller/OrderController.java",
        "backend/src/main/java/com/example/service/OrderService.java"
      ],
      "deps": [],
      "apiIds": ["order_create"],
      "accept": ["参数校验失败返回 400", "库存不足时事务回滚"]
    }
  ]
}
```

- 并行任务间的 `files` 应尽量互不重叠，避免子代理并发改写冲突。

---

## 4. 功能实现汇总（`implement`）

```json
{
  "summary": "全部子任务已完成并通过单测",
  "results": [
    {
      "taskId": "T1",
      "status": "done",
      "filesChanged": ["backend/src/main/java/com/example/controller/OrderController.java"],
      "notes": "已完成接口与事务回滚逻辑，mvn test 通过"
    }
  ],
  "nextSteps": ["启动前后端联调验证下单流程"]
}
```

- `results[].status`: `"done" | "partial" | "failed"`
