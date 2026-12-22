-- MySQL 建表脚本（mysql profile 使用）。
-- 项目约定：表之间不建物理外键，引用关系（sys_user.role_id -> sys_role.id）由应用层保证。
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

CREATE TABLE IF NOT EXISTS sys_user (
    id          BIGINT       NOT NULL AUTO_INCREMENT COMMENT '主键',
    username    VARCHAR(50)  NOT NULL COMMENT '登录用户名（唯一）',
    password    VARCHAR(100) NOT NULL COMMENT '密码（BCrypt 哈希），只写不读',
    nickname    VARCHAR(50)  NOT NULL COMMENT '昵称',
    email       VARCHAR(100)          DEFAULT NULL COMMENT '邮箱',
    phone       VARCHAR(20)           DEFAULT NULL COMMENT '手机号',
    role_id     BIGINT                DEFAULT NULL COMMENT '角色 ID，逻辑关联 sys_role.id（不建物理外键）',
    status      TINYINT      NOT NULL DEFAULT 1 COMMENT '状态：1 启用，0 停用',
    remark      VARCHAR(200)          DEFAULT NULL COMMENT '备注',
    created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
    updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
    PRIMARY KEY (id),
    UNIQUE KEY uk_username (username),
    KEY idx_user_role_id (role_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci COMMENT = '用户表';
