-- ============================================================
-- MaiLuo 库表设计 · 部门管理 · MySQL 8.0
-- 共 2 张表 / 21 个字段 / 2 条关联（DDL 由前端按契约生成，含手动修改）
-- 表之间不建物理外键（项目规范）：引用关系标注在字段注释中，一致性由应用层保证
-- ============================================================

-- ------------------------------------------------------------
-- 部门表（新增）
-- ------------------------------------------------------------
CREATE TABLE `sys_department` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
  `dept_code` VARCHAR(50) NOT NULL COMMENT '部门编码（全局唯一），如 sales / sales_east；创建后不可修改，沿用 sys_role.role_code 约定',
  `dept_name` VARCHAR(50) NOT NULL COMMENT '部门名称；同一上级部门下不允许同名（uk_dept_parent_name 唯一索引兜底，顶级部门 parent_id 为 NULL 时唯一索引不生效，仍需应用层校验）',
  `parent_id` BIGINT NULL COMMENT '上级部门 ID，引用 sys_department.id（不建物理外键，应用层保证存在且不形成循环层级）；NULL 表示顶级部门（引用 t_sys_department.id）',
  `sort` INT NOT NULL DEFAULT 0 COMMENT '排序号，数值越小越靠前',
  `status` TINYINT NOT NULL DEFAULT 1 COMMENT '状态：1 启用，0 停用；停用部门及其下级部门不可用于新的用户归属（应用层校验）',
  `remark` VARCHAR(200) NULL COMMENT '备注',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间（MyBatis-Plus MetaObjectHandler 自动填充）',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '更新时间（MyBatis-Plus MetaObjectHandler 自动填充）',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_dept_code` (`dept_code`),
  UNIQUE KEY `uk_dept_parent_name` (`parent_id`, `dept_name`),
  KEY `idx_dept_parent_id` (`parent_id`),
  KEY `idx_dept_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='部门表';

-- ------------------------------------------------------------
-- 用户表（变更）
-- ------------------------------------------------------------
CREATE TABLE `sys_user` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键（现有）',
  `username` VARCHAR(50) NOT NULL COMMENT '登录用户名（唯一）（现有）',
  `password` VARCHAR(100) NOT NULL COMMENT '密码（BCrypt 哈希），只写不读（现有）',
  `nickname` VARCHAR(50) NOT NULL COMMENT '昵称（现有）',
  `email` VARCHAR(100) NULL COMMENT '邮箱（现有）',
  `phone` VARCHAR(20) NULL COMMENT '手机号（现有）',
  `role_id` BIGINT NULL COMMENT '角色 ID，引用 sys_role.id（不建物理外键）（现有）',
  `dept_id` BIGINT NULL COMMENT '部门 ID，引用 sys_department.id（不建物理外键，应用层保证部门存在且启用后方可新归属）；长期保持可空：种子用户与历史数据保持 NULL，新建用户由应用层要求必选（引用 t_sys_department.id）',
  `status` TINYINT NOT NULL DEFAULT 1 COMMENT '状态：1 启用，0 停用（现有）',
  `remark` VARCHAR(200) NULL COMMENT '备注（现有）',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间（现有）',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '更新时间（现有）',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_username` (`username`),
  KEY `idx_user_role_id` (`role_id`),
  KEY `idx_user_dept_id` (`dept_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户表';
