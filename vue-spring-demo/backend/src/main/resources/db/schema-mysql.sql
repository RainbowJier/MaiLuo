-- MySQL 建表脚本（mysql profile 使用）。
-- 项目约定：表之间不建物理外键，引用关系（sys_user.role_id -> sys_role.id、sys_user.dept_id -> sys_department.id、sys_department.parent_id -> sys_department.id）由应用层保证。
-- 全部语句幂等，可重复执行。

CREATE TABLE IF NOT EXISTS sys_role (
    id          BIGINT       NOT NULL AUTO_INCREMENT COMMENT '主键',
    role_code   VARCHAR(50)  NOT NULL COMMENT '角色编码（唯一），如 admin / operator',
    role_name   VARCHAR(50)  NOT NULL COMMENT '角色名称',
    status      TINYINT      NOT NULL DEFAULT 1 COMMENT '状态：1 启用，0 停用',
    remark      VARCHAR(200)          DEFAULT NULL COMMENT '备注',
    created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
    updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
    PRIMARY KEY (id),
    UNIQUE KEY uk_role_code (role_code)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci COMMENT = '角色表';

CREATE TABLE IF NOT EXISTS sys_department (
    id          BIGINT       NOT NULL AUTO_INCREMENT COMMENT '主键',
    dept_code   VARCHAR(50)  NOT NULL COMMENT '部门编码（唯一）',
    dept_name   VARCHAR(50)  NOT NULL COMMENT '部门名称',
    parent_id   BIGINT                DEFAULT NULL COMMENT '上级部门 ID，自引用 sys_department.id，NULL 表示顶级部门（不建物理外键）',
    sort        INT          NOT NULL DEFAULT 0 COMMENT '排序号，数值越小越靠前',
    status      TINYINT      NOT NULL DEFAULT 1 COMMENT '状态：1 启用，0 停用',
    remark      VARCHAR(200)          DEFAULT NULL COMMENT '备注',
    created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
    updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
    PRIMARY KEY (id),
    UNIQUE KEY uk_dept_code (dept_code),
    UNIQUE KEY uk_dept_parent_name (parent_id, dept_name),
    KEY idx_dept_parent_id (parent_id),
    KEY idx_dept_status (status)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci COMMENT = '部门表';

CREATE TABLE IF NOT EXISTS sys_user (
    id          BIGINT       NOT NULL AUTO_INCREMENT COMMENT '主键',
    username    VARCHAR(50)  NOT NULL COMMENT '登录用户名（唯一）',
    password    VARCHAR(100) NOT NULL COMMENT '密码（BCrypt 哈希），只写不读',
    nickname    VARCHAR(50)  NOT NULL COMMENT '昵称',
    email       VARCHAR(100)          DEFAULT NULL COMMENT '邮箱',
    phone       VARCHAR(20)           DEFAULT NULL COMMENT '手机号',
    role_id     BIGINT                DEFAULT NULL COMMENT '角色 ID，逻辑关联 sys_role.id（不建物理外键）',
    dept_id     BIGINT                DEFAULT NULL COMMENT '部门 ID，引用 sys_department.id（不建物理外键）',
    status      TINYINT      NOT NULL DEFAULT 1 COMMENT '状态：1 启用，0 停用',
    remark      VARCHAR(200)          DEFAULT NULL COMMENT '备注',
    created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
    updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
    PRIMARY KEY (id),
    UNIQUE KEY uk_username (username),
    KEY idx_user_role_id (role_id),
    KEY idx_user_dept_id (dept_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci COMMENT = '用户表';

SET @dept_col_exists := (
    SELECT COUNT(*)
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'sys_user'
      AND COLUMN_NAME = 'dept_id'
);
SET @add_dept_col_sql := IF(
    @dept_col_exists = 0,
    'ALTER TABLE sys_user ADD COLUMN dept_id BIGINT DEFAULT NULL COMMENT ''部门 ID，引用 sys_department.id（不建物理外键）'' AFTER role_id',
    'SELECT 1'
);
PREPARE stmt FROM @add_dept_col_sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @dept_idx_exists := (
    SELECT COUNT(*)
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'sys_user'
      AND INDEX_NAME = 'idx_user_dept_id'
);
SET @add_dept_idx_sql := IF(
    @dept_idx_exists = 0,
    'ALTER TABLE sys_user ADD KEY idx_user_dept_id (dept_id)',
    'SELECT 1'
);
PREPARE stmt FROM @add_dept_idx_sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
