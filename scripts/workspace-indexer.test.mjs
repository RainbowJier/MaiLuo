import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { indexWorkspace, maskJavaComments, parseExistingSchema, scanApiRoutes } from '../daemon/workspace-indexer.mjs';
import { compileStageContext } from '../shared/context-compiler.mjs';
import { buildMigrationDdl } from '../src/db-design.js';

async function withTempWorkspace(files, fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mailuo-idx-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('indexWorkspace detects multi-stack monorepo frameworks, skips build dirs, and reads git HEAD', async () => {
  await withTempWorkspace({
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.git/refs/heads/main': '0123456789abcdef0123456789abcdef01234567\n',
    'package.json': JSON.stringify({ name: 'mono-root', private: true, workspaces: ['apps/*'] }),
    'apps/web/package.json': JSON.stringify({ name: 'web-next', dependencies: { next: '^15.0.0', react: '^19.0.0' } }),
    'apps/admin/package.json': JSON.stringify({ name: 'admin-vue', dependencies: { vue: '^3.5.0' } }),
    'services/nest-api/package.json': JSON.stringify({ name: 'nest-api', dependencies: { '@nestjs/core': '^10.0.0' } }),
    'services/express-gw/package.json': JSON.stringify({ name: 'express-gw', dependencies: { express: '^4.21.0' } }),
    'services/go-worker/go.mod': 'module example.com/go-worker\n\ngo 1.22\n',
    'services/py-ml/pyproject.toml': '[project]\nname = "py-ml"\ndependencies = ["fastapi"]\n',
    'services/spring-parent/pom.xml': `
      <project>
        <artifactId>spring-parent</artifactId>
        <modules>
          <module>order-service</module>
        </modules>
        <dependencies>
          <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
        </dependencies>
      </project>
    `,
    'services/spring-parent/order-service/pom.xml': `
      <project>
        <parent><artifactId>spring-parent</artifactId></parent>
        <artifactId>order-service</artifactId>
      </project>
    `,
    'services/gradle-app/settings.gradle': `include ':billing'\n`,
    'services/gradle-app/build.gradle': `plugins { id 'org.springframework.boot' version '3.3.0' }\n`,
    'services/gradle-app/billing/build.gradle': `dependencies { implementation 'org.springframework.boot:spring-boot-starter' }\n`,
    // 应被跳过的目录
    'node_modules/fake/package.json': JSON.stringify({ name: 'ignored', dependencies: { express: '1.0.0' } }),
    'dist/package.json': JSON.stringify({ name: 'ignored-dist', dependencies: { vue: '3.0.0' } })
  }, async root => {
    const idx = await indexWorkspace(root);
    assert.equal(idx.root, path.resolve(root));
    assert.equal(idx.gitHead, '0123456789abcdef0123456789abcdef01234567');
    for (const expected of ['next', 'react', 'vue', 'nestjs', 'express', 'go', 'python', 'spring-boot']) {
      assert.ok(idx.stacks.includes(expected), `expected stack ${expected} in ${idx.stacks}`);
    }
    assert.ok(idx.frontend, 'frontend path detected');
    assert.ok(idx.backend, 'backend path detected');
    assert.ok(idx.modules.some(m => m.name === 'order-service' && m.path === 'services/spring-parent/order-service'), 'Maven submodule indexed');
    assert.ok(idx.modules.some(m => m.path === 'services/gradle-app/billing'), 'Gradle submodule indexed');
    assert.ok(!idx.modules.some(m => m.name === 'ignored' || m.name === 'ignored-dist'), 'skipped dirs excluded');
    assert.ok(idx.indexedAt && !Number.isNaN(Date.parse(idx.indexedAt)));
  });
});

test('parseExistingSchema parses SQL (CREATE + Flyway ALTER), Prisma, JPA, and MyBatis-Plus', async () => {
  await withTempWorkspace({
    'db/migration/V1__init.sql': `
      -- 初始建表
      CREATE TABLE t_coupon (
        id BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
        code VARCHAR(32) NOT NULL COMMENT '券码',
        amount DECIMAL(10, 2) NOT NULL DEFAULT 0.00 COMMENT '面额',
        PRIMARY KEY (id),
        UNIQUE KEY uk_coupon_code (code)
      ) ENGINE=InnoDB COMMENT='优惠券表';
    `,
    'db/migration/V2__extend_coupon.sql': `
      ALTER TABLE t_coupon
        ADD COLUMN expired_at DATETIME NULL COMMENT '过期时间',
        ADD COLUMN status TINYINT NOT NULL DEFAULT 1 COMMENT '状态';
      CREATE INDEX idx_coupon_status ON t_coupon (status);
    `,
    'prisma/schema.prisma': `
      /// 租户工作空间
      model Workspace {
        id        Int      @id @default(autoincrement())
        slug      String   @unique @db.VarChar(64)
        title     String?  @map("display_title")
        members   Member[]

        @@map("t_workspace")
        @@index([title], map: "idx_workspace_title")
      }

      model Member {
        workspaceId Int    @map("workspace_id")
        userId      Int    @map("user_id")
        workspace   Workspace @relation(fields: [workspaceId], references: [id])

        @@id([workspaceId, userId])
        @@map("t_workspace_member")
      }
    `,
    'src/main/java/com/demo/Product.java': `
      package com.demo;
      import jakarta.persistence.*;
      import java.math.BigDecimal;
      import java.util.List;

      /** 商品实体 */
      @Entity
      @Table(name = "t_product", indexes = {
        @Index(name = "idx_prod_sku", columnList = "sku_code", unique = true)
      })
      public class Product {
        @Id
        @GeneratedValue(strategy = GenerationType.IDENTITY)
        private Long id;

        @Column(name = "sku_code", length = 64, nullable = false, unique = true)
        private String skuCode;

        @Column(nullable = false, precision = 12, scale = 2)
        private BigDecimal salePrice;

        @ManyToOne
        @JoinColumn(name = "category_id", nullable = false)
        private Category category;

        @Transient
        private String tempLabel;

        @OneToMany(mappedBy = "product")
        private List<Object> items;

        public String helper() {
          String localVar = "must not be parsed as column";
          return localVar;
        }
      }
    `,
    'src/main/java/com/demo/BaseAudit.java': `
      package com.demo;
      import java.time.LocalDateTime;
      public abstract class BaseAudit {
        private LocalDateTime createdAt;
      }
    `,
    'src/main/java/com/demo/AuditLog.java': `
      package com.demo;
      import com.baomidou.mybatisplus.annotation.*;

      @TableName("t_audit_log")
      public class AuditLog extends BaseAudit {
        public static final int TYPE_CREATE = 1;

        @TableId(type = IdType.AUTO)
        private Long id;

        @TableField("biz_action")
        private String action;

        @TableField(exist = false)
        private String ignoredDisplay;
      }
    `
  }, async root => {
    const schema = await parseExistingSchema(root);
    assert.equal(schema.sourcesCount, 5);
    const byName = name => schema.tables.find(t => t.name === name);

    // 1. SQL + Flyway ALTER
    const coupon = byName('t_coupon');
    assert.ok(coupon, 't_coupon parsed');
    assert.equal(coupon.comment, '优惠券表');
    assert.deepEqual(coupon.fields.map(f => f.name), ['id', 'code', 'amount', 'expired_at', 'status']);
    assert.equal(coupon.fields[0].pk, true);
    assert.equal(coupon.fields[0].nullable, false);
    assert.equal(coupon.fields[3].nullable, true);
    assert.equal(coupon.fields[4].nullable, false);
    assert.ok(coupon.indexes.some(ix => ix.name === 'uk_coupon_code' && ix.unique));
    assert.ok(coupon.indexes.some(ix => ix.name === 'idx_coupon_status' && !ix.unique));
    assert.equal(coupon.sourceFiles.length, 2);

    // 2. Prisma
    const ws = byName('t_workspace');
    assert.ok(ws, 'Prisma t_workspace parsed');
    assert.equal(ws.comment, '租户工作空间');
    assert.deepEqual(ws.fields.map(f => f.name), ['id', 'slug', 'display_title']);
    assert.equal(ws.fields[0].pk, true);
    assert.equal(ws.fields[1].type, 'VARCHAR(64)');
    assert.equal(ws.fields[2].nullable, true);
    assert.ok(ws.indexes.some(ix => ix.name === 'idx_workspace_title' && ix.columns[0] === 'display_title'));

    const member = byName('t_workspace_member');
    assert.ok(member, 'Prisma composite PK model parsed');
    assert.deepEqual(member.fields.filter(f => f.pk).map(f => f.name), ['workspace_id', 'user_id']);
    assert.equal(member.fields.length, 2, 'relation navigation property skipped');

    // 3. Java JPA
    const prod = byName('t_product');
    assert.ok(prod, 'JPA t_product parsed');
    assert.deepEqual(prod.fields.map(f => f.name), ['id', 'sku_code', 'sale_price', 'category_id']);
    assert.equal(prod.fields[0].pk, true);
    assert.equal(prod.fields[1].type, 'VARCHAR(64)');
    assert.equal(prod.fields[1].nullable, false);
    assert.equal(prod.fields[2].type, 'DECIMAL(12,2)');
    assert.equal(prod.fields[3].nullable, false);
    assert.ok(!prod.fields.some(f => f.name === 'temp_label' || f.name === 'items' || f.name === 'local_var'));
    assert.ok(prod.indexes.some(ix => ix.name === 'idx_prod_sku' && ix.unique));

    // 4. Java MyBatis-Plus + BaseAudit inheritance
    const audit = byName('t_audit_log');
    assert.ok(audit, 'MyBatis-Plus t_audit_log parsed');
    assert.deepEqual(audit.fields.map(f => f.name), ['id', 'biz_action', 'created_at']);
    assert.equal(audit.fields[0].pk, true);
    assert.ok(!audit.fields.some(f => f.name === 'ignored_display' || f.name === 'type_create'));
  });
});

test('scanApiRoutes detects Spring, Express, NestJS, and FastAPI routes without frontend false positives', async () => {
  await withTempWorkspace({
    'backend/OrderController.java': `
      @RestController
      @RequestMapping("/api/v1/orders")
      public class OrderController {
        @GetMapping
        @PreAuthorize("hasRole('USER')")
        public List<Order> list() { return List.of(); }

        @PostMapping("/submit")
        public Order submit() { return null; }

        @DeleteMapping("/{id}")
        public void remove() {}
      }
    `,
    'node/server.js': `
      import express from 'express';
      const app = express();
      const router = express.Router();
      app.get('/health', (req, res) => res.send('ok'));
      router.post('/webhooks/pay', (req, res) => res.json({}));
    `,
    'frontend/api.js': `
      import request from './request';
      export const fetchOrders = (params) => request.get('/api/v1/orders', { params });
    `,
    'py/orders.py': `
      from fastapi import APIRouter
      router = APIRouter(prefix="/api/py/orders")

      @router.get("/{order_id}")
      async def get_order(order_id: int):
          return {"id": order_id}

      @router.post("/")
      def create_order():
          return {}
    `
  }, async root => {
    const routes = await scanApiRoutes(root);
    assert.ok(routes.some(r => r.framework === 'spring' && r.method === 'GET' && r.path === '/api/v1/orders' && r.handler === 'OrderController.list'));
    assert.ok(routes.some(r => r.framework === 'spring' && r.method === 'POST' && r.path === '/api/v1/orders/submit' && r.handler === 'OrderController.submit'));
    assert.ok(routes.some(r => r.framework === 'spring' && r.method === 'DELETE' && r.path === '/api/v1/orders/{id}'));
    assert.ok(routes.some(r => r.framework === 'express' && r.method === 'GET' && r.path === '/health'));
    assert.ok(routes.some(r => r.framework === 'express' && r.method === 'POST' && r.path === '/webhooks/pay'));
    assert.ok(routes.some(r => r.framework === 'fastapi' && r.method === 'GET' && r.path === '/api/py/orders/{order_id}' && r.handler === 'get_order'));
    assert.ok(routes.some(r => r.framework === 'fastapi' && r.method === 'POST' && r.path === '/api/py/orders' && r.handler === 'create_order'));
    assert.ok(!routes.some(r => r.file.includes('frontend/api.js')), 'frontend axios/request calls are not misidentified as Express routes');
  });
});

test('indexWorkspace accurately indexes real D:/Projects/MaiLuo/vue-spring-demo repository', async () => {
  const demoRoot = 'D:/Projects/MaiLuo/vue-spring-demo';
  const idx = await indexWorkspace(demoRoot);

  // 技术栈与前后端目录
  assert.ok(idx.stacks.includes('spring-boot'), `expected spring-boot in ${idx.stacks}`);
  assert.ok(idx.stacks.includes('vue'), `expected vue in ${idx.stacks}`);
  assert.equal(idx.frontend, 'frontend');
  assert.equal(idx.backend, 'backend');
  assert.ok(idx.modules.some(m => m.name === 'admin-backend' && m.buildTool === 'maven'));
  assert.ok(idx.modules.some(m => m.name === 'admin-frontend' && m.buildTool === 'npm'));

  // 现有库表（sys_role + sys_user，合并 SQL 与 MyBatis-Plus 实体）
  const tableNames = idx.existingSchema.tables.map(t => t.name).sort();
  assert.deepEqual(tableNames, ['sys_role', 'sys_user']);
  assert.ok(idx.existingSchema.sourcesCount >= 4);

  const sysUser = idx.existingSchema.tables.find(t => t.name === 'sys_user');
  assert.equal(sysUser.comment, '用户表');
  assert.equal(sysUser.fields.find(f => f.name === 'id')?.pk, true);
  assert.equal(sysUser.fields.find(f => f.name === 'username')?.nullable, false);
  assert.equal(sysUser.fields.find(f => f.name === 'role_id')?.type, 'BIGINT');
  assert.ok(sysUser.indexes.some(ix => ix.name === 'uk_username' && ix.unique));
  assert.ok(sysUser.indexes.some(ix => ix.name === 'idx_user_role_id' && !ix.unique));
  assert.ok(sysUser.sourceFiles.some(s => s.endsWith('schema-mysql.sql')));
  assert.ok(sysUser.sourceFiles.some(s => s.endsWith('User.java')));

  const sysRole = idx.existingSchema.tables.find(t => t.name === 'sys_role');
  assert.equal(sysRole.comment, '角色表');
  assert.ok(sysRole.indexes.some(ix => ix.name === 'uk_role_code' && ix.unique));

  // Spring API 路由
  assert.ok(idx.apiRoutes.length >= 10);
  assert.ok(idx.apiRoutes.some(r => r.method === 'POST' && r.path === '/api/auth/login'));
  assert.ok(idx.apiRoutes.some(r => r.method === 'GET' && r.path === '/api/users'));
  assert.ok(idx.apiRoutes.some(r => r.method === 'PUT' && r.path === '/api/users/{id}/status'));
  assert.ok(idx.apiRoutes.some(r => r.method === 'GET' && r.path === '/api/roles/all'));
  assert.ok(idx.apiRoutes.some(r => r.method === 'GET' && r.path === '/api/dashboard/stats'));

  // 端到端联动：使用 existingSchema 作为基线生成增量迁移脚本
  const nextContract = {
    dialect: 'mysql',
    summary: '用户增加头像并新增操作日志表',
    tables: [
      {
        id: 'sys_user',
        name: 'sys_user',
        comment: '用户表',
        status: 'modified',
        fields: [
          ...sysUser.fields.map(f => ({ ...f, default: f.default ?? '', unique: !!f.unique, autoIncrement: !!f.autoIncrement, comment: f.comment || '' })),
          { name: 'avatar_url', type: 'VARCHAR(255)', nullable: true, default: '', pk: false, autoIncrement: false, unique: false, comment: '头像地址' }
        ],
        indexes: sysUser.indexes
      },
      {
        id: 'sys_audit_log',
        name: 'sys_audit_log',
        comment: '操作日志表',
        status: 'new',
        fields: [
          { name: 'id', type: 'BIGINT', nullable: false, default: '', pk: true, autoIncrement: true, unique: false, comment: '主键' },
          { name: 'operator_id', type: 'BIGINT', nullable: false, default: '', pk: false, autoIncrement: false, unique: false, comment: '操作人' }
        ],
        indexes: [{ name: 'idx_audit_operator', columns: ['operator_id'], unique: false }]
      }
    ],
    relations: [
      { id: 'r_audit_user', from: { table: 'sys_audit_log', columns: ['operator_id'] }, to: { table: 'sys_user', columns: ['id'] }, cardinality: 'N:1', kind: 'direct', onDelete: 'restrict', desc: '' }
    ]
  };
  const mig = buildMigrationDdl(idx.existingSchema, nextContract, 'mysql');
  assert.ok(mig.includes("ALTER TABLE `sys_user` ADD COLUMN `avatar_url` VARCHAR(255) NULL COMMENT '头像地址';"));
  assert.ok(mig.includes('CREATE TABLE `sys_audit_log` ('));
  assert.ok(!/DROP TABLE/i.test(mig), 'baseline tables not in feature contract are never dropped');
  assert.ok(!/FOREIGN\s+KEY/i.test(mig));
});

test('workspace-indexer: masks Java comments containing "class", rejects .git/HEAD traversal, and propagates sources into compileStageContext', async () => {
  const masked = maskJavaComments(
    '/** Docs talking about class FakeOrder */\n// another class Bogus\nString s = "// keep literal class Foo";\npublic class RealOrder {}'
  );
  assert.equal(/\bFakeOrder\b/.test(masked), false);
  assert.equal(/\bBogus\b/.test(masked), false);
  assert.ok(masked.includes('"// keep literal class Foo"'));
  assert.ok(masked.includes('public class RealOrder'));

  await withTempWorkspace({
    '.git/HEAD': 'ref: refs/heads/../../../outside-secret\n',
    'package.json': JSON.stringify({ name: 'sec-test' }),
    'src/main/java/com/demo/InvoiceEntity.java': `
      package com.demo;
      import jakarta.persistence.*;

      /**
       * Represents an invoice. Note: class Phantom must not hijack entity parsing.
       */
      @Entity
      @Table(name = "t_invoice")
      public class InvoiceEntity {
        @Id
        private Long id;

        @Column(name = "invoice_no", nullable = false)
        private String invoiceNo;
      }
    `,
    'src/main/java/com/demo/InvoiceController.java': `
      package com.demo;
      import org.springframework.web.bind.annotation.*;

      /**
       * API docs referencing class FakeCtrl should not break handler naming.
       */
      @RestController
      @RequestMapping("/api/invoices")
      public class InvoiceController {
        @GetMapping("/{id}")
        public Object getById() { return null; }
      }
    `
  }, async root => {
    const idx = await indexWorkspace(root);
    assert.equal(idx.gitHead, null, 'path traversal in .git/HEAD must be rejected as null');

    const invoice = idx.existingSchema.tables.find(t => t.name === 't_invoice');
    assert.ok(invoice, 't_invoice must be parsed despite "class" in Javadoc');
    assert.match(invoice.comment, /class Phantom/);
    assert.deepEqual(invoice.fields.map(f => f.name), ['id', 'invoice_no']);
    assert.ok(Array.isArray(idx.existingSchema.sources));
    assert.deepEqual(idx.existingSchema.sources, ['src/main/java/com/demo/InvoiceEntity.java']);

    const route = idx.apiRoutes.find(r => r.path === '/api/invoices/{id}');
    assert.ok(route, 'Spring route must be detected despite "class" in Javadoc');
    assert.equal(route.handler, 'InvoiceController.getById');

    const compiled = compileStageContext({
      stage: 'dbDesign',
      requirementName: 'Invoice Extension',
      existingSchema: idx.existingSchema,
    });
    assert.ok(compiled.userPrompt.includes('src/main/java/com/demo/InvoiceEntity.java'));
  });
});


test('workspace-indexer: resolves git HEAD through a worktree commondir and rejects hostile gitdir/commondir pointers', async () => {
  const mkd = (p) => mkdtemp(path.join(os.tmpdir(), p));
  const mainDir = await mkd('mailuo-wt-main-');
  const wtDir = await mkd('mailuo-wt-work-');
  const wt2Dir = await mkd('mailuo-wt-evilptr-');
  const evilDir = await mkd('mailuo-wt-evil-');
  const mainSha = 'a'.repeat(40);
  const evilSha = 'b'.repeat(40);
  try {
    // 主仓库 .git + refs
    await mkdir(path.join(mainDir, '.git', 'refs', 'heads'), { recursive: true });
    await writeFile(path.join(mainDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await writeFile(path.join(mainDir, '.git', 'refs', 'heads', 'main'), `${mainSha}\n`, 'utf8');
    // worktree 管理目录（commondir 指回主仓库 .git）
    const adminDir = path.join(mainDir, '.git', 'worktrees', 'wt1');
    await mkdir(adminDir, { recursive: true });
    await writeFile(path.join(adminDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await writeFile(path.join(adminDir, 'commondir'), '../..\n', 'utf8');
    // 被索引的 worktree 检出目录（.git 为文件）
    await writeFile(path.join(wtDir, '.git'), `gitdir: ${adminDir}\n`, 'utf8');
    await writeFile(path.join(wtDir, 'package.json'), JSON.stringify({ name: 'wt-repo' }), 'utf8');

    const idx = await indexWorkspace(wtDir);
    assert.equal(idx.gitHead, mainSha, 'worktree HEAD must resolve through commondir to the main repo ref');

    // 恶意 gitdir：指向非 worktree 管理结构的外部 .git（必须拒绝，不读其 HEAD）
    await mkdir(path.join(evilDir, '.git', 'refs', 'heads'), { recursive: true });
    await writeFile(path.join(evilDir, '.git', 'HEAD'), 'ref: refs/heads/evil\n', 'utf8');
    await writeFile(path.join(evilDir, '.git', 'refs', 'heads', 'evil'), `${evilSha}\n`, 'utf8');
    // commondir 场景需要 refs/heads/main：adminDir/HEAD 指向 main，
    // 若祖先守卫缺失，refBaseDir 会落到 evilDir/.git 并读到 evilSha（而不是 null）
    await writeFile(path.join(evilDir, '.git', 'refs', 'heads', 'main'), `${evilSha}\n`, 'utf8');
    await writeFile(path.join(wt2Dir, '.git'), `gitdir: ${path.join(evilDir, '.git')}\n`, 'utf8');
    await writeFile(path.join(wt2Dir, 'package.json'), JSON.stringify({ name: 'wt2-repo' }), 'utf8');
    const idx2 = await indexWorkspace(wt2Dir);
    assert.equal(idx2.gitHead, null, 'gitdir escaping to a non-worktree .git must be rejected');

    // 恶意 commondir：指向外部 .git（基名合法但不是包含 gitDir 的祖先）必须被拒绝。
    // 区分度：守卫缺失时 resolveGitHead 会返回 evilSha；守卫生效时回退 adminDir（无 refs）→ null。
    await writeFile(path.join(adminDir, 'commondir'), `${path.join(evilDir, '.git')}\n`, 'utf8');
    const idx3 = await indexWorkspace(wtDir);
    assert.notEqual(idx3.gitHead, evilSha, 'commondir must never resolve refs from an unrelated .git');
    assert.equal(idx3.gitHead, null, 'commondir escaping to an unrelated .git must be rejected');
  } finally {
    for (const d of [mainDir, wtDir, wt2Dir, evilDir]) {
      await rm(d, { recursive: true, force: true });
    }
  }
});

test('workspace-indexer: parseExistingSchema extracts MySQL prefix-length composite indexes', async () => {
  await withTempWorkspace({
    'db/migration/V1__order.sql': `
      CREATE TABLE t_order (
        id BIGINT NOT NULL AUTO_INCREMENT,
        name VARCHAR(128) NOT NULL,
        status TINYINT NOT NULL DEFAULT 1,
        PRIMARY KEY (id),
        KEY idx_name_status (name(64), status),
        UNIQUE KEY uk_name (name)
      ) ENGINE=InnoDB;
    `
  }, async root => {
    const schema = await parseExistingSchema(root);
    const t = schema.tables.find(tb => tb.name === 't_order');
    assert.ok(t, 't_order must be parsed');
    const idx = t.indexes.find(i => i.name === 'idx_name_status');
    assert.ok(idx, 'composite index with prefix-length column must be captured');
    assert.deepEqual(idx.columns, ['name', 'status'], 'prefix length must be stripped from column names');
    assert.equal(idx.unique, false);
    const uk = t.indexes.find(i => i.name === 'uk_name');
    assert.ok(uk, 'unique key must be captured');
    assert.equal(uk.unique, true);
    assert.deepEqual(uk.columns, ['name']);
  });
});

test('workspace-indexer: rejects Maven <module> declarations escaping the workspace root', async () => {
  // 逃逸模块必须在磁盘上真实存在，守卫（relCheck / realpath 包含检查）才是唯一拦截线
  const outsideName = `outside-evil-${process.pid}-${Date.now()}`;
  await withTempWorkspace({
    'pom.xml': `
      <project>
        <artifactId>root-app</artifactId>
        <modules>
          <module>api</module>
          <module>../${outsideName}</module>
        </modules>
      </project>
    `,
    'api/pom.xml': `
      <project>
        <artifactId>api-module</artifactId>
      </project>
    `
  }, async root => {
    // 在 root 的父目录（即 os.tmpdir()）创建逃逸目标，用随机名避免并行测试冲突
    const outsideDir = path.join(path.dirname(root), outsideName);
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, 'pom.xml'), '<project><artifactId>outside-evil-app</artifactId></project>', 'utf8');
    try {
      const idx = await indexWorkspace(root);
      const mavenNames = idx.modules.filter(m => m.buildTool === 'maven').map(m => m.name).sort();
      assert.deepEqual(mavenNames, ['api-module', 'root-app']);
      const outside = idx.modules.find(m => m.path.includes(outsideName) || m.name === 'outside-evil-app');
      assert.equal(outside, undefined, 'module escaping root must never be inspected even when it exists on disk');
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});
