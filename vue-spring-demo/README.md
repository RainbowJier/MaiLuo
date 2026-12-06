# vue-spring-demo

Vue 3 + Spring Boot 前后端分离的后台管理系统，一个克隆下来就能跑的最小起手模板。

后端一条命令启动即自动建表、灌入种子数据（默认 H2 内存库，零安装）；前端 `npm run dev` 即可登录使用。

## 技术栈

| 层 | 选型 |
|---|---|
| 前端 | Vue 3.5（`<script setup>`，JavaScript）· Vite 8 · Vue Router 5 · Pinia 4 · Element Plus 2.14 · Axios |
| 后端 | Spring Boot 4.1.3 · Java 17 · Maven |
| 持久层 | MyBatis-Plus 3.5.19（`mybatis-plus-spring-boot4-starter`），无需手写 XML |
| 鉴权 | Spring Security 7 + JWT（`spring-boot-starter-oauth2-resource-server`，HS256，不依赖第三方 JWT 库） |
| 数据库 | 默认 **H2 内存库（MySQL 兼容模式）**；可选切换 MySQL 8 |

## 功能

- **登录鉴权**：JWT 登录，路由守卫 + Axios 拦截器统一处理未登录 / 令牌过期
- **主框架**：可折叠侧边菜单、顶部面包屑、退出登录
- **首页看板**：用户总数 / 启用用户 / 角色数量、最近新增用户
- **用户管理**：分页、关键字 / 状态筛选、新增、编辑、删除、启用停用、重置密码
- **角色管理**：增删改查、启用停用，作为用户表单的角色下拉

## 目录结构

```
vue-spring-demo/
├── README.md
├── docker-compose.yml            # 可选：本地 MySQL 8.4
├── backend/
│   ├── pom.xml
│   └── src/
│       ├── main/java/com/example/admin/
│       │   ├── AdminApplication.java
│       │   ├── common/           # Result / PageResult / BusinessException / 全局异常处理 / 实体基类
│       │   ├── config/           # SecurityConfig、JWT 配置、MyBatis-Plus 配置
│       │   ├── security/         # JwtService（签发）、LoginUser（当前登录用户）
│       │   └── module/           # auth / user / role / dashboard
│       ├── main/resources/
│       │   ├── application.yml       # 默认：H2 + 8081
│       │   ├── application-mysql.yml # mysql profile
│       │   └── db/                   # schema-h2.sql / schema-mysql.sql / data.sql
│       └── test/java/           # MockMvc + H2 的接口集成测试
└── frontend/
    ├── vite.config.js            # /api 代理到后端
    └── src/
        ├── api/                  # 接口封装
        ├── layout/               # 侧栏 / 顶栏 / 整体框架
        ├── router/               # 路由 + 登录守卫
        ├── stores/               # Pinia：token、用户信息
        ├── utils/                # Axios 封装、token 存取
        └── views/                # login / dashboard / system/user / system/role / error
```

## 快速开始

环境要求：**JDK 17+、Maven 3.6+、Node.js `^20.19.0 || >=22.12.0`**（Vite 8 的要求）。

### 1. 启动后端（端口 8081）

```bash
cd backend
mvn spring-boot:run
```

首次启动会下载依赖并自动建表、写入种子数据。看到 `Tomcat started on port 8081` 即成功。

### 2. 启动前端（端口 5173）

```bash
cd frontend
npm install
npm run dev
```

浏览器打开 <http://localhost:5173>。

### 3. 默认账号

| 账号 | 密码 | 角色 |
|---|---|---|
| `admin` | `admin123` | 超级管理员 |

种子数据共 3 个角色（`admin` / `operator` / `viewer`）和 12 个用户，**所有种子用户的密码都是 `admin123`**。

> 后端固定使用 8081 而不是 8080（本机 8080 常被别的程序占用）。如需修改，请同步修改 `frontend/vite.config.js` 里 `/api` 代理的 `target`。

### 打包

```bash
# 后端：生成 backend/target/admin-backend-1.0.0.jar
cd backend && mvn clean package
java -jar target/admin-backend-1.0.0.jar

# 前端：生成 frontend/dist/
cd frontend && npm run build
```

部署时把 `frontend/dist` 交给 Nginx 等静态服务器，并把 `/api/` 反向代理到后端（与开发期 Vite 代理的行为一致），同时把未知路径回退到 `index.html` 以支持前端路由刷新。

## 数据库

### 默认：H2 内存库

- 零安装，**每次重启数据都会重置**为种子数据
- JDBC URL：`jdbc:h2:mem:admin_demo;MODE=MySQL;DATABASE_TO_LOWER=TRUE;CASE_INSENSITIVE_IDENTIFIERS=TRUE;DB_CLOSE_DELAY=-1`
- 控制台：<http://localhost:8081/h2-console>（连接时把上面的完整 JDBC URL 粘进去，用户名 `sa`，密码留空）。开发期也可以直接开 <http://localhost:5173/h2-console>（Vite 已配置转发）。控制台本身没有登录密码，靠 Spring Security 的「仅本机回环地址可访问」保护，**不要用反向代理把它暴露出去**；对外部署时请设 `spring.h2.console.enabled=false`

### 可选：切换到 MySQL 8

```bash
# 1. 启动本地 MySQL（root / root，库名 admin_demo）
docker compose up -d mysql

# 2. 以 mysql profile 启动后端
cd backend
mvn spring-boot:run -Dspring-boot.run.profiles=mysql
# jar 方式：java -jar target/admin-backend-1.0.0.jar --spring.profiles.active=mysql
```

没有 Docker 时，用任意 MySQL 8 实例建好 `admin_demo` 库，再用环境变量覆盖连接信息：

```bash
SPRING_DATASOURCE_URL="jdbc:mysql://<host>:3306/admin_demo?..." \
SPRING_DATASOURCE_USERNAME=... SPRING_DATASOURCE_PASSWORD=... \
mvn spring-boot:run -Dspring-boot.run.profiles=mysql
```

表结构由应用启动时的 `spring.sql.init` 自动创建（幂等，可重复启动）。

> 注意：种子脚本是幂等插入，**每次重启都会把已删除的种子数据补回来**。在 MySQL（持久卷）下如果你删掉了种子用户 / 角色，重启后它们会重新出现；不需要这个行为时，首次建表后把 `spring.sql.init.mode` 改为 `never`。H2 内存库每次本来就是全新数据，不受影响。

> ⚠️ **MySQL 链路未做实机验证**：配置（`application-mysql.yml`）、建表脚本（`schema-mysql.sql`）和种子数据已按 MySQL 8.4 语法写好，但搭建本项目时所在机器没有可用的 MySQL / Docker，这条链路**没有实际跑通过**。首次使用如果遇到建表或启动报错，请以报错信息为准修正，或提 Issue。H2 链路已经过完整测试。

## 常见问题

- **首次启动卡在下载依赖**：Maven 会从你配置的镜像拉依赖，公司内网镜像在外网环境下不可达时尤其慢。换一个可达的镜像，或临时指定另一份配置：`mvn -s <你的 settings.xml> spring-boot:run`。
- **8081 被占用**：改 `backend/src/main/resources/application.yml` 的 `server.port`，并同步修改 `frontend/vite.config.js` 里 `/api` 代理的 `target`。
- **登录后提示「未登录或登录已过期」**：令牌默认 8 小时有效；如果改过 `app.jwt.secret`，之前签发的令牌会全部失效，重新登录即可。

## 配置说明

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `server.port` | `8081` | 后端端口 |
| `app.jwt.secret` | 开发用固定值 | HS256 签名密钥，**至少 32 字节**。**部署前必须替换**，用环境变量 `APP_JWT_SECRET` 覆盖 |
| `app.jwt.expire-minutes` | `480` | 令牌有效期（分钟），默认 8 小时 |
| `spring.profiles.active` | （不激活，走 H2） | 设为 `mysql` 时使用 MySQL |

## 接口一览

统一响应结构：`{ "code": 0, "message": "ok", "data": ... }`。成功时 `code = 0` 且 HTTP 200；失败时 HTTP 状态码与 `code` 相同，`message` 是可直接展示的中文提示。

分页返回：`{ "list": [...], "total": 12, "page": 1, "size": 10 }`。

除登录外，所有接口都需要请求头 `Authorization: Bearer <token>`。

| 模块 | 方法 | 路径 | 说明 |
|---|---|---|---|
| 认证 | POST | `/api/auth/login` | 请求体 `{ username, password }`，返回 `{ token, user }` |
| 认证 | GET | `/api/auth/me` | 当前登录用户 |
| 看板 | GET | `/api/dashboard/stats` | 用户总数 / 启用用户 / 角色数 / 最近 5 个用户 |
| 用户 | GET | `/api/users?page=1&size=10&keyword=&status=&roleId=` | 分页查询 |
| 用户 | GET | `/api/users/{id}` | 用户详情 |
| 用户 | POST | `/api/users` | 新增 `{ username, password, nickname, roleId, status, email, phone, remark }` |
| 用户 | PUT | `/api/users/{id}` | 编辑（用户名不可改） |
| 用户 | PUT | `/api/users/{id}/status` | 启停 `{ status: 1 \| 0 }` |
| 用户 | PUT | `/api/users/{id}/password` | 重置密码 `{ password }` |
| 用户 | DELETE | `/api/users/{id}` | 删除 |
| 角色 | GET | `/api/roles?page=1&size=10&keyword=` | 分页查询 |
| 角色 | GET | `/api/roles/all` | 全部角色（含已停用），供下拉选择 |
| 角色 | POST | `/api/roles` | 新增 `{ roleCode, roleName, status, remark }` |
| 角色 | PUT | `/api/roles/{id}` | 编辑（角色编码不可改） |
| 角色 | DELETE | `/api/roles/{id}` | 删除 |

登录示例：

```bash
curl -X POST http://localhost:8081/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"admin123"}'

curl http://localhost:8081/api/users?page=1\&size=5 \
  -H "Authorization: Bearer <上一步返回的 token>"
```

## 业务规则

- 用户名、角色编码唯一，重复返回 `409`
- 密码使用 BCrypt 存储；规则为 6–64 位可见 ASCII 字符（不含空格和中文）
- 内置账号 `admin` 不可删除、不可停用；内置角色 `admin` 同样不可删除、不可停用
- 不能删除当前登录账号
- 角色下仍有用户时不可删除（`409`）
- 密码错误返回 `401`；账号停用返回 `403`
- 接口返回的用户信息不含密码字段

## 测试

```bash
cd backend && mvn verify      # 22 个集成测试，全部真实走库
cd frontend && npm run build  # 生产构建
```

| 测试类 | 覆盖内容 |
|---|---|
| `AuthApiTest` | 登录成功、密码错误、空参数、无令牌 / 伪造令牌被拒、当前用户、停用账号访问 `me` 被拒、未知路径返回 404 |
| `UserApiTest` | 新增与重名校验、分页与关键字筛选、编辑并清空可选字段、停用后禁止登录与内置管理员保护、内置管理员角色 / 密码不可改、非法分页参数提示、重置密码、删除保护、看板统计 |
| `RoleApiTest` | 角色增改与重名、分页筛选、内置角色与被引用角色的删除保护 |
| `H2ConsoleTest` | 起真实端口：控制台需登录、可列出表并执行查询、密码错误被拒 |

## 从 Spring Boot 3.x 迁移？注意这些差异

本项目用的是 Spring Boot 4 / Spring Security 7 / MyBatis-Plus 的 boot4 starter，和网上大量 3.x 教程的写法有几处不同：

| 3.x 写法 | 本项目（4.x）写法 |
|---|---|
| `spring-boot-starter-web` | `spring-boot-starter-webmvc` |
| 测试里 `@AutoConfigureMockMvc`（`org.springframework.boot.test.autoconfigure.web.servlet`） | 由 `spring-boot-starter-webmvc-test` 提供，包名改为 `org.springframework.boot.webmvc.test.autoconfigure` |
| `spring.h2.console.enabled: true` 即可用 | 还需引入 `spring-boot-h2console` 依赖 |
| `new NimbusJwtEncoder(new ImmutableSecret<>(key))` | `ImmutableSecret` 已移除，改用 `NimbusJwtEncoder.withSecretKey(key).build()` |
| `JwsHeader.with(SignatureAlgorithm.HS256)` | `JwsHeader.with(MacAlgorithm.HS256)` |
| 分页插件 `PaginationInnerInterceptor` 随 starter 自带 | 3.5.9 起拆到独立模块，需额外引入 `mybatis-plus-jsqlparser` |

## 已知限制（演示项目，未实现）

- **没有菜单 / 按钮级权限**：任何登录成功的用户都能调用全部接口（JWT 里带了角色，但后端没有据此鉴权）
- **无状态 JWT**：没有刷新令牌，也没有注销黑名单；令牌签发后在过期前（默认 8 小时）一直有效，**停用账号不会让已签发的令牌立即失效**
- 没有注册、找回密码、修改自己密码、文件上传、Redis、操作日志
- 未配置 ESLint / Prettier
- 前端全量引入 Element Plus 及其图标，构建会有「chunk 大于 500 kB」的提示；体积敏感时可改为按需引入
- 跨域：后端没有开启 CORS，前端需与后端同源（开发期由 Vite 代理保证，部署期由 Nginx 保证）
